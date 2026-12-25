import { describe, expect, it, vi, beforeEach } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';

const SHELL_PACKAGE_VERSION = (
  JSON.parse(readFileSync(path.resolve(__dirname, '..', 'package.json'), 'utf8')) as {
    version: string;
  }
).version;

const { appMock, handleMock } = vi.hoisted(() => ({
  appMock: { isPackaged: false, getVersion: (): string => '45.6.1' },
  handleMock: vi.fn(),
}));

vi.mock('electron', () => ({
  app: appMock,
  ipcMain: { handle: handleMock, removeHandler: vi.fn() },
  shell: { openExternal: vi.fn() },
}));

vi.mock('electron-updater', () => ({
  default: { autoUpdater: { on: vi.fn() } },
}));

vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn() }),
}));

import {
  getAppVersion,
  getAppVersionOrFallback,
  resetAppVersionCacheForTest,
} from '../main/appVersion';
import { _resetUpdateIpcRegistrationForTest, registerUpdateIpc } from '../main/ipc/updateIpc';

describe('appVersion single source', () => {
  beforeEach(() => {
    resetAppVersionCacheForTest();
    appMock.isPackaged = false;
    appMock.getVersion = () => '45.6.1';
    handleMock.mockReset();
    _resetUpdateIpcRegistrationForTest();
  });

  it('returns app.getVersion() when packaged', () => {
    appMock.isPackaged = true;
    appMock.getVersion = () => '1.2.3';
    expect(getAppVersion()).toBe('1.2.3');
  });

  it('returns shell package.json version when unpackaged even if Electron reports 45.6.1', () => {
    expect(getAppVersion()).toBe(SHELL_PACKAGE_VERSION);
    expect(getAppVersion()).not.toBe('45.6.1');
  });

  it('falls back to compiled __CLOSURE_APP_VERSION__ when package.json is absent', () => {
    const emptyDir = mkdtempSync(path.join(os.tmpdir(), 'closure-ver-'));
    try {
      expect(
        getAppVersion({
          app: { isPackaged: false, getVersion: () => '45.6.1' },
          baseDirs: [emptyDir],
          compiledVersion: '0.5.2-compiled',
        }),
      ).toBe('0.5.2-compiled');
      expect(
        getAppVersionOrFallback('dev', {
          app: null,
          baseDirs: [emptyDir],
          compiledVersion: undefined,
        }),
      ).toBe('dev');
    } finally {
      rmSync(emptyDir, { recursive: true, force: true });
    }
  });

  it('serves shell version over app:get-version IPC when unpackaged', async () => {
    registerUpdateIpc(() => null);
    const handler = handleMock.mock.calls.find(([ch]) => ch === 'app:get-version')?.[1] as
      | ((event: unknown) => unknown)
      | undefined;
    expect(handler).toBeTypeOf('function');
    const mainFrame = { isDestroyed: () => false };
    const mainEvent = {
      sender: { id: 1, mainFrame, isDestroyed: () => false },
      senderFrame: mainFrame,
    };
    await expect(handler!(mainEvent)).resolves.toBe(SHELL_PACKAGE_VERSION);
  });
});
