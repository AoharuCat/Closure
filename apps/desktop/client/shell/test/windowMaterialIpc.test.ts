/**
 * 09-29 UI 美化 W1-A：窗口材质运行时接线（design §2.1 / §2.2）。
 *
 * - preferences 外观五键：读时宽松（非法/缺键 → 默认）、写时钳制（非法枚举落盘前归一）；
 * - `config:save-user-preferences` 材质相关键在场 → 对发起方窗口即时施加 + 广播
 *   `window:material-changed`；解析不变零调用（保存无关偏好不闪烁）；键缺席完全不碰窗口；
 * - `window:get-material-state` 按盘上偏好 + 当前平台现算；
 * - nativeTheme 'updated' 只在「降低透明度」实际翻转时重解析施加；
 * - ORISON_FORCE_MATERIAL 仅未打包态生效。
 *
 * 平台经 process.platform 描述符替换 + os.release spy 模拟（本机只有 Windows）。
 */
import path from 'node:path';
import os from 'node:os';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UserPreferencesConfig, WindowMaterialState } from '@closure/shared-contracts';
import { rmBestEffort } from './rmBestEffort';

const { handle, on, app, nativeTheme, fromWebContents, showOpenDialog } = vi.hoisted(() => ({
  handle: vi.fn(),
  on: vi.fn(),
  app: {
    getPath: vi.fn(() => `${process.cwd()}/test-tmp-window-material/userData`),
    isPackaged: false,
  },
  nativeTheme: { prefersReducedTransparency: false, shouldUseDarkColors: false, on: vi.fn() },
  fromWebContents: vi.fn(),
  showOpenDialog: vi.fn(),
}));

vi.mock('electron', () => ({
  ipcMain: { handle, on },
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => false),
    encryptString: vi.fn(),
    decryptString: vi.fn(),
  },
  app,
  dialog: { showOpenDialog },
  nativeTheme,
  BrowserWindow: { fromWebContents },
  shell: { showItemInFolder: vi.fn(), openPath: vi.fn(), openExternal: vi.fn() },
}));

const TEST_HOME = path.join(process.cwd(), 'test-tmp-window-material');
vi.spyOn(os, 'homedir').mockReturnValue(TEST_HOME);
const releaseSpy = vi.spyOn(os, 'release');

import { resolveClosureConfigDir } from '@closure/shell-core/bootstrap/closureUserDirs';
import { registerConfigIpc } from '../main/ipc/configIpc';
import { registerWindowIpc } from '../main/ipc/windowIpc';
import {
  WINDOW_MATERIAL_CHANGED_CHANNEL,
  _resetWindowMaterialWatcherForTest,
  resolveInitialWindowMaterial,
} from '../main/windowMaterialRuntime';

const ISOLATED_XDG_ENV_KEYS = [
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_CACHE_HOME',
  'CLOSURE_PRIVATE_PROFILE',
  'ORISON_PRIVATE_PROFILE',
] as const;
const savedXdgEnv: Record<string, string | undefined> = {};

function resolvePrefsFile(): string {
  return path.join(resolveClosureConfigDir({ homedir: TEST_HOME }), 'user', 'preferences.yaml');
}
const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;

function setPlatform(platform: string, release = '10.0.26200') {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  releaseSpy.mockReturnValue(release);
}

function handler(channel: string) {
  const call = handle.mock.calls.find(([c]) => c === channel);
  if (!call) throw new Error(`no handler for ${channel}`);
  return call[1] as (...args: unknown[]) => unknown;
}

function normalizeMainFrameEvent(ev: unknown) {
  if (ev && typeof ev === 'object' && 'senderFrame' in (ev as Record<string, unknown>)) return ev;
  const mainFrame = { isDestroyed: () => false };
  const rawSender =
    ev && typeof ev === 'object' ? (ev as { sender?: Record<string, unknown> }).sender : undefined;
  const sender = rawSender
    ? Object.assign(rawSender, { mainFrame, isDestroyed: rawSender.isDestroyed ?? (() => false) })
    : { id: 1, mainFrame, isDestroyed: () => false };
  return { sender, senderFrame: mainFrame };
}

function configHandlers() {
  handle.mockReset();
  registerConfigIpc();
  const rawSave = handler('config:save-user-preferences');
  const rawLoad = handler('config:load-user-preferences');
  const rawImportWallpaper = handler('config:import-wallpaper');
  const rawClearWallpaper = handler('config:clear-wallpaper');
  return {
    save: (ev?: unknown, ...rest: unknown[]) => rawSave(normalizeMainFrameEvent(ev), ...rest),
    load: (ev?: unknown, ...rest: unknown[]) => rawLoad(normalizeMainFrameEvent(ev), ...rest),
    importWallpaper: (ev?: unknown, ...rest: unknown[]) =>
      rawImportWallpaper(normalizeMainFrameEvent(ev), ...rest),
    clearWallpaper: (ev?: unknown, ...rest: unknown[]) =>
      rawClearWallpaper(normalizeMainFrameEvent(ev), ...rest),
    rawSave,
  };
}

function fakeWindow() {
  return {
    setBackgroundColor: vi.fn(),
    setBackgroundMaterial: vi.fn(),
    setVibrancy: vi.fn(),
    isDestroyed: vi.fn(() => false),
    webContents: { send: vi.fn() },
  };
}

const base: UserPreferencesConfig = { theme: 'system', locale: 'system' };

beforeEach(() => {
  for (const key of ISOLATED_XDG_ENV_KEYS) {
    savedXdgEnv[key] = process.env[key];
    delete process.env[key];
  }
  rmBestEffort(TEST_HOME);
  mkdirSync(TEST_HOME, { recursive: true });
  setPlatform('win32', '10.0.26200');
  nativeTheme.prefersReducedTransparency = false;
  nativeTheme.shouldUseDarkColors = false;
  nativeTheme.on.mockReset();
  fromWebContents.mockReset();
  showOpenDialog.mockReset();
  app.isPackaged = false;
  delete process.env.ORISON_FORCE_MATERIAL;
});

afterEach(() => {
  Object.defineProperty(process, 'platform', originalPlatform);
  delete process.env.ORISON_FORCE_MATERIAL;
  for (const key of ISOLATED_XDG_ENV_KEYS) {
    if (savedXdgEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedXdgEnv[key];
  }
  rmBestEffort(TEST_HOME);
});

describe('preferences 外观五键：读时宽松 / 写时钳制', () => {
  it('合法值 round-trip', async () => {
    const { save, load } = configHandlers();
    await save({}, {
      ...base,
      windowMaterial: 'mica-alt',
      themePalette: 'sakura',
      transparencyEffects: false,
      animationEffects: false,
      streamTextEffect: 'stardust',
      showPortraits: false,
    } satisfies UserPreferencesConfig);
    const read = (await load({})) as UserPreferencesConfig;
    expect(read.windowMaterial).toBe('mica-alt');
    expect(read.themePalette).toBe('sakura');
    expect(read.transparencyEffects).toBe(false);
    expect(read.animationEffects).toBe(false);
    expect(read.streamTextEffect).toBe('stardust');
    expect(read.showPortraits).toBe(false);
  });

  // Oil UI: defaults apply only to absent/invalid values; legacy selections survive.
  it.each(['serene', 'skyline'] as const)('显式 %s 往返不被新默认覆盖', async (themePalette) => {
    const { save, load } = configHandlers();
    await save({}, { ...base, themePalette });
    const read = (await load({})) as UserPreferencesConfig;
    expect(read.themePalette).toBe(themePalette);
    await save({}, { ...read, showWordCount: false });
    expect(((await load({})) as UserPreferencesConfig).themePalette).toBe(themePalette);
  });

  it('偏好文件不存在时使用樱花默认', async () => {
    const { load } = configHandlers();
    expect(((await load({})) as UserPreferencesConfig).themePalette).toBe('sakura');
  });

  it('缺键存量文件 → 默认值（零迁移）', async () => {
    const { save, load } = configHandlers();
    await save({}, base);
    const read = (await load({})) as UserPreferencesConfig;
    expect(read.windowMaterial).toBe('auto');
    expect(read.themePalette).toBe('sakura');
    expect(read.transparencyEffects).toBe(true);
    expect(read.animationEffects).toBe(true);
    expect(read.streamTextEffect).toBe('glow');
    expect(read.showPortraits).toBe(true);
    // 缺席键不写盘（盘面保持干净可手改）。
    const disk = readFileSync(resolvePrefsFile(), 'utf-8');
    expect(disk).not.toMatch(
      /windowMaterial|themePalette|transparencyEffects|animationEffects|streamTextEffect|showPortraits/,
    );
  });

  it('写时钳制：非法枚举落盘前归一为默认；非布尔的开关值不落盘', async () => {
    const { save, load } = configHandlers();
    await save(
      {},
      {
        ...base,
        windowMaterial: 'liquid' as never,
        themePalette: 'neon' as never,
        transparencyEffects: 'no' as never,
        animationEffects: 0 as never,
        streamTextEffect: 'sparkle' as never,
        showPortraits: 'off' as never,
      },
    );
    const disk = readFileSync(resolvePrefsFile(), 'utf-8');
    expect(disk).toMatch(/^windowMaterial: auto$/m);
    expect(disk).toMatch(/^themePalette: sakura$/m);
    expect(disk).toMatch(/^streamTextEffect: glow$/m);
    expect(disk).not.toMatch(/transparencyEffects|animationEffects|showPortraits/);
    const read = (await load({})) as UserPreferencesConfig;
    expect(read.transparencyEffects).toBe(true);
    expect(read.animationEffects).toBe(true);
    expect(read.showPortraits).toBe(true);
  });

  it('读时宽松：手改盘文件的垃圾值回默认；跨平台材质值原样保留（由解析函数降级）', async () => {
    const { load } = configHandlers();
    const prefsFile = resolvePrefsFile();
    mkdirSync(path.dirname(prefsFile), { recursive: true });
    writeFileSync(
      prefsFile,
      [
        'theme: system',
        'locale: system',
        'windowMaterial: 42',
        'themePalette: ',
        'transparencyEffects: yes',
        'animationEffects: 1',
        'streamTextEffect: rainbow',
        '',
      ].join('\n'),
      'utf-8',
    );
    let read = (await load({})) as UserPreferencesConfig;
    expect(read.windowMaterial).toBe('auto');
    expect(read.themePalette).toBe('sakura');
    expect(read.transparencyEffects).toBe(true);
    expect(read.animationEffects).toBe(true);
    expect(read.streamTextEffect).toBe('glow');

    writeFileSync(
      prefsFile,
      'theme: system\nlocale: system\nwindowMaterial: vibrancy-hud\n',
      'utf-8',
    );
    read = (await load({})) as UserPreferencesConfig;
    expect(read.windowMaterial).toBe('vibrancy-hud');
  });
});

describe('config:save-user-preferences 材质即时施加', () => {
  it('Win11：切 Acrylic → 透明底 + 原生材质 + 广播；同值再存零调用；关透明 → 撤材质 + 不透明底', async () => {
    const { save } = configHandlers();
    const win = fakeWindow();
    const sender = { id: 1 };
    fromWebContents.mockReturnValue(win);

    await save({ sender }, { ...base, windowMaterial: 'acrylic', transparencyEffects: true });
    expect(fromWebContents).toHaveBeenCalledWith(sender);
    expect(win.setBackgroundColor).toHaveBeenCalledWith('#00000000');
    expect(win.setBackgroundMaterial).toHaveBeenCalledWith('acrylic');
    expect(win.setVibrancy).not.toHaveBeenCalled();
    expect(win.webContents.send).toHaveBeenCalledWith(WINDOW_MATERIAL_CHANGED_CHANNEL, {
      platform: 'win32',
      options: ['auto', 'mica', 'mica-alt', 'acrylic', 'simulated', 'none'],
      effective: 'acrylic',
      systemReducedTransparency: false,
    } satisfies WindowMaterialState);

    // 保存无关偏好（材质键照带——UI 基座快照恒携带）：解析不变 → 零施加零广播。
    win.setBackgroundColor.mockClear();
    win.setBackgroundMaterial.mockClear();
    win.webContents.send.mockClear();
    await save(
      { sender },
      { ...base, windowMaterial: 'acrylic', transparencyEffects: true, spellCheck: true },
    );
    expect(win.setBackgroundColor).not.toHaveBeenCalled();
    expect(win.setBackgroundMaterial).not.toHaveBeenCalled();
    expect(win.webContents.send).not.toHaveBeenCalled();

    // 透明效果关 → none：撤原生材质、恢复不透明底、广播 effective none。
    await save({ sender }, { ...base, windowMaterial: 'acrylic', transparencyEffects: false });
    expect(win.setBackgroundMaterial).toHaveBeenCalledWith('none');
    expect(win.setBackgroundColor).toHaveBeenCalledWith('#faf9f7');
    expect(win.webContents.send).toHaveBeenCalledWith(
      WINDOW_MATERIAL_CHANGED_CHANNEL,
      expect.objectContaining({ effective: 'none' }),
    );
  });

  it('Mica Alt 映射 tabbed；切模拟材质撤原生材质', async () => {
    const { save } = configHandlers();
    const win = fakeWindow();
    fromWebContents.mockReturnValue(win);
    await save({ sender: {} }, { ...base, windowMaterial: 'mica-alt' });
    expect(win.setBackgroundMaterial).toHaveBeenCalledWith('tabbed');
    win.setBackgroundMaterial.mockClear();
    await save({ sender: {} }, { ...base, windowMaterial: 'simulated' });
    expect(win.setBackgroundMaterial).toHaveBeenCalledWith('none');
    expect(win.setBackgroundColor).toHaveBeenLastCalledWith('#faf9f7');
    expect(win.webContents.send).toHaveBeenLastCalledWith(
      WINDOW_MATERIAL_CHANGED_CHANNEL,
      expect.objectContaining({ effective: 'simulated' }),
    );
  });

  it('macOS：vibrancy 施加 + 切回无时 setVibrancy(null)；Windows 材质值降级为窗口毛玻璃', async () => {
    setPlatform('darwin', '24.0.0');
    const { save } = configHandlers();
    const win = fakeWindow();
    fromWebContents.mockReturnValue(win);
    await save({ sender: {} }, { ...base, windowMaterial: 'vibrancy-sidebar' });
    expect(win.setVibrancy).toHaveBeenCalledWith('sidebar');
    expect(win.setBackgroundColor).toHaveBeenCalledWith('#00000000');
    expect(win.setBackgroundMaterial).not.toHaveBeenCalled();

    await save({ sender: {} }, { ...base, windowMaterial: 'mica' });
    expect(win.setVibrancy).toHaveBeenLastCalledWith('under-window');

    await save({ sender: {} }, { ...base, windowMaterial: 'none' });
    expect(win.setVibrancy).toHaveBeenLastCalledWith(null);
    expect(win.setBackgroundColor).toHaveBeenLastCalledWith('#faf9f7');
  });

  it('Win10：不支持原生材质 → 模拟，绝不调用 setBackgroundMaterial', async () => {
    setPlatform('win32', '10.0.19045');
    const { save } = configHandlers();
    const win = fakeWindow();
    fromWebContents.mockReturnValue(win);
    await save({ sender: {} }, { ...base, windowMaterial: 'acrylic' });
    expect(win.setBackgroundMaterial).not.toHaveBeenCalled();
    expect(win.setBackgroundColor).toHaveBeenCalledWith('#faf9f7');
    expect(win.webContents.send).toHaveBeenCalledWith(
      WINDOW_MATERIAL_CHANGED_CHANNEL,
      expect.objectContaining({ effective: 'simulated', options: ['auto', 'simulated', 'none'] }),
    );
  });

  it('材质键缺席：完全不解析窗口；缺失主帧/sender 的原始 IPC 调用被主帧守卫拒绝', async () => {
    const { save, rawSave } = configHandlers();
    await save({}, { ...base, themePalette: 'skyline', animationEffects: false });
    expect(fromWebContents).not.toHaveBeenCalled();
    expect(() => rawSave({}, { ...base, windowMaterial: 'mica' })).toThrow(
      'native IPC: untrusted-frame',
    );
    expect(fromWebContents).not.toHaveBeenCalled();
  });

  it('找不到窗口 / electron 抛错：偏好照常落盘，不抛', async () => {
    const { save, load } = configHandlers();
    fromWebContents.mockImplementation(() => {
      throw new Error('boom');
    });
    await save({ sender: {} }, { ...base, windowMaterial: 'mica' });
    expect(((await load({})) as UserPreferencesConfig).windowMaterial).toBe('mica');
  });

  it('主题偏好 → nativeTheme.themeSource（系统材质随应用亮暗渲染；system / 非法值 → 跟随系统）', async () => {
    const { save } = configHandlers();
    const themed = nativeTheme as unknown as { themeSource?: string };
    await save({}, { ...base, theme: 'dark' });
    expect(themed.themeSource).toBe('dark');
    await save({}, { ...base, theme: 'light' });
    expect(themed.themeSource).toBe('light');
    await save({}, { ...base, theme: 'system' });
    expect(themed.themeSource).toBe('system');
    await save({}, { ...base, theme: 'sepia' as never });
    expect(themed.themeSource).toBe('system');
  });
});

describe('window:get-material-state + 系统降低透明度监听', () => {
  function windowHandlers(getWin: () => ReturnType<typeof fakeWindow> | null = () => null) {
    handle.mockReset();
    _resetWindowMaterialWatcherForTest();
    registerWindowIpc(getWin as never);
    const rawGetState = handler('window:get-material-state');
    return {
      getState: (ev?: unknown, ...rest: unknown[]) =>
        rawGetState(normalizeMainFrameEvent(ev), ...rest),
    };
  }

  function writePrefs(lines: string[]) {
    const prefsFile = resolvePrefsFile();
    mkdirSync(path.dirname(prefsFile), { recursive: true });
    writeFileSync(prefsFile, ['theme: system', 'locale: system', ...lines, ''].join('\n'), 'utf-8');
  }

  it('Win11 缺省 → Mica；盘上 acrylic → Acrylic', async () => {
    const { getState } = windowHandlers();
    expect(await getState({})).toEqual({
      platform: 'win32',
      options: ['auto', 'mica', 'mica-alt', 'acrylic', 'simulated', 'none'],
      effective: 'mica',
      systemReducedTransparency: false,
    });
    writePrefs(['windowMaterial: acrylic']);
    expect(await getState({})).toMatchObject({ effective: 'acrylic' });
  });

  it('macOS / Linux / 系统降低透明度 / 透明效果关', async () => {
    const { getState } = windowHandlers();
    setPlatform('darwin');
    writePrefs(['windowMaterial: vibrancy-hud']);
    expect(await getState({})).toMatchObject({ platform: 'darwin', effective: 'vibrancy' });

    setPlatform('linux');
    expect(await getState({})).toEqual({
      platform: 'linux',
      options: ['auto', 'simulated', 'none'],
      effective: 'simulated',
      systemReducedTransparency: false,
    });
    // Linux 无系统级开关：nativeTheme 旗标不采信。
    nativeTheme.prefersReducedTransparency = true;
    expect(await getState({})).toMatchObject({
      effective: 'simulated',
      systemReducedTransparency: false,
    });

    setPlatform('win32', '10.0.26200');
    expect(await getState({})).toMatchObject({
      effective: 'none',
      systemReducedTransparency: true,
    });

    nativeTheme.prefersReducedTransparency = false;
    writePrefs(['windowMaterial: mica', 'transparencyEffects: false']);
    expect(await getState({})).toMatchObject({
      effective: 'none',
      systemReducedTransparency: false,
    });
  });

  it('ORISON_FORCE_MATERIAL 仅未打包态生效', async () => {
    const { getState } = windowHandlers();
    process.env.ORISON_FORCE_MATERIAL = 'simulated';
    expect(await getState({})).toMatchObject({ effective: 'simulated' });
    app.isPackaged = true;
    expect(await getState({})).toMatchObject({ effective: 'mica' });
    app.isPackaged = false;
    process.env.ORISON_FORCE_MATERIAL = 'bogus';
    expect(await getState({})).toMatchObject({ effective: 'mica' });
  });

  it('nativeTheme updated：降低透明度翻转才重解析施加 + 广播；仅亮暗变化不动作', () => {
    const win = fakeWindow();
    windowHandlers(() => win);
    expect(nativeTheme.on).toHaveBeenCalledWith('updated', expect.any(Function));
    const onUpdated = nativeTheme.on.mock.calls[0][1] as () => void;

    // 亮暗切换（降低透明度未变）→ 零动作。
    onUpdated();
    expect(win.setBackgroundColor).not.toHaveBeenCalled();
    expect(win.webContents.send).not.toHaveBeenCalled();

    // 系统开启降低透明度 → none + 广播。
    nativeTheme.prefersReducedTransparency = true;
    onUpdated();
    expect(win.setBackgroundColor).toHaveBeenCalledWith('#faf9f7');
    expect(win.webContents.send).toHaveBeenCalledWith(
      WINDOW_MATERIAL_CHANGED_CHANNEL,
      expect.objectContaining({ effective: 'none', systemReducedTransparency: true }),
    );

    // 关闭 → 回到 Mica。
    nativeTheme.prefersReducedTransparency = false;
    onUpdated();
    expect(win.setBackgroundMaterial).toHaveBeenLastCalledWith('mica');
    expect(win.webContents.send).toHaveBeenLastCalledWith(
      WINDOW_MATERIAL_CHANGED_CHANNEL,
      expect.objectContaining({ effective: 'mica', systemReducedTransparency: false }),
    );
  });

  it('监听器 app 生命周期恰装一次', () => {
    windowHandlers();
    registerWindowIpc((() => null) as never);
    expect(nativeTheme.on).toHaveBeenCalledTimes(1);
  });

  it('window:minimize/maximize/close 统一经 registerGuardedIpcOn 强校验主帧', () => {
    const win = {
      ...fakeWindow(),
      minimize: vi.fn(),
      maximize: vi.fn(),
      unmaximize: vi.fn(),
      isMaximized: vi.fn(() => false),
      close: vi.fn(),
    };
    on.mockReset();
    windowHandlers(() => win);
    const getOnListener = (ch: string) => {
      const call = on.mock.calls.find(([c]) => c === ch);
      if (!call) throw new Error(`no ipcMain.on listener for ${ch}`);
      return call[1] as (ev: unknown) => void;
    };
    const untrusted = {
      sender: { id: 1, mainFrame: { isDestroyed: () => false }, isDestroyed: () => false },
      senderFrame: { isDestroyed: () => false },
    };
    const trusted = normalizeMainFrameEvent({});

    for (const ch of ['window:minimize', 'window:maximize', 'window:close'] as const) {
      expect(() => getOnListener(ch)(untrusted)).toThrow('native IPC: untrusted-frame');
    }
    expect(win.minimize).not.toHaveBeenCalled();
    expect(win.maximize).not.toHaveBeenCalled();
    expect(win.close).not.toHaveBeenCalled();

    getOnListener('window:minimize')(trusted);
    getOnListener('window:maximize')(trusted);
    win.isMaximized.mockReturnValueOnce(true);
    getOnListener('window:maximize')(trusted);
    getOnListener('window:close')(trusted);
    expect(win.minimize).toHaveBeenCalledOnce();
    expect(win.maximize).toHaveBeenCalledOnce();
    expect(win.unmaximize).toHaveBeenCalledOnce();
    expect(win.close).toHaveBeenCalledOnce();
  });
});

describe('壁纸态暂停透明材质 + 主题感知不透明底色（P0 #2）', () => {
  it('启动期 resolveInitialWindowMaterial：有壁纸暂停 Win11 Mica 并按主题/customTheme.surface 选底色（暗 #1a1c1b / 亮 #faf9f7 / 自定义 surface）', () => {
    const wpUrl = 'closure-file:///C:/Users/demo/wallpaper/bg.png?v=1732752000';
    const darkWp = resolveInitialWindowMaterial({
      theme: 'dark',
      windowMaterial: 'mica',
      transparencyEffects: true,
      wallpaperUrl: wpUrl,
    });
    expect(darkWp.resolution).toEqual({ kind: 'none' });
    expect(darkWp.state.effective).toBe('none');
    expect(darkWp.options).toEqual({ backgroundColor: '#1a1c1b' });

    const lightWp = resolveInitialWindowMaterial({
      theme: 'light',
      windowMaterial: 'acrylic',
      transparencyEffects: true,
      wallpaperUrl: wpUrl,
    });
    expect(lightWp.resolution).toEqual({ kind: 'none' });
    expect(lightWp.options).toEqual({ backgroundColor: '#faf9f7' });

    const customDarkWp = resolveInitialWindowMaterial({
      theme: 'light',
      customTheme: { enabled: true, accent: '#7aa2f7', surface: '#161822', ink: '#e2e6f3' },
      windowMaterial: 'auto',
      transparencyEffects: true,
      wallpaperUrl: wpUrl,
    });
    expect(customDarkWp.resolution).toEqual({ kind: 'none' });
    expect(customDarkWp.options).toEqual({ backgroundColor: '#161822' });

    const customLightWp = resolveInitialWindowMaterial({
      theme: 'dark',
      customTheme: { enabled: true, accent: '#6b5b3e', surface: '#f8f4ec', ink: '#231f1a' },
      windowMaterial: 'auto',
      transparencyEffects: true,
      wallpaperUrl: wpUrl,
    });
    expect(customLightWp.resolution).toEqual({ kind: 'none' });
    expect(customLightWp.options).toEqual({ backgroundColor: '#f8f4ec' });

    // system + OS dark mode
    nativeTheme.shouldUseDarkColors = true;
    const systemDarkNoMaterial = resolveInitialWindowMaterial({
      theme: 'system',
      windowMaterial: 'none',
    });
    expect(systemDarkNoMaterial.options).toEqual({ backgroundColor: '#1a1c1b' });
  });

  it('运行时 save-user-preferences：设置壁纸撤销 Mica 并切主题底色；切换暗/亮/customTheme.surface 刷新底色；清除壁纸恢复 Mica', async () => {
    const { save } = configHandlers();
    const win = fakeWindow();
    const sender = { id: 9 };
    fromWebContents.mockReturnValue(win);

    // 1. 初始 Win11 Mica（无壁纸）
    await save(
      { sender },
      { ...base, theme: 'dark', windowMaterial: 'mica', transparencyEffects: true },
    );
    expect(win.setBackgroundMaterial).toHaveBeenCalledWith('mica');
    expect(win.setBackgroundColor).toHaveBeenCalledWith('#00000000');

    // 2. 设置壁纸 → 暂停 Mica，不透明底色按 dark 设为 #1a1c1b，广播 effective: 'none'
    win.setBackgroundColor.mockClear();
    win.setBackgroundMaterial.mockClear();
    win.webContents.send.mockClear();
    await save(
      { sender },
      {
        ...base,
        theme: 'dark',
        windowMaterial: 'mica',
        transparencyEffects: true,
        wallpaperUrl: 'closure-file:///C:/w/bg.png?v=1',
      },
    );
    expect(win.setBackgroundMaterial).toHaveBeenCalledWith('none');
    expect(win.setBackgroundColor).toHaveBeenCalledWith('#1a1c1b');
    expect(win.webContents.send).toHaveBeenCalledWith(
      WINDOW_MATERIAL_CHANGED_CHANNEL,
      expect.objectContaining({ effective: 'none' }),
    );

    // 3. 有壁纸时切到亮色 → 不重调 setBackgroundMaterial，只刷新底色为 #faf9f7
    win.setBackgroundColor.mockClear();
    win.setBackgroundMaterial.mockClear();
    win.webContents.send.mockClear();
    await save(
      { sender },
      {
        ...base,
        theme: 'light',
        windowMaterial: 'mica',
        transparencyEffects: true,
        wallpaperUrl: 'closure-file:///C:/w/bg.png?v=1',
      },
    );
    expect(win.setBackgroundMaterial).not.toHaveBeenCalled();
    expect(win.setBackgroundColor).toHaveBeenCalledWith('#faf9f7');
    expect(win.webContents.send).not.toHaveBeenCalled();

    // 4. 启用暗色 customTheme → 刷新底色为自定义 surface #161822
    win.setBackgroundColor.mockClear();
    win.setBackgroundMaterial.mockClear();
    await save(
      { sender },
      {
        ...base,
        theme: 'light',
        customTheme: { enabled: true, accent: '#7aa2f7', surface: '#161822', ink: '#e2e6f3' },
        windowMaterial: 'mica',
        transparencyEffects: true,
        wallpaperUrl: 'closure-file:///C:/w/bg.png?v=1',
      },
    );
    expect(win.setBackgroundMaterial).not.toHaveBeenCalled();
    expect(win.setBackgroundColor).toHaveBeenCalledWith('#161822');

    // 4b. 同极性变更 customTheme.surface（不带 windowMaterial/wallpaperUrl 键）→ 仍刷新底色为 #2a1020
    win.setBackgroundColor.mockClear();
    win.setBackgroundMaterial.mockClear();
    win.webContents.send.mockClear();
    await save(
      { sender },
      {
        ...base,
        theme: 'light',
        customTheme: { enabled: true, accent: '#7aa2f7', surface: '#2a1020', ink: '#e2e6f3' },
        wallpaperUrl: 'closure-file:///C:/w/bg.png?v=1',
      },
    );
    expect(win.setBackgroundMaterial).not.toHaveBeenCalled();
    expect(win.setBackgroundColor).toHaveBeenCalledWith('#2a1020');
    expect(win.webContents.send).not.toHaveBeenCalled();

    // 5. 清除壁纸 → 恢复 Win11 Mica + 透明底 + 广播 effective: 'mica'
    win.setBackgroundColor.mockClear();
    win.setBackgroundMaterial.mockClear();
    win.webContents.send.mockClear();
    await save(
      { sender },
      {
        ...base,
        theme: 'dark',
        windowMaterial: 'mica',
        transparencyEffects: true,
      },
    );
    expect(win.setBackgroundColor).toHaveBeenCalledWith('#00000000');
    expect(win.setBackgroundMaterial).toHaveBeenCalledWith('mica');
    expect(win.webContents.send).toHaveBeenCalledWith(
      WINDOW_MATERIAL_CHANGED_CHANNEL,
      expect.objectContaining({ effective: 'mica' }),
    );
  });

  it('macOS：有壁纸时调用 setVibrancy(null) 并铺暗色底色 #1a1c1b', async () => {
    setPlatform('darwin', '24.0.0');
    const { save } = configHandlers();
    const win = fakeWindow();
    fromWebContents.mockReturnValue(win);

    await save({ sender: {} }, { ...base, theme: 'dark', windowMaterial: 'auto' });
    expect(win.setVibrancy).toHaveBeenCalledWith('under-window');
    expect(win.setBackgroundColor).toHaveBeenCalledWith('#00000000');

    await save(
      { sender: {} },
      {
        ...base,
        theme: 'dark',
        windowMaterial: 'auto',
        wallpaperUrl: 'closure-file:///Users/demo/wallpaper/bg.png?v=7',
      },
    );
    expect(win.setVibrancy).toHaveBeenLastCalledWith(null);
    expect(win.setBackgroundColor).toHaveBeenLastCalledWith('#1a1c1b');
  });

  it('config:import-wallpaper 与 config:clear-wallpaper 即时刷新窗口材质与不透明底色', async () => {
    const { save, importWallpaper, clearWallpaper } = configHandlers();
    const win = fakeWindow();
    const sender = { id: 12 };
    fromWebContents.mockReturnValue(win);

    await save(
      { sender },
      { ...base, theme: 'dark', windowMaterial: 'mica', transparencyEffects: true },
    );
    expect(win.setBackgroundMaterial).toHaveBeenCalledWith('mica');

    const src = path.join(TEST_HOME, 'hero.png');
    writeFileSync(src, 'png-bytes');
    showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [src] });

    win.setBackgroundColor.mockClear();
    win.setBackgroundMaterial.mockClear();
    win.webContents.send.mockClear();
    const imported = (await importWallpaper({ sender })) as { url: string } | null;
    expect(imported?.url).toMatch(/^closure-file:\/\/\/.+\?v=\d+$/);
    expect(win.setBackgroundMaterial).toHaveBeenCalledWith('none');
    expect(win.setBackgroundColor).toHaveBeenCalledWith('#1a1c1b');
    expect(win.webContents.send).toHaveBeenCalledWith(
      WINDOW_MATERIAL_CHANGED_CHANNEL,
      expect.objectContaining({ effective: 'none' }),
    );

    win.setBackgroundColor.mockClear();
    win.setBackgroundMaterial.mockClear();
    win.webContents.send.mockClear();
    await clearWallpaper({ sender });
    expect(win.setBackgroundColor).toHaveBeenCalledWith('#00000000');
    expect(win.setBackgroundMaterial).toHaveBeenCalledWith('mica');
    expect(win.webContents.send).toHaveBeenCalledWith(
      WINDOW_MATERIAL_CHANGED_CHANNEL,
      expect.objectContaining({ effective: 'mica' }),
    );
  });

  it('nativeTheme updated：有壁纸且 theme=system 时，系统亮暗翻转同步刷新不透明窗口底色', () => {
    const win = fakeWindow();
    handle.mockReset();
    _resetWindowMaterialWatcherForTest();
    const prefsFile = resolvePrefsFile();
    mkdirSync(path.dirname(prefsFile), { recursive: true });
    writeFileSync(
      prefsFile,
      'theme: system\nlocale: system\nwallpaperUrl: closure-file:///C:/w/bg.png?v=1\n',
      'utf-8',
    );
    registerWindowIpc((() => win) as never);
    const onUpdated = nativeTheme.on.mock.calls[0][1] as () => void;

    nativeTheme.shouldUseDarkColors = true;
    onUpdated();
    expect(win.setBackgroundColor).toHaveBeenLastCalledWith('#1a1c1b');

    nativeTheme.shouldUseDarkColors = false;
    onUpdated();
    expect(win.setBackgroundColor).toHaveBeenLastCalledWith('#faf9f7');
  });
});
