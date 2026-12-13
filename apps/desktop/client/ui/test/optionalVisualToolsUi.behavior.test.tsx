// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  OPTIONAL_LOCAL_VISUAL_TOOL_REGISTRY_META,
  type OptionalLocalVisualToolId,
  type OptionalLocalVisualToolStatus,
  type PickPublishToolPathResult,
  type VisualAssetRecord,
  type VulkanPrecheckReasonCode,
} from '@closure/shared-contracts';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import {
  formatRedactedExecutablePath,
  visualStudioApi,
  type OptionalLocalVisualToolStatusWithMeta,
} from '../src/shared/api/visualStudioApi';
import { loadLocale, SUPPORTED_LOCALES, translate } from '../src/shared/i18n/useI18n';
import { useAppStore } from '../src/shared/store/appStore';
import { StudioDictionarySettingsPage } from '../src/shared/components/settings/StudioDictionarySettingsPage';
import { PublishBundleWorkspace } from '../src/features/editor/visualAssets/studio/PublishBundleWorkspace';

const CJK_RE = /[\u4e00-\u9fff]/;
const PROJECT_PATH = '/proj/opt-visual-tools';
const SHA_A = 'a'.repeat(64);

function makeT(locale: string) {
  return (key: string, vars?: Record<string, string | number>) => translate(locale, key, vars);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function metaFor(toolId: OptionalLocalVisualToolId) {
  return OPTIONAL_LOCAL_VISUAL_TOOL_REGISTRY_META.find((m) => m.toolId === toolId)!;
}

function makeToolStatus(
  toolId: OptionalLocalVisualToolId,
  overrides: Partial<OptionalLocalVisualToolStatus> = {},
): OptionalLocalVisualToolStatusWithMeta {
  return {
    toolId,
    installed: false,
    verifiedSha256: null,
    installedVersion: null,
    installDir: null,
    state: 'not_installed',
    downloadAvailable: false,
    calibrationStatus: 'pending_sha256_calibration',
    executableReady: false,
    executableRelPath: null,
    supportedPlatforms: toolId === 'waifu2x_caffe' ? ['win32'] : ['win32', 'darwin', 'linux'],
    platformSupported: true,
    customExecutablePath: null,
    errorMessage: null,
    ...overrides,
    meta: metaFor(toolId),
  };
}

function makeVisualAsset(): VisualAssetRecord {
  return {
    assetId: 'asset-opt-1',
    projectId: 'proj-opt',
    sha256: SHA_A,
    relativePath: 'media/visual/hero.png',
    mimeType: 'image/png',
    byteLength: 1024,
    width: 832,
    height: 1216,
    originKind: 'generated',
    parentAssetId: null,
    derivationKind: 'root',
    recipeId: null,
    stylePackId: null,
    sourceHash: null,
    promptFingerprint: 'silver hair',
    rail: 'general',
    blurOverride: 'auto',
    metadataSource: 'none',
    seed: 7,
    createdAt: '2026-11-28T00:00:00.000Z',
    updatedAt: '2026-11-28T00:00:00.000Z',
    deletedAt: null,
  };
}

function makeSettingsBridge(
  tools: OptionalLocalVisualToolStatusWithMeta[],
  pickPublishToolPath = vi.fn(),
) {
  return {
    dictionaryStats: vi.fn(async () => ({
      builtinDbPath: null,
      builtinConnected: true,
      tagsGeneral: 100,
      recipesGeneral: 10,
      guidesGeneral: 2,
      creditsTotal: 20,
      localProfileConnected: true,
      includeLocalAdultRail: false,
      personalCodexGeneral: 0,
      personalCodexAdultOnly: 0,
      communityDictGeneral: 0,
      communityDictAdultOnly: 0,
    })),
    getScopePrefs: vi.fn(async () => ({
      includeLocalAdultRail: false,
      linkSafeVisualBlurShield: false,
      enabledCommunityPackIds: [],
      enabledCodexSourceIds: [],
    })),
    listCommunityPacks: vi.fn(async () => []),
    codexListSources: vi.fn(async () => []),
    creditsList: vi.fn(async () => []),
    publishToolsStatus: vi.fn(async () => ({
      tools,
      autoMosaicsHook: {
        bundled: false as const,
        enabled: false,
        executablePath: null,
        extraArgs: [],
      },
    })),
    pickPublishToolPath,
    onCommunityDictInstallProgress: vi.fn(() => () => {}),
    onToolDownloadProgress: vi.fn(() => () => {}),
  };
}

beforeAll(async () => {
  await Promise.all(SUPPORTED_LOCALES.map((loc) => loadLocale(loc)));
});

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  useAppStore.setState({
    resolvedLocale: 'zh-CN',
    currentProject: {
      projectId: 'proj-opt',
      name: 'Test Novel',
      path: PROJECT_PATH,
      type: 'novel',
    },
    projectOpenEpoch: 1,
    visualAssets: [makeVisualAsset()],
    visualOptionalTools: [],
    visualProfileError: null,
    novelChapters: [],
    creativeFields: {},
  } as never);
});

afterEach(() => {
  cleanup();
  delete (window as unknown as { closureDesktop?: unknown }).closureDesktop;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Group B Item 4 · API, path redaction & visualStudioSlice wiring', () => {
  it('redacts OS usernames in home paths while preserving readable tail segments and system binary paths', () => {
    expect(
      formatRedactedExecutablePath(
        'C:\\Users\\Alice\\Tools\\realesrgan\\realesrgan-ncnn-vulkan.exe',
      ),
    ).toBe('~/Tools/realesrgan/realesrgan-ncnn-vulkan.exe');
    expect(
      formatRedactedExecutablePath('/home/alice/tools/realesrgan/v0.2.5/realesrgan-ncnn-vulkan'),
    ).toBe('~/.../v0.2.5/realesrgan-ncnn-vulkan');
    expect(formatRedactedExecutablePath('/Users/bob/bin/realesrgan-ncnn-vulkan')).toBe(
      '~/bin/realesrgan-ncnn-vulkan',
    );
    expect(formatRedactedExecutablePath('/usr/local/bin/realesrgan-ncnn-vulkan')).toBe(
      '/usr/local/bin/realesrgan-ncnn-vulkan',
    );
    expect(formatRedactedExecutablePath(null)).toBe('');
  });

  it('visualStudioApi.pickPublishToolPath passes strict { toolId, clear? } payloads and handles unavailable/errors', async () => {
    const unavailableRes = await visualStudioApi.pickPublishToolPath({
      toolId: 'realesrgan_ncnn_vulkan',
    });
    expect(unavailableRes.ok).toBe(false);
    if (!unavailableRes.ok) expect(unavailableRes.unavailable).toBe(true);

    const pickSpy = vi.fn(
      async (input: unknown): Promise<PickPublishToolPathResult> => ({
        toolId: 'realesrgan_ncnn_vulkan',
        canceled: false,
        customExecutablePath: '/usr/local/bin/realesrgan-ncnn-vulkan',
        status: {
          ...makeToolStatus('realesrgan_ncnn_vulkan', {
            installed: true,
            installedVersion: 'custom',
            installDir: '/usr/local/bin',
            state: 'ready',
            executableReady: true,
            customExecutablePath: '/usr/local/bin/realesrgan-ncnn-vulkan',
          }),
        },
      }),
    );
    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      visualStudio: { pickPublishToolPath: pickSpy },
    };

    const okRes = await visualStudioApi.pickPublishToolPath({
      toolId: 'realesrgan_ncnn_vulkan',
      clear: false,
    });
    expect(okRes.ok).toBe(true);
    expect(pickSpy).toHaveBeenCalledWith({ toolId: 'realesrgan_ncnn_vulkan' });

    await visualStudioApi.pickPublishToolPath({
      toolId: 'realesrgan_ncnn_vulkan',
      clear: true,
    });
    expect(pickSpy).toHaveBeenLastCalledWith({ toolId: 'realesrgan_ncnn_vulkan', clear: true });
  });

  it('visualStudioSlice.pickVisualOptionalToolPath updates status list immediately and discards stale out-of-order responses', async () => {
    const slowOld = deferred<PickPublishToolPathResult>();
    const fastNew = deferred<PickPublishToolPathResult>();
    const pickSpy = vi
      .fn()
      .mockImplementationOnce(() => slowOld.promise)
      .mockImplementationOnce(() => fastNew.promise)
      .mockRejectedValueOnce(new Error('VISUAL_TOOL_CUSTOM_PATH_INVALID: bad executable'));

    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      visualStudio: { pickPublishToolPath: pickSpy },
    };

    useAppStore.setState({
      visualOptionalTools: [makeToolStatus('realesrgan_ncnn_vulkan')],
    } as never);

    const pOld = useAppStore
      .getState()
      .pickVisualOptionalToolPath({ toolId: 'realesrgan_ncnn_vulkan' });
    const pNew = useAppStore
      .getState()
      .pickVisualOptionalToolPath({ toolId: 'realesrgan_ncnn_vulkan', clear: true });

    const clearedStatus: OptionalLocalVisualToolStatus = {
      toolId: 'realesrgan_ncnn_vulkan',
      installed: false,
      verifiedSha256: null,
      installedVersion: null,
      installDir: null,
      state: 'not_installed',
      downloadAvailable: false,
      calibrationStatus: 'pending_sha256_calibration',
      executableReady: false,
      platformSupported: true,
      customExecutablePath: null,
      errorMessage: null,
    };
    fastNew.resolve({
      toolId: 'realesrgan_ncnn_vulkan',
      canceled: false,
      cleared: true,
      customExecutablePath: null,
      status: clearedStatus,
    });
    const newResult = await pNew;
    expect(newResult?.cleared).toBe(true);
    expect(useAppStore.getState().visualOptionalTools[0]?.customExecutablePath).toBeNull();

    // Stale older response arrives later -> must NOT overwrite cleared state
    slowOld.resolve({
      toolId: 'realesrgan_ncnn_vulkan',
      canceled: false,
      customExecutablePath: '/home/stale/realesrgan-ncnn-vulkan',
      status: {
        ...clearedStatus,
        installed: true,
        state: 'ready',
        executableReady: true,
        customExecutablePath: '/home/stale/realesrgan-ncnn-vulkan',
      },
    });
    expect(await pOld).toBeNull();
    expect(useAppStore.getState().visualOptionalTools[0]?.customExecutablePath).toBeNull();

    // Error call records visualProfileError and returns null
    const errResult = await useAppStore
      .getState()
      .pickVisualOptionalToolPath({ toolId: 'realesrgan_ncnn_vulkan' });
    expect(errResult).toBeNull();
    expect(useAppStore.getState().visualProfileError).toContain('VISUAL_TOOL_CUSTOM_PATH_INVALID');
  });
});

describe('Group B Item 4 · StudioDictionarySettingsPage multi-platform filtering, Linux Vulkan precheck & native binary picker', () => {
  it('hides non-Windows waifu2x_caffe, shows localized Linux Vulkan warning for all 3 reasonCodes, and distinguishes pending online checksum vs local binary binding', async () => {
    const reasons: Array<{ code: VulkanPrecheckReasonCode; enNeedle: string; zhNeedle: string }> = [
      { code: 'missing_icd', enNeedle: 'ICD JSON', zhNeedle: '显卡驱动清单' },
      { code: 'missing_libvulkan', enNeedle: 'libvulkan.so.1', zhNeedle: 'libvulkan.so.1' },
      { code: 'missing_both', enNeedle: 'Both the Vulkan loader', zhNeedle: '同时缺少' },
    ];

    for (const { code, enNeedle, zhNeedle } of reasons) {
      cleanup();
      const linuxTools: OptionalLocalVisualToolStatusWithMeta[] = [
        makeToolStatus('realesrgan_ncnn_vulkan', {
          platformSupported: true,
          vulkanPrecheck: {
            available: false,
            skipped: false,
            reasonCode: code,
            icdFiles: [],
            hasLibVulkan: code === 'missing_icd',
          },
        }),
        makeToolStatus('waifu2x_caffe', {
          platformSupported: false,
          supportedPlatforms: ['win32'],
        }),
        makeToolStatus('camie_tagger_v2', { platformSupported: true }),
      ];

      (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
        visualStudio: makeSettingsBridge(linuxTools),
      };

      const { rerender } = render(
        <ClosureFluentProvider>
          <StudioDictionarySettingsPage t={makeT('en-US')} />
        </ClosureFluentProvider>,
      );

      fireEvent.click(screen.getByTestId('visual-settings-tab-local-tools'));

      const vulkanBanner = await screen.findByTestId(
        'local-tool-vulkan-warning-realesrgan_ncnn_vulkan',
      );
      expect(vulkanBanner.textContent).toContain(enNeedle);
      expect(vulkanBanner.textContent).not.toMatch(CJK_RE);
      expect(screen.getByTestId('local-tool-state-realesrgan_ncnn_vulkan').textContent).toBe(
        'Vulkan unavailable',
      );

      // waifu2x_caffe MUST be hidden when platformSupported === false
      expect(screen.queryByTestId('local-tool-card-waifu2x_caffe')).toBeNull();
      // ONNX tagger stays visible and MUST NOT render custom binary picker button
      expect(screen.getByTestId('local-tool-card-camie_tagger_v2')).toBeInTheDocument();
      expect(screen.queryByTestId('local-tool-pick-btn-camie_tagger_v2')).toBeNull();

      // Pending online download disabled, while local binary picker & hint stay clearly available
      expect(screen.getByTestId('local-tool-download-btn-realesrgan_ncnn_vulkan')).toBeDisabled();
      expect(
        screen.getByTestId('local-tool-custom-available-badge-realesrgan_ncnn_vulkan'),
      ).toBeInTheDocument();
      expect(
        screen.getByTestId('local-tool-custom-hint-realesrgan_ncnn_vulkan').textContent,
      ).toContain('local executable');
      expect(screen.getByTestId('local-tool-pick-btn-realesrgan_ncnn_vulkan')).not.toBeDisabled();

      // Re-render in zh-CN and verify localized warning text
      rerender(
        <ClosureFluentProvider>
          <StudioDictionarySettingsPage t={makeT('zh-CN')} />
        </ClosureFluentProvider>,
      );
      expect(
        screen.getByTestId('local-tool-vulkan-warning-realesrgan_ncnn_vulkan').textContent,
      ).toContain(zhNeedle);
    }
  });

  it('binds and clears a local binary via pickPublishToolPath with redacted path display, cancel handling, error handling, and unmount safety', async () => {
    const pickSpy = vi.fn();
    const tools = [
      makeToolStatus('realesrgan_ncnn_vulkan', {
        platformSupported: true,
        vulkanPrecheck: { available: true, skipped: false, hasLibVulkan: true },
      }),
      makeToolStatus('waifu2x_caffe', { platformSupported: true }),
    ];

    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      visualStudio: makeSettingsBridge(tools, pickSpy),
    };

    const { unmount } = render(
      <ClosureFluentProvider>
        <StudioDictionarySettingsPage t={makeT('zh-CN')} />
      </ClosureFluentProvider>,
    );

    fireEvent.click(screen.getByTestId('visual-settings-tab-local-tools'));
    const pickBtn = await screen.findByTestId('local-tool-pick-btn-realesrgan_ncnn_vulkan');

    // 1. User cancels native picker -> no error, no fake success
    pickSpy.mockResolvedValueOnce({
      toolId: 'realesrgan_ncnn_vulkan',
      canceled: true,
      customExecutablePath: null,
      status: makeToolStatus('realesrgan_ncnn_vulkan'),
    });
    fireEvent.click(pickBtn);
    await waitFor(() => expect(pickSpy).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('visual-settings-notice')).toBeNull();
    expect(screen.queryByTestId('local-tool-custom-path-row-realesrgan_ncnn_vulkan')).toBeNull();

    // 2. User selects a valid local binary -> immediate Ready state + redacted path (username stripped) + store synced
    const boundPath = '/home/secretuser/bin/realesrgan-ncnn-vulkan';
    pickSpy.mockResolvedValueOnce({
      toolId: 'realesrgan_ncnn_vulkan',
      canceled: false,
      customExecutablePath: boundPath,
      status: {
        toolId: 'realesrgan_ncnn_vulkan',
        installed: true,
        verifiedSha256: null,
        installedVersion: 'custom',
        installDir: '/home/secretuser/bin',
        state: 'ready',
        downloadAvailable: false,
        calibrationStatus: 'pending_sha256_calibration',
        executableReady: true,
        platformSupported: true,
        customExecutablePath: boundPath,
        errorMessage: null,
      },
    });
    fireEvent.click(pickBtn);
    const customPathEl = await screen.findByTestId('local-tool-custom-path-realesrgan_ncnn_vulkan');
    expect(customPathEl.textContent).toBe('~/bin/realesrgan-ncnn-vulkan');
    expect(customPathEl.textContent).not.toContain('secretuser');
    expect(screen.getByTestId('local-tool-state-realesrgan_ncnn_vulkan').textContent).toBe(
      '已就绪',
    );
    expect(
      screen.getByTestId('local-tool-custom-badge-realesrgan_ncnn_vulkan'),
    ).toBeInTheDocument();
    expect(
      useAppStore.getState().visualOptionalTools.find((x) => x.toolId === 'realesrgan_ncnn_vulkan')
        ?.customExecutablePath,
    ).toBe(boundPath);

    // 3. Clear custom path -> invokes { toolId, clear: true } and restores pending_calibration state
    pickSpy.mockResolvedValueOnce({
      toolId: 'realesrgan_ncnn_vulkan',
      canceled: false,
      cleared: true,
      customExecutablePath: null,
      status: {
        toolId: 'realesrgan_ncnn_vulkan',
        installed: false,
        verifiedSha256: null,
        installedVersion: null,
        installDir: null,
        state: 'not_installed',
        downloadAvailable: false,
        calibrationStatus: 'pending_sha256_calibration',
        executableReady: false,
        platformSupported: true,
        customExecutablePath: null,
        errorMessage: null,
      },
    });
    fireEvent.click(screen.getByTestId('local-tool-clear-btn-realesrgan_ncnn_vulkan'));
    await waitFor(() => {
      expect(screen.queryByTestId('local-tool-custom-path-row-realesrgan_ncnn_vulkan')).toBeNull();
    });
    expect(pickSpy).toHaveBeenLastCalledWith({ toolId: 'realesrgan_ncnn_vulkan', clear: true });
    expect(screen.getByTestId('local-tool-state-realesrgan_ncnn_vulkan').textContent).toBe(
      '校验和待校准',
    );

    // 4. Backend validation error shows localized error notice
    pickSpy.mockRejectedValueOnce(new Error('Executable filename not in allowlist'));
    fireEvent.click(screen.getByTestId('local-tool-pick-btn-realesrgan_ncnn_vulkan'));
    const errBanner = await screen.findByTestId('visual-settings-notice');
    expect(errBanner.textContent).toContain('Executable filename not in allowlist');

    // 5. Unmount while native picker is still pending -> settles safely without errors
    const pendingPick = deferred<PickPublishToolPathResult>();
    pickSpy.mockImplementationOnce(() => pendingPick.promise);
    fireEvent.click(screen.getByTestId('local-tool-pick-btn-realesrgan_ncnn_vulkan'));
    unmount();
    await act(async () => {
      pendingPick.resolve({
        toolId: 'realesrgan_ncnn_vulkan',
        canceled: true,
        customExecutablePath: null,
        status: makeToolStatus('realesrgan_ncnn_vulkan'),
      });
      await Promise.resolve();
    });
  });

  it('shows invalid custom binary alert when a previously bound path fails verification', async () => {
    const tools = [
      makeToolStatus('realesrgan_ncnn_vulkan', {
        installed: false,
        state: 'error',
        executableReady: false,
        platformSupported: true,
        customExecutablePath: '/home/alice/deleted/realesrgan-ncnn-vulkan',
        errorMessage: 'File does not exist',
      }),
    ];
    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      visualStudio: makeSettingsBridge(tools),
    };

    render(
      <ClosureFluentProvider>
        <StudioDictionarySettingsPage t={makeT('en-US')} />
      </ClosureFluentProvider>,
    );
    fireEvent.click(screen.getByTestId('visual-settings-tab-local-tools'));

    expect(
      await screen.findByTestId('local-tool-custom-invalid-realesrgan_ncnn_vulkan'),
    ).toBeInTheDocument();
    expect(screen.getByTestId('local-tool-state-realesrgan_ncnn_vulkan').textContent).toBe(
      'Custom program unavailable',
    );
    expect(screen.getByTestId('local-tool-custom-path-realesrgan_ncnn_vulkan').textContent).toBe(
      '~/deleted/realesrgan-ncnn-vulkan',
    );
  });
});

describe('Group B Item 4 · PublishBundleWorkspace platform filter, Vulkan precheck & quick local binary binding', () => {
  it('hides unsupported waifu2x_caffe, displays Vulkan warning & blocks upscaler selection when Vulkan is unavailable', async () => {
    useAppStore.setState({
      resolvedLocale: 'en-US',
      visualOptionalTools: [
        makeToolStatus('realesrgan_ncnn_vulkan', {
          installed: true,
          installedVersion: 'custom',
          installDir: '/usr/local/bin',
          state: 'ready',
          executableReady: true,
          platformSupported: true,
          customExecutablePath: '/usr/local/bin/realesrgan-ncnn-vulkan',
          vulkanPrecheck: {
            available: false,
            skipped: false,
            reasonCode: 'missing_both',
            icdFiles: [],
            hasLibVulkan: false,
          },
        }),
        makeToolStatus('waifu2x_caffe', {
          platformSupported: false,
          supportedPlatforms: ['win32'],
        }),
      ],
    } as never);

    render(
      <ClosureFluentProvider>
        <PublishBundleWorkspace
          projectId="proj-opt"
          projectPath={PROJECT_PATH}
          t={makeT('en-US')}
        />
      </ClosureFluentProvider>,
    );

    // Unsupported waifu2x_caffe hidden completely
    expect(screen.queryByTestId('vs-publish-tool-badge-waifu2x_caffe')).toBeNull();
    expect(screen.queryByTestId('vs-publish-tool-picker-waifu2x_caffe')).toBeNull();

    // Real-ESRGAN blocked by Linux Vulkan precheck -> excluded from select + clear warning banner
    expect(screen.queryByTestId('vs-publish-upscaler-select')).toBeNull();
    expect(
      screen.getByTestId('vs-publish-tool-badge-realesrgan_ncnn_vulkan').textContent,
    ).toContain('Vulkan unavailable');
    const warning = screen.getByTestId('vs-publish-vulkan-warning-realesrgan_ncnn_vulkan');
    expect(warning.textContent).toContain('libvulkan.so.1');
    expect(warning.textContent).not.toMatch(CJK_RE);
    expect(screen.getByTestId('vs-publish-upscaler-guidance').textContent).toContain(
      'Linux Vulkan runtime is incomplete',
    );
  });

  it('binds and clears a local binary directly in PublishBundleWorkspace and updates the upscaler dropdown live', async () => {
    const pickSpy = vi.fn();
    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      visualStudio: { pickPublishToolPath: pickSpy },
    };

    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      visualOptionalTools: [
        makeToolStatus('realesrgan_ncnn_vulkan', {
          platformSupported: true,
          vulkanPrecheck: { available: true, skipped: false, hasLibVulkan: true },
        }),
        makeToolStatus('waifu2x_caffe', {
          platformSupported: false,
          supportedPlatforms: ['win32'],
        }),
      ],
    } as never);

    render(
      <ClosureFluentProvider>
        <PublishBundleWorkspace
          projectId="proj-opt"
          projectPath={PROJECT_PATH}
          t={makeT('zh-CN')}
        />
      </ClosureFluentProvider>,
    );

    expect(screen.queryByTestId('vs-publish-upscaler-select')).toBeNull();
    expect(screen.queryByTestId('vs-publish-tool-picker-waifu2x_caffe')).toBeNull();

    pickSpy.mockResolvedValueOnce({
      toolId: 'realesrgan_ncnn_vulkan',
      canceled: false,
      customExecutablePath: '/home/writer/tools/realesrgan-ncnn-vulkan',
      status: {
        toolId: 'realesrgan_ncnn_vulkan',
        installed: true,
        verifiedSha256: null,
        installedVersion: 'custom',
        installDir: '/home/writer/tools',
        state: 'ready',
        downloadAvailable: false,
        calibrationStatus: 'pending_sha256_calibration',
        executableReady: true,
        platformSupported: true,
        vulkanPrecheck: { available: true, skipped: false, hasLibVulkan: true },
        customExecutablePath: '/home/writer/tools/realesrgan-ncnn-vulkan',
        errorMessage: null,
      },
    });

    fireEvent.click(screen.getByTestId('vs-publish-tool-pick-btn-realesrgan_ncnn_vulkan'));

    const select = await screen.findByTestId('vs-publish-upscaler-select');
    expect(select).toBeInTheDocument();
    expect(
      screen.getByTestId('vs-publish-tool-custom-path-realesrgan_ncnn_vulkan').textContent,
    ).toBe('~/tools/realesrgan-ncnn-vulkan');
    expect(
      screen.getByTestId('vs-publish-tool-badge-realesrgan_ncnn_vulkan').textContent,
    ).toContain('本机程序');

    // Clear bound path -> dropdown hides immediately
    pickSpy.mockResolvedValueOnce({
      toolId: 'realesrgan_ncnn_vulkan',
      canceled: false,
      cleared: true,
      customExecutablePath: null,
      status: {
        toolId: 'realesrgan_ncnn_vulkan',
        installed: false,
        verifiedSha256: null,
        installedVersion: null,
        installDir: null,
        state: 'not_installed',
        downloadAvailable: false,
        calibrationStatus: 'pending_sha256_calibration',
        executableReady: false,
        platformSupported: true,
        vulkanPrecheck: { available: true, skipped: false, hasLibVulkan: true },
        customExecutablePath: null,
        errorMessage: null,
      },
    });

    fireEvent.click(screen.getByTestId('vs-publish-tool-clear-btn-realesrgan_ncnn_vulkan'));
    await waitFor(() => expect(screen.queryByTestId('vs-publish-upscaler-select')).toBeNull());
    expect(screen.queryByTestId('vs-publish-tool-custom-path-realesrgan_ncnn_vulkan')).toBeNull();
  });

  it('resolves all 21 new optional-tool i18n keys cleanly across all 10 supported locales without raw keys or missing vars', () => {
    const keysWithVars: Array<[string, Record<string, string | number> | undefined]> = [
      ['imageStudio.workbench.publish.toolReadyCustom', undefined],
      ['imageStudio.workbench.publish.toolCustomBoundBadge', undefined],
      ['imageStudio.workbench.publish.toolCustomAvailableBadge', undefined],
      ['imageStudio.workbench.publish.toolCustomPathLabel', undefined],
      ['imageStudio.workbench.publish.toolCustomPathInvalid', undefined],
      ['imageStudio.workbench.publish.toolCustomPathInvalidNotice', undefined],
      ['imageStudio.workbench.publish.toolPendingCalibrationWithCustomHint', undefined],
      ['imageStudio.workbench.publish.toolPickLocalBtn', undefined],
      ['imageStudio.workbench.publish.toolChangeLocalBtn', undefined],
      ['imageStudio.workbench.publish.toolClearLocalBtn', undefined],
      [
        'imageStudio.workbench.publish.toolPickSuccess',
        { name: 'Real-ESRGAN', path: '~/bin/realesrgan' },
      ],
      ['imageStudio.workbench.publish.toolClearSuccess', { name: 'Real-ESRGAN' }],
      ['imageStudio.workbench.publish.toolPickFailed', { name: 'Real-ESRGAN', reason: 'EACCES' }],
      ['imageStudio.workbench.publish.toolClearFailed', { name: 'Real-ESRGAN', reason: 'EIO' }],
      ['imageStudio.workbench.publish.toolVulkanUnavailable', undefined],
      ['imageStudio.workbench.publish.vulkanPrecheckTitle', { name: 'Real-ESRGAN' }],
      ['imageStudio.workbench.publish.vulkanReason_missing_icd', undefined],
      ['imageStudio.workbench.publish.vulkanReason_missing_libvulkan', undefined],
      ['imageStudio.workbench.publish.vulkanReason_missing_both', undefined],
      ['imageStudio.workbench.publish.vulkanReason_unknown', undefined],
      ['imageStudio.workbench.publish.upscalerVulkanBlockedGuidance', undefined],
    ];

    for (const locale of SUPPORTED_LOCALES) {
      for (const [key, vars] of keysWithVars) {
        const rendered = translate(locale, key, vars);
        expect(rendered, `${locale}:${key}`).not.toBe(key);
        expect(rendered.trim().length, `${locale}:${key}`).toBeGreaterThan(0);
        expect(rendered, `${locale}:${key}`).not.toMatch(/\{[a-zA-Z0-9_]+\}/);
      }
    }
  });
});
