import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createHeadlessPlatformAdapter,
  decryptWithSecretStoragePort,
  encryptWithSecretStoragePort,
  requireDesktopCapability,
  type SecretStorageBackendPort,
} from '@closure/shell-core/platform/adapter';
import {
  attachElectronUiBindings,
  createElectronSecretStorageBackend,
  unwrapHostWindowHandle,
  wrapBrowserWindowAsHostHandle,
} from '../../main/platform/electronUiBindings';
import {
  assertTrustedRequestContextViaPort,
  createHeadlessFrameGuardPort,
  isTrustedRequestContextViaPort,
  registerFrameGuardPort,
  resetFrameGuardPortForTest,
} from '@closure/shell-core/core/frameGuardPort';
import {
  createNodeFallbackHostPathsPort,
  registerHostPathsPort,
  requireHostPathsPort,
  resetHostPathsPortForTest,
  resolveHostPathsPort,
} from '@closure/shell-core/core/hostPathsPort';
import {
  createHeadlessMediaHostPort,
  registerMediaHostPort,
  requireMediaHostPort,
  resetMediaHostPortForTest,
  resolveMediaHostPort,
} from '@closure/shell-core/core/mediaHostPort';
import {
  createHeadlessNotifyUiPort,
  emitUiNotification,
  registerNotifyUiPort,
  resetNotifyUiPortForTest,
  subscribeNotifyUiEvents,
} from '@closure/shell-core/core/notifyUiPort';

describe('BS Mode 2 HeadlessPlatformAdapter & Cross-Host Core Ports Contract', () => {
  afterEach(() => {
    resetHostPathsPortForTest();
    resetNotifyUiPortForTest();
    resetMediaHostPortForTest();
    resetFrameGuardPortForTest();
  });

  it.each(['linux', 'darwin', 'win32'] as const)(
    'enforces Fail-Closed credentials and undefined desktop ports on headless %s host',
    async (hostPlatform) => {
      const adapter = createHeadlessPlatformAdapter({
        platform: hostPlatform,
        arch: hostPlatform === 'darwin' ? 'arm64' : 'x64',
        env: {},
      });

      expect(adapter.hostMode).toBe('headless-server');
      expect(adapter.platform).toBe(hostPlatform);
      expect(adapter.desktopOpen).toBeUndefined();
      expect(adapter.appIntegration).toBeUndefined();
      expect(adapter.windowChrome).toBeUndefined();

      // Capability probes never crash in headless mode
      expect(requireDesktopCapability(adapter, 'desktopOpen')).toEqual({
        supported: false,
        reason: 'headless-host',
      });
      expect(requireDesktopCapability(adapter, 'appIntegration')).toEqual({
        supported: false,
        reason: 'headless-host',
      });
      expect(requireDesktopCapability(adapter, 'windowChrome')).toEqual({
        supported: false,
        reason: 'headless-host',
      });

      // Strict Fail-Closed credentials when no external KMS/Vault backend is injected
      expect(adapter.credentials.getSecretStorageBackend()).toBeUndefined();
      const diag = adapter.credentials.probeKeyEncryptionDiagnostics();
      expect(diag.available).toBe(false);
      expect(diag.backend).toBeNull();
      expect(diag.reason).toBe('safe-storage-unavailable');
      expect(diag.remediationCode).toBe('linux-headless-session-only');

      // Does not scrape interactive desktop keychains in headless mode
      expect(await adapter.credentials.probeExternalCliCredentials('claude-code')).toBeNull();
      expect(await adapter.credentials.probeExternalCliCredentials('codex')).toBeNull();

      // Still delegates OS compute routing to underlying host OS implementation
      const routing = adapter.computeBackend.resolveInferenceRouting();
      if (hostPlatform === 'darwin') {
        expect(routing.llamaBackend).toBe('metal');
        expect(routing.llamaGpuLayers).toBe(99);
      } else if (hostPlatform === 'win32') {
        expect(routing.llamaBackend).toBe('cuda');
      } else {
        expect(routing.platform).toBe('linux');
      }
    },
  );

  it('supports injected external KMS SecretStorageBackendPort with Electron 45+ async seams', async () => {
    const asyncEncrypt = vi.fn(async (plain: string) => Buffer.from(`kms:${plain}`, 'utf8'));
    const asyncDecrypt = vi.fn(async (buf: Buffer) => buf.toString('utf8').replace(/^kms:/, ''));
    const kmsBackend: SecretStorageBackendPort = {
      isEncryptionAvailable: () => true,
      encryptString: (plain) => Buffer.from(`sync:${plain}`, 'utf8'),
      decryptString: (buf) => buf.toString('utf8').replace(/^sync:/, ''),
      getSelectedStorageBackend: () => 'hashicorp-vault',
      encryptStringAsync: asyncEncrypt,
      decryptStringAsync: asyncDecrypt,
    };

    const adapter = createHeadlessPlatformAdapter({
      platform: 'linux',
      arch: 'x64',
      secretStorageBackend: kmsBackend,
    });

    expect(adapter.credentials.getSecretStorageBackend()).toBe(kmsBackend);
    const diag = adapter.credentials.probeKeyEncryptionDiagnostics();
    expect(diag).toMatchObject({
      available: true,
      backend: 'hashicorp-vault',
      reason: 'ok',
      remediationCode: 'none',
    });

    const cipher = await encryptWithSecretStoragePort(kmsBackend, 'sk-secret-token');
    expect(asyncEncrypt).toHaveBeenCalledWith('sk-secret-token');
    expect(await decryptWithSecretStoragePort(kmsBackend, cipher)).toBe('sk-secret-token');
    expect(asyncDecrypt).toHaveBeenCalledTimes(1);

    // Weak backend label is still rejected Fail-Closed even in headless mode
    const weakHeadless = createHeadlessPlatformAdapter({
      platform: 'linux',
      secretStorageBackend: {
        ...kmsBackend,
        getSelectedStorageBackend: () => 'basic_text',
      },
    });
    const weakDiag = weakHeadless.credentials.probeKeyEncryptionDiagnostics();
    expect(weakDiag.available).toBe(false);
    expect(weakDiag.remediationCode).toBe('linux-headless-session-only');
  });

  it('validates HostPathsPort, NotifyUiPort, MediaHostPort, and Fail-Closed FrameGuardPort in headless mode', async () => {
    // 1. HostPathsPort
    expect(() => requireHostPathsPort()).toThrow('core-port-unregistered:hostPathsPort');
    const fallbackPaths = createNodeFallbackHostPathsPort({
      platform: 'linux',
      homeDir: '/srv/closure',
      env: { XDG_CONFIG_HOME: '/srv/closure/cfg' },
      appPath: '/opt/closure-server',
      resourcesPath: '/opt/closure-server/res',
    });
    registerHostPathsPort(fallbackPaths);
    expect(resolveHostPathsPort().getUserDataDir()).toBe('/srv/closure/cfg/Closure');
    expect(requireHostPathsPort().getResourcesPath()).toBe('/opt/closure-server/res');
    expect(requireHostPathsPort().isPackaged()).toBe(false);

    // 2. NotifyUiPort (SSE/WS broadcast + internal subscribers, best-effort never throws)
    const received: Array<{ channel: string; payload: unknown }> = [];
    const unsub = subscribeNotifyUiEvents((env) => {
      received.push({ channel: env.channel, payload: env.payload });
    });
    const unsubThrowing = subscribeNotifyUiEvents(() => {
      throw new Error('subscriber-crash');
    });
    const sseSent: unknown[] = [];
    registerNotifyUiPort(
      createHeadlessNotifyUiPort((env) => {
        sseSent.push(env);
        return 2;
      }),
    );

    const delivery = emitUiNotification(
      'material:changed',
      { id: 'm1' },
      { scope: 'project', projectId: 'p1' },
    );
    expect(delivery).toEqual({ sent: 3, failed: 1 });
    expect(received).toHaveLength(1);
    expect(sseSent).toHaveLength(1);
    unsub();
    unsubThrowing();

    // 3. MediaHostPort
    expect(() => requireMediaHostPort()).toThrow('core-port-unregistered:mediaHostPort');
    const mockFetch = vi.fn(async () => new Response('ok', { status: 200 }));
    const mediaPort = createHeadlessMediaHostPort({ fetchFn: mockFetch });
    registerMediaHostPort(mediaPort);
    expect((await resolveMediaHostPort().systemFetch('https://example.com')).status).toBe(200);
    expect(
      await mediaPort.renderOffscreenHtmlToPng!({ html: '<p>hi</p>', width: 100, height: 100 }),
    ).toEqual({
      supported: false,
      reason: 'headless-offscreen-renderer-unavailable',
    });
    expect(await mediaPort.renderPdfPagesToImages!(Buffer.from('%PDF'), 2)).toEqual([]);
    expect(await mediaPort.decodeAndResizeImage!({ bytes: Buffer.from([1, 2, 3]) })).toEqual({
      supported: false,
      reason: 'headless-native-image-unavailable',
    });

    // 4. FrameGuardPort (strictly Fail-Closed when unregistered!)
    expect(() => assertTrustedRequestContextViaPort({ kind: 'http-rpc', trusted: true })).toThrow(
      'core-port-unregistered:frameGuardPort',
    );
    expect(isTrustedRequestContextViaPort({ kind: 'http-rpc', trusted: true })).toBe(false);

    registerFrameGuardPort(
      createHeadlessFrameGuardPort((ctx) => ctx.trusted === true && ctx.principalId === 'user-1'),
    );
    expect(
      isTrustedRequestContextViaPort({ kind: 'http-rpc', trusted: true, principalId: 'user-1' }),
    ).toBe(true);
    expect(() =>
      assertTrustedRequestContextViaPort({
        kind: 'http-rpc',
        trusted: true,
        principalId: 'user-1',
      }),
    ).not.toThrow();
    expect(() =>
      assertTrustedRequestContextViaPort({
        kind: 'http-rpc',
        trusted: false,
        principalId: 'user-1',
      }),
    ).toThrow('native IPC: untrusted-frame');
    expect(() => assertTrustedRequestContextViaPort(null)).toThrow('native IPC: untrusted-frame');
  });

  it('validates electronUiBindings opaque HostWindowHandle, async safeStorage seam, and desktop ports', async () => {
    const sentToRenderer: Array<{ channel: string; args: unknown[] }> = [];
    const setBgMaterial = vi.fn();
    const setBgColor = vi.fn();
    const fakeWin = {
      id: 42,
      isDestroyed: () => false,
      isMaximized: () => false,
      isFullScreen: () => false,
      isMinimized: () => false,
      show: vi.fn(),
      hide: vi.fn(),
      focus: vi.fn(),
      restore: vi.fn(),
      close: vi.fn(),
      setBackgroundColor: setBgColor,
      setBackgroundMaterial: setBgMaterial,
      setVibrancy: vi.fn(),
      setProgressBar: vi.fn(),
      webContents: {
        isDestroyed: () => false,
        mainFrame: { isDestroyed: () => false },
        send: (channel: string, ...args: unknown[]) => sentToRenderer.push({ channel, args }),
      },
    } as unknown as Electron.BrowserWindow;

    const handle = wrapBrowserWindowAsHostHandle(fakeWin);
    expect(handle.id).toBe('42');
    expect(unwrapHostWindowHandle(handle)).toBe(fakeWin);
    handle.sendToRenderer('tool:event', { type: 'ok' });
    expect(sentToRenderer).toEqual([{ channel: 'tool:event', args: [{ type: 'ok' }] }]);

    // Electron 45+ async safeStorage fallback wrapping sync API
    const syncSafeStorage = createElectronSecretStorageBackend({
      isEncryptionAvailable: () => true,
      encryptString: (s) => Buffer.from(`enc:${s}`, 'utf8'),
      decryptString: (b) => b.toString('utf8').replace(/^enc:/, ''),
    })!;
    const cipher = await syncSafeStorage.encryptStringAsync!('hello');
    expect(await syncSafeStorage.decryptStringAsync!(cipher)).toBe('hello');

    // Electron 45+ native decryptStringAsync returning `{ result, shouldReEncrypt }`
    const e45SafeStorage = createElectronSecretStorageBackend({
      isEncryptionAvailable: () => true,
      encryptString: (s) => Buffer.from(s),
      decryptString: (b) => b.toString('utf8'),
      encryptStringAsync: async (s) => Buffer.from(`e45:${s}`, 'utf8'),
      decryptStringAsync: async (b) => ({
        result: b.toString('utf8').replace(/^e45:/, ''),
        shouldReEncrypt: false,
      }),
    })!;
    const e45Cipher = await e45SafeStorage.encryptStringAsync!('secret-45');
    expect(await e45SafeStorage.decryptStringAsync!(e45Cipher)).toBe('secret-45');

    // Attach Electron UI bindings onto a win32 adapter
    const base = createHeadlessPlatformAdapter({ platform: 'win32', arch: 'x64' });
    const openExternal = vi.fn(async () => undefined);
    const showOpenDialog = vi.fn(async () => ({ canceled: false, filePaths: ['C:\\a.txt'] }));
    const bound = attachElectronUiBindings(base, {
      platform: 'win32',
      env: {},
      safeStorageApi: {
        isEncryptionAvailable: () => true,
        encryptString: (s) => Buffer.from(s),
        decryptString: (b) => b.toString('utf8'),
      },
      shellApi: {
        openExternal,
        openPath: vi.fn(async () => ''),
        showItemInFolder: vi.fn(),
      } as unknown as Electron.Shell,
      dialogApi: {
        showOpenDialog,
        showSaveDialog: vi.fn(async () => ({ canceled: true, filePath: '' })),
      } as unknown as Electron.Dialog,
      appApi: {
        getLoginItemSettings: () => ({ openAtLogin: true }),
        setLoginItemSettings: vi.fn(),
        setAsDefaultProtocolClient: () => true,
      } as unknown as Electron.App,
      nativeThemeApi: {
        prefersReducedTransparency: false,
        shouldUseDarkColors: false,
      },
      osReleaseFn: () => '10.0.22631',
      fileExistsSync: () => true,
    });

    expect(bound.hostMode).toBe('desktop-electron');
    expect(requireDesktopCapability(bound, 'desktopOpen').supported).toBe(true);
    expect(requireDesktopCapability(bound, 'appIntegration').supported).toBe(true);
    expect(requireDesktopCapability(bound, 'windowChrome').supported).toBe(true);

    expect(await bound.desktopOpen!.openExternalUrl('https://example.com')).toEqual({ ok: true });
    expect(openExternal).toHaveBeenCalledWith('https://example.com/');
    expect(await bound.desktopOpen!.openExternalUrl('javascript:alert(1)')).toMatchObject({
      ok: false,
    });

    const matState = bound.windowChrome!.applyMaterialToWindow(handle, {
      windowMaterial: 'mica',
      transparencyEffects: true,
    });
    expect(matState?.effective).toBe('mica');
    expect(setBgMaterial).toHaveBeenCalledWith('mica');

    const picked = await bound.windowChrome!.showOpenDialog(handle, { title: 'Pick file' });
    expect(picked).toEqual(['C:\\a.txt']);
    expect(showOpenDialog).toHaveBeenCalledWith(fakeWin, { title: 'Pick file' });
  });
});
