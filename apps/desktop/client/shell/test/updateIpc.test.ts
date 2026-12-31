import { describe, expect, it, vi } from 'vitest';

const { appMock, warnMock, openExternalMock, handleMock } = vi.hoisted(() => ({
  appMock: { getVersion: () => '0.1.0', isPackaged: false },
  warnMock: vi.fn(),
  openExternalMock: vi.fn(),
  handleMock: vi.fn(),
}));

vi.mock('electron', () => ({
  app: appMock,
  ipcMain: { handle: handleMock, removeHandler: vi.fn() },
  shell: { openExternal: openExternalMock },
}));

vi.mock('electron-updater', () => ({
  default: { autoUpdater: { on: vi.fn() } },
}));

vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ warn: warnMock, info: vi.fn(), error: vi.fn() }),
}));

import {
  _resetUpdateIpcRegistrationForTest,
  canSelfUpdate,
  checkForUpdate,
  compareSemver,
  isMajorBump,
  registerUpdateIpc,
} from '../main/ipc/updateIpc';

describe('canSelfUpdate', () => {
  it('is false when the app is not packaged (dev / portable)', () => {
    // The electron mock reports isPackaged: false, so self-update is disabled
    // and the portable GitHub-API fallback path is taken instead.
    expect(canSelfUpdate()).toBe(false);
  });

  it('returns false on unsigned darwin and non-APPIMAGE linux even when packaged, guiding manual download', () => {
    const origPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    const origAppImage = process.env.APPIMAGE;
    appMock.isPackaged = true;
    try {
      Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
      expect(canSelfUpdate()).toBe(false);

      Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
      delete process.env.APPIMAGE;
      expect(canSelfUpdate()).toBe(false);
    } finally {
      appMock.isPackaged = false;
      if (origPlatform) Object.defineProperty(process, 'platform', origPlatform);
      if (origAppImage === undefined) delete process.env.APPIMAGE;
      else process.env.APPIMAGE = origAppImage;
    }
  });
});

describe('checkForUpdate（portable 回退：GitHub API 直查，UPDATE_REPO 已回填）', () => {
  it('packaged 无 app-update.yml → 查 GitHub API，远端更新 → available + 手动下载', async () => {
    appMock.isPackaged = true;
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ tag_name: 'v0.2.0', body: 'release notes' }),
    });
    vi.stubGlobal('fetch', fetchSpy);
    try {
      // canSelfUpdate(): process.resourcesPath 在 node 测试环境未定义 → existsSync 守卫
      // 抛出被吞 → false → 走 checkViaGitHubApi → fetch api.github.com latest。
      const result = await checkForUpdate();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(String(fetchSpy.mock.calls[0]?.[0])).toContain(
        'api.github.com/repos/AoharuCat/Closure',
      );
      expect(result.status).toBe('available');
      expect(result).toMatchObject({
        currentVersion: '0.1.0',
        latestVersion: '0.2.0',
        manual: true,
      });
    } finally {
      appMock.isPackaged = false;
      vi.unstubAllGlobals();
    }
  });

  it('远端不比当前新 → up-to-date', async () => {
    appMock.isPackaged = true;
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve({ tag_name: 'v0.1.0' }) }),
    );
    try {
      const result = await checkForUpdate();
      expect(result).toMatchObject({
        status: 'up-to-date',
        currentVersion: '0.1.0',
        latestVersion: '0.1.0',
      });
    } finally {
      appMock.isPackaged = false;
      vi.unstubAllGlobals();
    }
  });

  it('GitHub API 非 2xx → error 状态', async () => {
    appMock.isPackaged = true;
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 403 }));
    try {
      const result = await checkForUpdate();
      expect(result).toMatchObject({ status: 'error', message: 'GitHub API 403' });
    } finally {
      appMock.isPackaged = false;
      vi.unstubAllGlobals();
    }
  });
});

describe('compareSemver', () => {
  it('orders versions numerically, not lexically', () => {
    expect(compareSemver('0.10.0', '0.9.0')).toBeGreaterThan(0);
    expect(compareSemver('1.0.0', '1.0.0')).toBe(0);
    expect(compareSemver('0.2.0', '0.3.0')).toBeLessThan(0);
  });

  it('tolerates a leading v, ignores +build metadata, and orders prerelease below release per SemVer 2.0', () => {
    expect(compareSemver('v2.0.0', '1.9.9')).toBeGreaterThan(0);
    expect(compareSemver('1.2.0-beta.1', '1.2.0')).toBeLessThan(0);
    expect(compareSemver('1.2.0', '1.2.0-beta.1')).toBeGreaterThan(0);
    expect(compareSemver('1.2.0+build.42', '1.2.0')).toBe(0);
  });

  it('treats missing segments as zero', () => {
    expect(compareSemver('1', '1.0.0')).toBe(0);
    expect(compareSemver('1.1', '1.0.5')).toBeGreaterThan(0);
  });
});

describe('isMajorBump', () => {
  it('is true only when the major version increases', () => {
    expect(isMajorBump('1.4.0', '2.0.0')).toBe(true);
    expect(isMajorBump('0.9.0', '1.0.0')).toBe(true);
  });

  it('is false for minor/patch bumps and same major', () => {
    expect(isMajorBump('1.0.0', '1.5.0')).toBe(false);
    expect(isMajorBump('2.0.0', '2.0.1')).toBe(false);
  });

  it('is false when major does not increase', () => {
    expect(isMajorBump('2.0.0', '1.9.0')).toBe(false);
  });

  it('tolerates a leading v', () => {
    expect(isMajorBump('v1.0.0', 'v2.0.0')).toBe(true);
  });
});

describe('registerUpdateIpc external open error handling (Linux xdg-open)', () => {
  it('catches shell.openExternal rejections on update:download and update:install with structured warning', async () => {
    const origPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    handleMock.mockReset();
    warnMock.mockReset();
    openExternalMock.mockReset();
    openExternalMock.mockRejectedValue(new Error('xdg-open: command not found'));
    _resetUpdateIpcRegistrationForTest();
    try {
      Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
      registerUpdateIpc(() => null);
      const handlers = new Map<string, (...args: unknown[]) => unknown>(
        handleMock.mock.calls.map(([ch, fn]) => [
          String(ch),
          fn as (...args: unknown[]) => unknown,
        ]),
      );
      const mainFrame = { isDestroyed: () => false };
      const mainEvent = {
        sender: { id: 1, mainFrame, isDestroyed: () => false },
        senderFrame: mainFrame,
      };

      await expect(handlers.get('update:download')!(mainEvent)).resolves.toBeUndefined();
      await expect(handlers.get('update:install')!(mainEvent)).resolves.toBeUndefined();
      expect(openExternalMock).toHaveBeenCalledTimes(2);
      expect(warnMock).toHaveBeenCalledTimes(2);
      expect(warnMock).toHaveBeenCalledWith(
        expect.objectContaining({
          channel: 'update:download',
          platform: 'linux',
          hint: expect.stringContaining('xdg-open'),
        }),
        expect.stringContaining('shell.openExternal failed'),
      );
    } finally {
      _resetUpdateIpcRegistrationForTest();
      if (origPlatform) Object.defineProperty(process, 'platform', origPlatform);
    }
  });
});
