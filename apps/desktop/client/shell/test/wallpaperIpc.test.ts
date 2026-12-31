/**
 * 08-25 设置：全窗口背景——configIpc `config:import-wallpaper` / `config:clear-wallpaper`
 * （镜像 importFonts 范式，mock dialog + 真 fs）：
 * - import：拷贝源图到 userData/wallpaper/<basename>（重名覆盖），返回**拷贝件**的
 *   orison-file URL（正斜杠形态——渲染侧要进 CSS url("")，反斜杠会被 CSS 字符串转义吃掉）；
 * - 取消 / 非图片扩展名 → null（不建目录不拷贝）；
 * - clear：删目录内全部文件、保留目录本身；目录不存在时静默；
 * - 路径授权：registerConfigIpc 内 allowPath(wallpaperDir)——orison-file 协议的
 *   assertSafePath 只认 allowedRoots（默认仅项目根），未授权则 <img>/背景加载 403。
 * - 08-29 磨砂滑杆化：user-preferences 读写路径的 wallpaperFrostBlur 归一案也在本文件
 *   （写只落新键 + 写时钳；存量旧布尔键 wallpaperFrost 读路径折算 true→20 / false→0）。
 */
import path from 'node:path';
import os from 'node:os';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { rmBestEffort } from './rmBestEffort';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UserPreferencesConfig } from '@closure/shared-contracts';
import { resolveClosureConfigDir } from '@closure/shell-core/bootstrap/closureUserDirs';

const { handle, safeStorage, showOpenDialog, appGetPath, netFetch } = vi.hoisted(() => ({
  handle: vi.fn(),
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => false),
    encryptString: vi.fn(),
    decryptString: vi.fn(),
  },
  showOpenDialog: vi.fn(),
  appGetPath: vi.fn(),
  netFetch: vi.fn(async () => new Response('wallpaper-bytes', { status: 200 })),
}));

vi.mock('electron', () => ({
  ipcMain: { handle },
  safeStorage,
  dialog: { showOpenDialog },
  app: { getPath: appGetPath },
  net: { fetch: netFetch },
}));

const TEST_ROOT = path.join(process.cwd(), 'test-tmp-wallpaper');
const USER_DATA = path.join(TEST_ROOT, 'userData');
const WALLPAPER_DIR = path.join(USER_DATA, 'wallpaper');

// 磨砂归一案走 user-preferences 读写 handler：prefs 路径在 os.homedir() 下（与
// import/clear 的 app.getPath('userData') 分家），一并指进临时目录。
const PREFS_HOME = path.join(TEST_ROOT, 'home');
const ISOLATED_XDG_ENV_KEYS = [
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_CACHE_HOME',
  'CLOSURE_PRIVATE_PROFILE',
  'ORISON_PRIVATE_PROFILE',
] as const;
const savedXdgEnv: Record<string, string | undefined> = {};
function getPrefsPath(): string {
  return path.join(resolveClosureConfigDir({ homedir: PREFS_HOME }), 'user', 'preferences.yaml');
}
vi.spyOn(os, 'homedir').mockReturnValue(PREFS_HOME);

import { registerConfigIpc } from '../main/ipc/configIpc';
import { allowReadableStaticRoot, revokePath } from '@closure/shell-core/core/pathGuard';
import { fetchClosureFile, resolveClosureFilePath } from '../main/orisonFileProtocol';
import { setGuardedIpcSandboxEnforcer } from '../main/security/guardedIpc';
import {
  SHOWCASE_SANDBOX_SUBDIR,
  assertNotShowcaseSandboxWrite,
  registerShowcaseSenderProjectResolver,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import {
  MAX_WALLPAPER_FILE_BYTES,
  decodeWallpaperClosureFileUrl,
  encodeWallpaperClosureFileUrl,
  sanitizeWallpaperUrl,
} from '@closure/shell-core/wallpaperUrl';

function makeMainFrameEvent() {
  const mainFrame = { isDestroyed: () => false };
  return { sender: { id: 1, mainFrame, isDestroyed: () => false }, senderFrame: mainFrame };
}

function wrapMainFrame(fn: (...args: unknown[]) => unknown) {
  return (ev?: unknown, ...rest: unknown[]) => {
    const normalized =
      ev && typeof ev === 'object' && 'senderFrame' in (ev as Record<string, unknown>)
        ? ev
        : makeMainFrameEvent();
    return fn(normalized, ...rest);
  };
}

function getHandlers() {
  handle.mockReset();
  registerConfigIpc();
  const importH = wrapMainFrame(
    handle.mock.calls.find(([c]) => c === 'config:import-wallpaper')![1],
  );
  const clearH = wrapMainFrame(handle.mock.calls.find(([c]) => c === 'config:clear-wallpaper')![1]);
  return { importH, clearH };
}

function getPrefsHandlers() {
  handle.mockReset();
  registerConfigIpc();
  const save = wrapMainFrame(
    handle.mock.calls.find(([c]) => c === 'config:save-user-preferences')![1],
  );
  const load = wrapMainFrame(
    handle.mock.calls.find(([c]) => c === 'config:load-user-preferences')![1],
  );
  return { save, load };
}

beforeEach(() => {
  for (const key of ISOLATED_XDG_ENV_KEYS) {
    savedXdgEnv[key] = process.env[key];
    delete process.env[key];
  }
  rmBestEffort(TEST_ROOT);
  mkdirSync(TEST_ROOT, { recursive: true });
  appGetPath.mockReturnValue(USER_DATA);
});

afterEach(() => {
  rmBestEffort(TEST_ROOT);
  for (const key of ISOLATED_XDG_ENV_KEYS) {
    if (savedXdgEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedXdgEnv[key];
  }
  showOpenDialog.mockReset();
});

describe('config:import-wallpaper', () => {
  it('copies the picked image into userData/wallpaper, appends ?v=<digits>, and rotates ?v on same-name re-import', async () => {
    const { importH } = getHandlers();
    const src = path.join(TEST_ROOT, 'bg.png');
    writeFileSync(src, 'png-bytes-v1');
    showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [src] });

    const dest = path.join(WALLPAPER_DIR, 'bg.png');
    const expectedBase = encodeWallpaperClosureFileUrl(dest);
    const first = (await importH(null)) as { url: string };
    expect(first.url.startsWith(`${expectedBase}?v=`)).toBe(true);
    expect(first.url).toMatch(/\?v=\d+$/);
    expect(existsSync(dest)).toBe(true);
    expect(readFileSync(dest, 'utf-8')).toBe('png-bytes-v1');
    // Protocol decoder ignores ?v=... and resolves to the copied file
    expect(resolveClosureFilePath(first.url)).toBe(dest);

    // 同名重选 → 覆盖旧拷贝并刷新 ?v=... 版本号防 Chromium 缓存。
    writeFileSync(src, 'png-bytes-v2');
    showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [src] });
    const second = (await importH(null)) as { url: string };
    expect(second.url.startsWith(`${expectedBase}?v=`)).toBe(true);
    expect(second.url).not.toBe(first.url);
    expect(readdirSync(WALLPAPER_DIR)).toEqual(['bg.png']);
    expect(readFileSync(dest, 'utf-8')).toBe('png-bytes-v2');
  });

  it('removes stale wallpaper files after importing a different filename without removing the new copy', async () => {
    const { importH } = getHandlers();
    const firstSrc = path.join(TEST_ROOT, 'old-one.png');
    const secondSrc = path.join(TEST_ROOT, 'new-two.webp');
    writeFileSync(firstSrc, 'v1');
    writeFileSync(secondSrc, 'v2');

    showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [firstSrc] });
    await importH(null);
    expect(readdirSync(WALLPAPER_DIR)).toEqual(['old-one.png']);

    showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [secondSrc] });
    const imported = (await importH(null)) as { url: string };
    expect(readdirSync(WALLPAPER_DIR)).toEqual(['new-two.webp']);
    expect(readFileSync(path.join(WALLPAPER_DIR, 'new-two.webp'), 'utf-8')).toBe('v2');
    expect(resolveClosureFilePath(imported.url)).toBe(path.join(WALLPAPER_DIR, 'new-two.webp'));
  });

  it('returns null when the dialog is canceled (no directory created)', async () => {
    const { importH } = getHandlers();
    showOpenDialog.mockResolvedValue({ canceled: true, filePaths: [] });
    await expect(importH(null)).resolves.toBeNull();
    expect(existsSync(WALLPAPER_DIR)).toBe(false);
  });

  it('rejects disallowed extensions, directories, symlinks (WALLPAPER_INVALID_FILE), oversized files (>30 MiB WALLPAPER_FILE_TOO_LARGE), and IO errors (WALLPAPER_IMPORT_FAILED)', async () => {
    const { importH } = getHandlers();

    // Disallowed extension
    const txtSrc = path.join(TEST_ROOT, 'notes.txt');
    writeFileSync(txtSrc, 'text');
    showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [txtSrc] });
    await expect(importH(null)).rejects.toThrow(/^WALLPAPER_INVALID_FILE/);
    expect(existsSync(WALLPAPER_DIR)).toBe(false);

    // Directory named like an image
    const dirSrc = path.join(TEST_ROOT, 'fake-dir.png');
    mkdirSync(dirSrc, { recursive: true });
    showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [dirSrc] });
    await expect(importH(null)).rejects.toThrow(/^WALLPAPER_INVALID_FILE/);

    // Symlink source (best-effort on Windows without developer mode)
    const realImg = path.join(TEST_ROOT, 'real.png');
    const symImg = path.join(TEST_ROOT, 'sym.png');
    writeFileSync(realImg, 'png-bytes');
    let symlinkCreated = false;
    try {
      symlinkSync(realImg, symImg, 'file');
      symlinkCreated = true;
    } catch {
      // Unprivileged Windows without Developer Mode may disallow file symlinks.
    }
    if (symlinkCreated) {
      showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [symImg] });
      await expect(importH(null)).rejects.toThrow(/^WALLPAPER_INVALID_FILE/);
    }

    // Oversized file (> 30 MiB) via sparse truncate
    const hugeSrc = path.join(TEST_ROOT, 'huge.png');
    writeFileSync(hugeSrc, '');
    truncateSync(hugeSrc, MAX_WALLPAPER_FILE_BYTES + 1);
    showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [hugeSrc] });
    await expect(importH(null)).rejects.toThrow(/^WALLPAPER_FILE_TOO_LARGE/);

    // IO failure: occupy userData/wallpaper path with a regular file so mkdir/copy fails cleanly
    mkdirSync(USER_DATA, { recursive: true });
    writeFileSync(WALLPAPER_DIR, 'not-a-directory');
    showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [realImg] });
    await expect(importH(null)).rejects.toThrow(/^WALLPAPER_IMPORT_FAILED/);
  });

  it('handles same-path self-copy safely, cleans other stale files, and returns a fresh ?v URL', async () => {
    const { importH } = getHandlers();
    mkdirSync(WALLPAPER_DIR, { recursive: true });
    const existing = path.join(WALLPAPER_DIR, 'same.png');
    const stale = path.join(WALLPAPER_DIR, 'stale.jpg');
    writeFileSync(existing, 'intact-bytes');
    writeFileSync(stale, 'stale-bytes');

    const pickedPath =
      process.platform === 'win32' ? path.join(WALLPAPER_DIR, 'SAME.PNG') : existing;
    showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [pickedPath] });

    const res = (await importH(null)) as { url: string };
    expect(res.url).toMatch(/\?v=\d+$/);
    expect(readFileSync(existing, 'utf-8')).toBe('intact-bytes');
    expect(existsSync(stale)).toBe(false);
    expect(readdirSync(WALLPAPER_DIR).map((n) => n.toLowerCase())).toEqual(['same.png']);
  });

  it('authorizes the wallpaper dir for the closure-file protocol at registration time and serves ?v= URLs', async () => {
    const { importH } = getHandlers();
    const src = path.join(TEST_ROOT, 'photo.jpg');
    writeFileSync(src, 'jpg-bytes');
    showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [src] });

    const { url } = (await importH(null)) as { url: string };
    expect(() => resolveClosureFilePath(url)).not.toThrow();
    expect(resolveClosureFilePath(url)).toBe(path.join(WALLPAPER_DIR, 'photo.jpg'));
    const fetched = await fetchClosureFile(url);
    expect(fetched.status).toBe(200);
    expect(fetched.headers.get('content-type')).toBe('image/jpeg');
  });

  it('round-trips Windows UNC paths cleanly through encodeWallpaperClosureFileUrl, sanitizeWallpaperUrl, and resolveClosureFilePath', () => {
    const uncDir = '\\\\fileserver\\share\\userData\\wallpaper';
    const uncFile = `${uncDir}\\my bg (1)#100% 'quote'?.png`;
    const encoded = encodeWallpaperClosureFileUrl(uncFile);
    expect(encoded.startsWith('closure-file:///%2Ffileserver/share/')).toBe(true);
    expect(sanitizeWallpaperUrl(encoded)).toBe(encoded);
    expect(sanitizeWallpaperUrl(`${encoded}?v=1732752000`)).toBe(`${encoded}?v=1732752000`);

    const decoded = decodeWallpaperClosureFileUrl(`${encoded}?v=1732752000`);
    expect(decoded).toEqual({
      filePath: "//fileserver/share/userData/wallpaper/my bg (1)#100% 'quote'?.png",
      querySuffix: '?v=1732752000',
    });

    if (process.platform === 'win32') {
      allowReadableStaticRoot(uncDir);
      try {
        expect(resolveClosureFilePath(`${encoded}?v=1732752000`)).toBe(path.resolve(uncFile));
      } finally {
        revokePath(uncDir);
      }
    }
  });

  it('percent-encodes special characters (spaces, #, %, parentheses, quotes) while preserving Windows drive letter and round-tripping preferences', async () => {
    const { importH } = getHandlers();
    const { save, load } = getPrefsHandlers();
    const specialName = "my bg (1)#100% 'quote'.png";
    const src = path.join(TEST_ROOT, specialName);
    writeFileSync(src, 'png-bytes');
    showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [src] });

    const { url } = (await importH(null)) as { url: string };
    expect(url.startsWith('closure-file:///')).toBe(true);
    expect(url).toMatch(/\?v=\d+$/);
    expect(url).not.toMatch(/["'\\()]/);
    expect(url).toContain('%23');
    expect(url).toContain('%25');
    expect(url).toContain('%28');
    expect(url).toContain('%29');
    expect(url).toContain('%27');
    expect(resolveClosureFilePath(url)).toBe(path.join(WALLPAPER_DIR, specialName));

    await save({}, {
      theme: 'system',
      locale: 'system',
      wallpaperUrl: url,
    } as UserPreferencesConfig);
    expect(((await load({})) as UserPreferencesConfig).wallpaperUrl).toBe(url);
  });

  it('enforces wallpaperUrl scheme, safe ?v=<digits> query, and character allowlist on both write and read paths', async () => {
    const { save, load } = getPrefsHandlers();
    const maliciousUrls = [
      'https://evil.example/bg.png',
      'javascript:alert(1)',
      'file:///C:/Windows/win.ini',
      'data:image/svg+xml,<svg/>',
      'closure-file://remote-host/bg.png',
      'closure-file:///C:/a.png");background:url(https://evil.example/x)',
      "closure-file:///C:/a'b.png",
      'closure-file:///C:\\a\\b.png',
      'closure-file:///C:/a(1).png',
      'closure-file:///C:/a\nb.png',
      'closure-file:///C:/a\u2028b.png',
      'closure-file:///C:/a\u2029b.png',
      'closure-file:///',
      'orison-file:///',
      'closure-file:///?v=123',
      'closure-file:///C:/a.png?v=abc',
      'closure-file:///C:/a.png?foo=bar',
      'closure-file:///C:/a.png?v=123#frag',
      'closure-file:///C:/a.png#frag',
      'closure-file:///C:/a.png injected',
    ];
    for (const bad of maliciousUrls) {
      await save({}, {
        theme: 'system',
        locale: 'system',
        wallpaperUrl: bad,
      } as UserPreferencesConfig);
      expect(
        ((await load({})) as UserPreferencesConfig).wallpaperUrl,
        `write should reject ${bad}`,
      ).toBeUndefined();
    }

    // Safe ?v=<digits> query is preserved on both schemes
    for (const good of [
      'closure-file:///C:/w/bg.png?v=1732752000',
      'orison-file:///C:/w/bg.png?v=42',
    ]) {
      await save({}, {
        theme: 'system',
        locale: 'system',
        wallpaperUrl: good,
      } as UserPreferencesConfig);
      expect(((await load({})) as UserPreferencesConfig).wallpaperUrl).toBe(good);
    }

    // Even if hand-edited on disk, readUserPreferences filters out non-allowlisted URLs
    mkdirSync(path.dirname(getPrefsPath()), { recursive: true });
    writeFileSync(
      getPrefsPath(),
      'theme: system\nlocale: system\nwallpaperUrl: "https://evil.example/bg.png"\n',
      'utf-8',
    );
    expect(((await load({})) as UserPreferencesConfig).wallpaperUrl).toBeUndefined();

    writeFileSync(
      getPrefsPath(),
      'theme: system\nlocale: system\nwallpaperUrl: "closure-file:///C:/a(1).png"\n',
      'utf-8',
    );
    expect(((await load({})) as UserPreferencesConfig).wallpaperUrl).toBeUndefined();
  });
});

describe('便携目录 / 盘符 / 私有档搬移自动重绑 wallpaperUrl（P0 #3）', () => {
  it('旧路径已搬移但当前 userData/wallpaper/<basename> 存在常规文件时，自动重绑并保留 ?v=... 尾参', async () => {
    const { load } = getPrefsHandlers();
    mkdirSync(WALLPAPER_DIR, { recursive: true });
    const movedFile = path.join(WALLPAPER_DIR, 'scene (1).png');
    writeFileSync(movedFile, 'png-bytes');

    mkdirSync(path.dirname(getPrefsPath()), { recursive: true });
    writeFileSync(
      getPrefsPath(),
      'theme: dark\nlocale: zh-CN\nwallpaperUrl: "orison-file:///D:/OldUSB/Closure/userData/wallpaper/scene%20%281%29.png?v=1700000123"\n',
      'utf-8',
    );

    const prefs = (await load({})) as UserPreferencesConfig;
    const expected = `${encodeWallpaperClosureFileUrl(movedFile)}?v=1700000123`;
    expect(prefs.wallpaperUrl).toBe(expected);
    expect(resolveClosureFilePath(prefs.wallpaperUrl!)).toBe(movedFile);

    // Legitimate double-dot filename (e.g. `my..bg.png`) is allowed and safely rebound inside WALLPAPER_DIR
    const doubleDotFile = path.join(WALLPAPER_DIR, 'my..bg.png');
    writeFileSync(doubleDotFile, 'png-double-dot');
    writeFileSync(
      getPrefsPath(),
      'theme: dark\nlocale: zh-CN\nwallpaperUrl: "closure-file:///D:/OldUSB/Closure/userData/wallpaper/my..bg.png?v=1700000456"\n',
      'utf-8',
    );
    const doubleDotPrefs = (await load({})) as UserPreferencesConfig;
    expect(doubleDotPrefs.wallpaperUrl).toBe(
      `${encodeWallpaperClosureFileUrl(doubleDotFile)}?v=1700000456`,
    );
    expect(resolveClosureFilePath(doubleDotPrefs.wallpaperUrl!)).toBe(doubleDotFile);
  });

  it('磁盘文件不存在（外部删图或虚拟测试 URL）时保留原值不静默清空；目录内软链拒绝重绑', async () => {
    const { load } = getPrefsHandlers();
    mkdirSync(path.dirname(getPrefsPath()), { recursive: true });
    const missingUrl = 'closure-file:///D:/OldUSB/wallpaper/deleted.png?v=99';
    writeFileSync(
      getPrefsPath(),
      `theme: system\nlocale: system\nwallpaperUrl: "${missingUrl}"\n`,
      'utf-8',
    );
    expect(((await load({})) as UserPreferencesConfig).wallpaperUrl).toBe(missingUrl);

    // Disallowed extension never rebinds
    mkdirSync(WALLPAPER_DIR, { recursive: true });
    writeFileSync(path.join(WALLPAPER_DIR, 'notes.txt'), 'secret');
    const txtUrl = 'closure-file:///D:/OldUSB/wallpaper/notes.txt';
    writeFileSync(
      getPrefsPath(),
      `theme: system\nlocale: system\nwallpaperUrl: "${txtUrl}"\n`,
      'utf-8',
    );
    expect(((await load({})) as UserPreferencesConfig).wallpaperUrl).toBe(txtUrl);

    // Symlink inside current wallpaperDir must NOT be rebound
    const outsideImg = path.join(TEST_ROOT, 'outside-secret.png');
    const linkInside = path.join(WALLPAPER_DIR, 'sneaky.png');
    writeFileSync(outsideImg, 'secret-img');
    let symlinkCreated = false;
    try {
      symlinkSync(outsideImg, linkInside, 'file');
      symlinkCreated = true;
    } catch {
      // Unprivileged Windows without Developer Mode may disallow file symlinks.
    }
    if (symlinkCreated) {
      const oldSneakyUrl = 'closure-file:///D:/OldUSB/wallpaper/sneaky.png';
      writeFileSync(
        getPrefsPath(),
        `theme: system\nlocale: system\nwallpaperUrl: "${oldSneakyUrl}"\n`,
        'utf-8',
      );
      expect(((await load({})) as UserPreferencesConfig).wallpaperUrl).toBe(oldSneakyUrl);
    }
  });
});

describe('wallpaperOpacity 写时钳制（P2 #10）', () => {
  it('写盘前钳制到 [0.1, 1]；NaN / Infinity 不写盘', async () => {
    const { save, load } = getPrefsHandlers();

    await save({}, {
      theme: 'system',
      locale: 'system',
      wallpaperOpacity: 5,
    } as UserPreferencesConfig);
    expect(readFileSync(getPrefsPath(), 'utf-8')).toContain('wallpaperOpacity: 1');
    expect(((await load({})) as UserPreferencesConfig).wallpaperOpacity).toBe(1);

    await save({}, {
      theme: 'system',
      locale: 'system',
      wallpaperOpacity: 0.01,
    } as UserPreferencesConfig);
    expect(readFileSync(getPrefsPath(), 'utf-8')).toContain('wallpaperOpacity: 0.1');
    expect(((await load({})) as UserPreferencesConfig).wallpaperOpacity).toBe(0.1);

    await save({}, {
      theme: 'system',
      locale: 'system',
      wallpaperOpacity: Number.NaN,
    } as UserPreferencesConfig);
    expect(readFileSync(getPrefsPath(), 'utf-8')).not.toContain('wallpaperOpacity:');
    expect(((await load({})) as UserPreferencesConfig).wallpaperOpacity).toBe(1);

    await save({}, {
      theme: 'system',
      locale: 'system',
      wallpaperOpacity: Number.POSITIVE_INFINITY,
    } as UserPreferencesConfig);
    expect(readFileSync(getPrefsPath(), 'utf-8')).not.toContain('wallpaperOpacity:');
    expect(((await load({})) as UserPreferencesConfig).wallpaperOpacity).toBe(1);
  });
});

describe('00000 示范书沙盒下壁纸端到端流程（allow-global-in-sandbox）', () => {
  it('sender 绑定到 00000 示范书沙盒时，importWallpaper / saveUserPreferences / fetchClosureFile / clearWallpaper 全链路放行', async () => {
    const showcaseDir = path.join(TEST_ROOT, 'books', SHOWCASE_SANDBOX_SUBDIR);
    mkdirSync(showcaseDir, { recursive: true });
    registerShowcaseSenderProjectResolver((senderId) => (senderId === 1 ? showcaseDir : undefined));
    setGuardedIpcSandboxEnforcer((target) => {
      assertNotShowcaseSandboxWrite(target);
    });
    try {
      handle.mockReset();
      registerConfigIpc();
      const importH = wrapMainFrame(
        handle.mock.calls.find(([c]) => c === 'config:import-wallpaper')![1],
      );
      const clearH = wrapMainFrame(
        handle.mock.calls.find(([c]) => c === 'config:clear-wallpaper')![1],
      );
      const save = wrapMainFrame(
        handle.mock.calls.find(([c]) => c === 'config:save-user-preferences')![1],
      );
      const load = wrapMainFrame(
        handle.mock.calls.find(([c]) => c === 'config:load-user-preferences')![1],
      );

      const src = path.join(TEST_ROOT, 'sandbox-bg.png');
      writeFileSync(src, 'png-sandbox-bytes');
      showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [src] });

      const imported = (await importH(null)) as { url: string };
      expect(imported.url).toMatch(/^closure-file:\/\/\/.+\?v=\d+$/);

      await save({}, {
        theme: 'dark',
        locale: 'zh-CN',
        wallpaperUrl: imported.url,
        wallpaperOpacity: 0.75,
        wallpaperFrostBlur: 12,
      } as UserPreferencesConfig);
      const loaded = (await load({})) as UserPreferencesConfig;
      expect(loaded.wallpaperUrl).toBe(imported.url);
      expect(loaded.wallpaperOpacity).toBe(0.75);
      expect(loaded.wallpaperFrostBlur).toBe(12);

      // closure-file:// protocol serves wallpaper cleanly under 00000 sandbox
      const res = await fetchClosureFile(imported.url);
      expect(res.status).toBe(200);

      await clearH(null);
      expect(readdirSync(WALLPAPER_DIR)).toEqual([]);
    } finally {
      setGuardedIpcSandboxEnforcer(null);
      registerShowcaseSenderProjectResolver(null);
    }
  });
});

describe('config:clear-wallpaper', () => {
  it('deletes files inside the wallpaper dir but keeps the dir itself', async () => {
    const { clearH } = getHandlers();
    mkdirSync(WALLPAPER_DIR, { recursive: true });
    writeFileSync(path.join(WALLPAPER_DIR, 'a.png'), 'a');
    writeFileSync(path.join(WALLPAPER_DIR, 'b.jpg'), 'b');

    // registerGuardedIpc wraps handlers in async — await the void resolution.
    expect(await clearH(null)).toBeUndefined();
    expect(existsSync(WALLPAPER_DIR)).toBe(true);
    expect(readdirSync(WALLPAPER_DIR)).toEqual([]);
  });

  it('is a no-op when the dir does not exist', async () => {
    const { clearH } = getHandlers();
    expect(await clearH(null)).toBeUndefined();
    expect(existsSync(WALLPAPER_DIR)).toBe(false);
  });
});

describe('磨砂强度 wallpaperFrostBlur（08-29 开关→滑杆，读路径归一零迁移）', () => {
  /** 手写存量盘文件（旧版本 writeUserPreferences 产物 / 用户手改形态）。 */
  function writePrefsDisk(body: string) {
    mkdirSync(path.dirname(getPrefsPath()), { recursive: true });
    writeFileSync(getPrefsPath(), body, 'utf-8');
  }

  it('写路径只落新键并写时钳 0–50 整数；NaN 不落键（盘面干净可手改）', async () => {
    const { save, load } = getPrefsHandlers();

    await save({}, {
      theme: 'system',
      locale: 'system',
      wallpaperFrostBlur: 12.5,
    } as UserPreferencesConfig);
    expect(((await load({})) as UserPreferencesConfig).wallpaperFrostBlur).toBe(13);
    // 盘上只有新键（旧布尔键不再写；带冒号防 'wallpaperFrostBlur' 子串误命中）。
    const disk = readFileSync(getPrefsPath(), 'utf-8');
    expect(disk).toContain('wallpaperFrostBlur: 13');
    expect(disk).not.toContain('wallpaperFrost:');

    await save({}, {
      theme: 'system',
      locale: 'system',
      wallpaperFrostBlur: 999,
    } as UserPreferencesConfig);
    expect(((await load({})) as UserPreferencesConfig).wallpaperFrostBlur).toBe(50);

    await save({}, {
      theme: 'system',
      locale: 'system',
      wallpaperFrostBlur: -1,
    } as UserPreferencesConfig);
    expect(((await load({})) as UserPreferencesConfig).wallpaperFrostBlur).toBe(0);

    // NaN：不写键 → 盘上无新键 → 读回默认 0（interfaceScale 同款有限数值守卫）。
    await save({}, {
      theme: 'system',
      locale: 'system',
      wallpaperFrostBlur: Number.NaN,
    } as UserPreferencesConfig);
    expect(((await load({})) as UserPreferencesConfig).wallpaperFrostBlur).toBe(0);
  });

  it('存量旧布尔键折算：true → 20（原固定半径不丢）、false → 0、无键 → 0', async () => {
    const { load } = getPrefsHandlers();

    writePrefsDisk('theme: system\nlocale: system\nwallpaperFrost: true\n');
    expect(((await load({})) as UserPreferencesConfig).wallpaperFrostBlur).toBe(20);

    writePrefsDisk('theme: system\nlocale: system\nwallpaperFrost: false\n');
    expect(((await load({})) as UserPreferencesConfig).wallpaperFrostBlur).toBe(0);

    writePrefsDisk('theme: system\nlocale: system\n');
    expect(((await load({})) as UserPreferencesConfig).wallpaperFrostBlur).toBe(0);
  });

  it('新旧键并存 → 新键优先；新键非法（手改乱值）→ 视同缺席折回旧布尔', async () => {
    const { load } = getPrefsHandlers();

    writePrefsDisk('theme: system\nlocale: system\nwallpaperFrost: true\nwallpaperFrostBlur: 35\n');
    expect(((await load({})) as UserPreferencesConfig).wallpaperFrostBlur).toBe(35);

    writePrefsDisk(
      'theme: system\nlocale: system\nwallpaperFrost: true\nwallpaperFrostBlur: abc\n',
    );
    expect(((await load({})) as UserPreferencesConfig).wallpaperFrostBlur).toBe(20);
  });

  it('存量盘上新键越界/非整数 → 读路径钳回 0–50 整数', async () => {
    const { load } = getPrefsHandlers();

    writePrefsDisk('theme: system\nlocale: system\nwallpaperFrostBlur: 500\n');
    expect(((await load({})) as UserPreferencesConfig).wallpaperFrostBlur).toBe(50);

    writePrefsDisk('theme: system\nlocale: system\nwallpaperFrostBlur: -30\n');
    expect(((await load({})) as UserPreferencesConfig).wallpaperFrostBlur).toBe(0);

    writePrefsDisk('theme: system\nlocale: system\nwallpaperFrostBlur: 12.7\n');
    expect(((await load({})) as UserPreferencesConfig).wallpaperFrostBlur).toBe(13);
  });
});
