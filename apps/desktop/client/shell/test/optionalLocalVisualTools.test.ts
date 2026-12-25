import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { rmBestEffort } from './rmBestEffort';

const TEST_ROOT = vi.hoisted(
  () =>
    (process.env.TEMP ?? process.cwd()) +
    (process.platform === 'win32' ? '\\' : '/') +
    `closure-opt-visual-tools-gb4-${process.pid}`,
);
const PROFILE_DIR = vi.hoisted(
  () => `${TEST_ROOT}${process.platform === 'win32' ? '\\' : '/'}profile`,
);
const ipcHandlers = vi.hoisted(
  () => new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
);

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => PROFILE_DIR },
  BrowserWindow: { getAllWindows: () => [], fromWebContents: () => null },
  dialog: { showOpenDialog: vi.fn() },
  ipcMain: {
    handle: vi.fn((channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => {
      ipcHandlers.set(channel, handler);
    }),
    removeHandler: vi.fn((channel: string) => {
      ipcHandlers.delete(channel);
    }),
    on: vi.fn(),
    removeListener: vi.fn(),
  },
  shell: { trashItem: vi.fn() },
}));

import {
  VISUAL_STUDIO_IPC_CHANNELS,
  optionalLocalVisualToolStatusSchema,
  pickPublishToolPathInputSchema,
  pickPublishToolPathResultSchema,
  type OptionalLocalVisualToolStatus,
  type PickPublishToolPathResult,
} from '@closure/shared-contracts';
import {
  OPTIONAL_LOCAL_VISUAL_TOOL_CATALOG,
  OPTIONAL_LOCAL_VISUAL_TOOL_PLATFORM_MATRIX,
  OptionalLocalVisualToolManager,
  VisualPipelineError,
  resolveOptionalVisualToolPlatformSpec,
  validateOptionalVisualToolExecutablePath,
} from '@closure/media-research/imageStudio/optionalLocalVisualTools';
import { createLocalVisualUpscalerRunner } from '../main/imageStudio/visualCoverAndPosterRenderer';
import { registerVisualDirectorIpc } from '../main/ipc/visualDirectorIpc';

const mainFrame = { isDestroyed: () => false };
const childFrame = { isDestroyed: () => false };
const fakeMainEvent = {
  sender: { id: 101, mainFrame, isDestroyed: () => false },
  senderFrame: mainFrame,
};
const fakeSubframeEvent = {
  sender: { id: 101, mainFrame, isDestroyed: () => false },
  senderFrame: childFrame,
};

describe('Group B Item 4: Multi-Platform Optional Visual Tools, Pick-Path IPC & Upscaler Runner', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ipcHandlers.clear();
    rmBestEffort(TEST_ROOT);
    fs.mkdirSync(PROFILE_DIR, { recursive: true });
  });

  afterAll(() => {
    rmBestEffort(TEST_ROOT);
  });

  it('upgrades catalog to unified supportedPlatforms + platformArtifacts across win32/linux/darwin with honest uncalibrated SHA-256', async () => {
    // 1. realesrgan_ncnn_vulkan covers win32/darwin/linux; linux ubuntu.zip & darwin macos.zip fail closed with null SHA-256
    const realesrgan = OPTIONAL_LOCAL_VISUAL_TOOL_CATALOG.realesrgan_ncnn_vulkan;
    expect(realesrgan.supportedPlatforms).toEqual(['win32', 'darwin', 'linux']);
    expect(realesrgan.platformArtifacts.win32?.pinnedDownloadUrl).toContain('20220424-windows.zip');
    expect(realesrgan.platformArtifacts.linux?.pinnedDownloadUrl).toContain('20220424-ubuntu.zip');
    expect(realesrgan.platformArtifacts.linux?.checksumCalibrated).toBe(false);
    expect(realesrgan.platformArtifacts.linux?.pinnedSha256).toBeNull();
    expect(realesrgan.platformArtifacts.darwin?.pinnedDownloadUrl).toContain('20220424-macos.zip');
    expect(realesrgan.platformArtifacts.darwin?.checksumCalibrated).toBe(false);
    expect(realesrgan.platformArtifacts.darwin?.pinnedSha256).toBeNull();
    expect(
      OPTIONAL_LOCAL_VISUAL_TOOL_PLATFORM_MATRIX.realesrgan_ncnn_vulkan?.linux?.downloadUrl,
    ).toContain('ubuntu.zip');

    // 2. waifu2x_caffe is explicitly win32-only and blocked on linux & darwin
    const waifu = OPTIONAL_LOCAL_VISUAL_TOOL_CATALOG.waifu2x_caffe;
    expect(waifu.supportedPlatforms).toEqual(['win32']);
    expect(
      resolveOptionalVisualToolPlatformSpec('waifu2x_caffe', 'linux').platformUnsupported,
    ).toBe(true);
    expect(
      resolveOptionalVisualToolPlatformSpec('waifu2x_caffe', 'darwin').platformUnsupported,
    ).toBe(true);
    expect(
      resolveOptionalVisualToolPlatformSpec('waifu2x_caffe', 'win32').platformUnsupported,
    ).toBe(false);

    // 3. Pure ONNX taggers share artifacts across all 3 platforms
    for (const onnxId of ['camie_tagger_v2', 'joytag', 'wd14_tagger', 'florence_2'] as const) {
      const policy = OPTIONAL_LOCAL_VISUAL_TOOL_CATALOG[onnxId];
      expect(policy.supportedPlatforms).toEqual(['win32', 'darwin', 'linux']);
      expect(policy.platformArtifacts.win32).toEqual(policy.platformArtifacts.linux);
      expect(policy.platformArtifacts.darwin).toEqual(policy.platformArtifacts.linux);
      expect(policy.platformArtifacts.linux?.archiveFormat).toBe('single_file');
    }

    // 4. Linux listToolStatuses attaches vulkanPrecheck on realesrgan, flags waifu2x unsupported, and blocks download
    const toolsRoot = path.join(TEST_ROOT, 'tools-linux-list');
    const linuxManager = new OptionalLocalVisualToolManager({
      platform: 'linux',
      vulkanPrecheck: () => ({
        available: false,
        skipped: false,
        icdFiles: [],
        hasLibVulkan: true,
        libVulkanPath: '/usr/lib/x86_64-linux-gnu/libvulkan.so.1',
        reasonCode: 'missing_icd',
      }),
    });
    const statuses = linuxManager.listToolStatuses(toolsRoot);
    const realesrganStatus = statuses.find((s) => s.toolId === 'realesrgan_ncnn_vulkan')!;
    const waifuStatus = statuses.find((s) => s.toolId === 'waifu2x_caffe')!;
    const joytagStatus = statuses.find((s) => s.toolId === 'joytag')!;

    expect(realesrganStatus.platformSupported).toBe(true);
    expect(realesrganStatus.supportedPlatforms).toEqual(['win32', 'darwin', 'linux']);
    expect(realesrganStatus.vulkanPrecheck).toMatchObject({
      available: false,
      reasonCode: 'missing_icd',
    });
    expect(realesrganStatus.customExecutablePath).toBeNull();

    expect(waifuStatus.platformSupported).toBe(false);
    expect(waifuStatus.supportedPlatforms).toEqual(['win32']);
    expect(waifuStatus.downloadAvailable).toBe(false);
    expect(waifuStatus.vulkanPrecheck).toBeUndefined();

    expect(joytagStatus.platformSupported).toBe(true);
    expect(joytagStatus.vulkanPrecheck).toBeUndefined();

    for (const item of statuses) {
      const { meta: _meta, ...statusOnly } = item;
      expect(optionalLocalVisualToolStatusSchema.safeParse(statusOnly).success).toBe(true);
    }

    const fetchSpy = vi.fn(async () => new Response('nope', { status: 200 }));
    await expect(
      linuxManager.downloadToolById('waifu2x_caffe', {
        toolsRootDir: toolsRoot,
        explicitUserConfirmed: true,
        fetchImpl: fetchSpy,
      }),
    ).rejects.toMatchObject({
      name: 'VisualPipelineError',
      code: 'VISUAL_TOOL_PLATFORM_UNSUPPORTED',
    });
    await expect(
      linuxManager.downloadToolById('realesrgan_ncnn_vulkan', {
        toolsRootDir: toolsRoot,
        explicitUserConfirmed: true,
        fetchImpl: fetchSpy,
      }),
    ).rejects.toMatchObject({
      name: 'VisualPipelineError',
      code: 'VISUAL_TOOL_CHECKSUM_NOT_CALIBRATED',
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('validates custom executable paths strictly across Linux/macOS/Windows (allowlist, realpath, X_OK, bundles, escaping symlinks, metadata)', () => {
    // 1. Linux valid symlink -> realpath with X_OK passes
    const validLinux = validateOptionalVisualToolExecutablePath(
      'realesrgan_ncnn_vulkan',
      '/usr/bin/realesrgan-ncnn-vulkan',
      'linux',
      {
        lstatSync: (p) =>
          p === '/usr/bin/realesrgan-ncnn-vulkan'
            ? { isSymbolicLink: () => true, isFile: () => false }
            : { isSymbolicLink: () => false, isFile: () => true },
        realpathSync: () => '/usr/lib/realesrgan/realesrgan-ncnn-vulkan',
        accessSync: () => {},
        hostPlatform: 'linux',
      },
    );
    expect(validLinux).toBe('/usr/lib/realesrgan/realesrgan-ncnn-vulkan');

    // 2. Linux missing X_OK rejected
    expect(() =>
      validateOptionalVisualToolExecutablePath(
        'realesrgan_ncnn_vulkan',
        '/usr/local/bin/realesrgan-ncnn-vulkan',
        'linux',
        {
          lstatSync: () => ({ isSymbolicLink: () => false, isFile: () => true }),
          realpathSync: (p) => p,
          accessSync: () => {
            throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
          },
          hostPlatform: 'linux',
        },
      ),
    ).toThrow(/X_OK/);

    // 3. Linux symlink pointing to /bin/sh (wrong basename) or /etc/realesrgan-ncnn-vulkan (forbidden target dir) rejected
    expect(() =>
      validateOptionalVisualToolExecutablePath(
        'realesrgan_ncnn_vulkan',
        '/tmp/realesrgan-ncnn-vulkan',
        'linux',
        {
          lstatSync: (p) =>
            p === '/tmp/realesrgan-ncnn-vulkan'
              ? { isSymbolicLink: () => true, isFile: () => false }
              : { isSymbolicLink: () => false, isFile: () => true },
          realpathSync: () => '/bin/sh',
          accessSync: () => {},
          hostPlatform: 'linux',
        },
      ),
    ).toThrow(/白名单/);

    expect(() =>
      validateOptionalVisualToolExecutablePath(
        'realesrgan_ncnn_vulkan',
        '/tmp/realesrgan-ncnn-vulkan',
        'linux',
        {
          lstatSync: (p) =>
            p === '/tmp/realesrgan-ncnn-vulkan'
              ? { isSymbolicLink: () => true, isFile: () => false }
              : { isSymbolicLink: () => false, isFile: () => true },
          realpathSync: () => '/etc/realesrgan-ncnn-vulkan',
          accessSync: () => {},
          hostPlatform: 'linux',
        },
      ),
    ).toThrow(/受限系统目录/);

    // 4. Internal project metadata (.git / .closure / .orison) rejected
    expect(() =>
      validateOptionalVisualToolExecutablePath(
        'realesrgan_ncnn_vulkan',
        '/home/user/book/.git/hooks/realesrgan-ncnn-vulkan',
        'linux',
        {
          lstatSync: () => ({ isSymbolicLink: () => false, isFile: () => true }),
          realpathSync: (p) => p,
          accessSync: () => {},
          hostPlatform: 'linux',
        },
      ),
    ).toThrow();

    // 5. macOS executable bundle (.app / .workflow) rejected & escaping Homebrew symlink rejected
    expect(() =>
      validateOptionalVisualToolExecutablePath(
        'realesrgan_ncnn_vulkan',
        '/Applications/Evil.app/Contents/MacOS/realesrgan-ncnn-vulkan',
        'darwin',
        {
          lstatSync: () => ({ isSymbolicLink: () => false, isFile: () => true }),
          realpathSync: (p) => p,
          accessSync: () => {},
          hostPlatform: 'darwin',
        },
      ),
    ).toThrow(/Bundle/);

    expect(() =>
      validateOptionalVisualToolExecutablePath(
        'realesrgan_ncnn_vulkan',
        '/opt/homebrew/bin/realesrgan-ncnn-vulkan',
        'darwin',
        {
          lstatSync: (p) =>
            p === '/opt/homebrew/bin/realesrgan-ncnn-vulkan'
              ? { isSymbolicLink: () => true, isFile: () => false }
              : { isSymbolicLink: () => false, isFile: () => true },
          realpathSync: () => '/tmp/escaped/realesrgan-ncnn-vulkan',
          accessSync: () => {},
          hostPlatform: 'darwin',
        },
      ),
    ).toThrow(/越出可信根目录/);

    // 6. macOS trusted Homebrew symlink accepted
    const validBrew = validateOptionalVisualToolExecutablePath(
      'realesrgan_ncnn_vulkan',
      '/opt/homebrew/bin/realesrgan-ncnn-vulkan',
      'darwin',
      {
        lstatSync: (p) =>
          p === '/opt/homebrew/bin/realesrgan-ncnn-vulkan'
            ? { isSymbolicLink: () => true, isFile: () => false }
            : { isSymbolicLink: () => false, isFile: () => true },
        realpathSync: () => '/opt/homebrew/Cellar/realesrgan/0.2.5/bin/realesrgan-ncnn-vulkan',
        accessSync: () => {},
        hostPlatform: 'darwin',
      },
    );
    expect(validBrew).toBe('/opt/homebrew/Cellar/realesrgan/0.2.5/bin/realesrgan-ncnn-vulkan');

    // 7. ONNX tool rejected for pick-path; waifu2x_caffe rejected on linux
    expect(() =>
      validateOptionalVisualToolExecutablePath('joytag', '/usr/bin/joytag', 'linux'),
    ).toThrow(/VISUAL_TOOL_UNSUPPORTED_PICK_PATH/);
    expect(() =>
      validateOptionalVisualToolExecutablePath(
        'waifu2x_caffe',
        '/usr/bin/waifu2x-caffe-cui',
        'linux',
      ),
    ).toThrow(/VISUAL_TOOL_PLATFORM_UNSUPPORTED/);
  });

  it('registers guarded visual-publish:tool-pick-path IPC: rejects subframes & raw text paths, persists verified dialog pick & supports clear', async () => {
    const customDir = path.join(TEST_ROOT, 'custom-bin');
    fs.mkdirSync(customDir, { recursive: true });
    const binName =
      process.platform === 'win32' ? 'realesrgan-ncnn-vulkan.exe' : 'realesrgan-ncnn-vulkan';
    const validBin = path.join(customDir, binName);
    fs.writeFileSync(validBin, Buffer.from('MZ-custom-realesrgan'));
    if (process.platform !== 'win32') fs.chmodSync(validBin, 0o755);

    const dialogSpy = vi.fn(async () => ({ canceled: false, filePaths: [validBin] }));
    const dispose = registerVisualDirectorIpc({
      profileDir: PROFILE_DIR,
      showOpenDialog: dialogSpy,
    });
    try {
      const pickHandler = ipcHandlers.get('visual-publish:tool-pick-path');
      expect(pickHandler).toBeTypeOf('function');

      // 1. Subframe rejected Fail-Closed
      await expect(
        pickHandler!(fakeSubframeEvent, { toolId: 'realesrgan_ncnn_vulkan' }),
      ).rejects.toThrow('native IPC: untrusted-frame');

      // 2. Raw text path parameter strictly rejected by Zod .strict() (no bare set-path!)
      expect(
        pickPublishToolPathInputSchema.safeParse({
          toolId: 'realesrgan_ncnn_vulkan',
          path: validBin,
        }).success,
      ).toBe(false);
      await expect(
        pickHandler!(fakeMainEvent, {
          toolId: 'realesrgan_ncnn_vulkan',
          executablePath: validBin,
        }),
      ).rejects.toThrow();
      expect(dialogSpy).not.toHaveBeenCalled();

      // 3. Valid dialog pick persists verified custom path and reflects in publishToolsStatus
      const picked = (await pickHandler!(fakeMainEvent, {
        toolId: 'realesrgan_ncnn_vulkan',
      })) as PickPublishToolPathResult;
      expect(pickPublishToolPathResultSchema.safeParse(picked).success).toBe(true);
      expect(picked.canceled).toBe(false);
      expect(path.resolve(picked.customExecutablePath!)).toBe(path.resolve(validBin));
      expect(picked.status.installed).toBe(true);
      expect(picked.status.executableReady).toBe(true);
      expect(picked.status.state).toBe('ready');

      const statusHandler = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.publishToolsStatus)!;
      const statusPayload = (await statusHandler(fakeMainEvent)) as {
        tools: OptionalLocalVisualToolStatus[];
      };
      const toolEntry = statusPayload.tools.find((t) => t.toolId === 'realesrgan_ncnn_vulkan')!;
      expect(path.resolve(toolEntry.customExecutablePath!)).toBe(path.resolve(validBin));
      expect(toolEntry.executableReady).toBe(true);

      // 4. Dialog cancel preserves existing custom path
      dialogSpy.mockResolvedValueOnce({ canceled: true, filePaths: [] });
      const canceledRes = (await pickHandler!(fakeMainEvent, {
        toolId: 'realesrgan_ncnn_vulkan',
      })) as PickPublishToolPathResult;
      expect(canceledRes.canceled).toBe(true);
      expect(path.resolve(canceledRes.customExecutablePath!)).toBe(path.resolve(validBin));

      // 5. clear: true clears custom path without opening dialog
      dialogSpy.mockClear();
      const cleared = (await pickHandler!(fakeMainEvent, {
        toolId: 'realesrgan_ncnn_vulkan',
        clear: true,
      })) as PickPublishToolPathResult;
      expect(dialogSpy).not.toHaveBeenCalled();
      expect(cleared.canceled).toBe(false);
      expect(cleared.cleared).toBe(true);
      expect(cleared.customExecutablePath).toBeNull();
      expect(cleared.status.customExecutablePath).toBeNull();
      expect(cleared.status.installed).toBe(false);
    } finally {
      dispose();
    }
  });

  it('upscaler runner prefers verified custom path, re-validates before execution, and blocks on Linux when Vulkan precheck fails', async () => {
    const toolsRoot = path.join(TEST_ROOT, 'tools-runner-custom');
    const customDir = path.join(TEST_ROOT, 'my-upscaler');
    fs.mkdirSync(path.join(customDir, 'models'), { recursive: true });
    const binName =
      process.platform === 'win32' ? 'realesrgan-ncnn-vulkan.exe' : 'realesrgan-ncnn-vulkan';
    const customBin = path.join(customDir, binName);
    fs.writeFileSync(customBin, Buffer.from('MZ-custom-bin'));
    if (process.platform !== 'win32') fs.chmodSync(customBin, 0o755);

    const manager = new OptionalLocalVisualToolManager();
    manager.setVerifiedCustomExecutablePath(toolsRoot, 'realesrgan_ncnn_vulkan', customBin);

    const inputImg = path.join(TEST_ROOT, 'in.png');
    const outputImg = path.join(TEST_ROOT, 'out.png');
    fs.writeFileSync(inputImg, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const execCalls: Array<{ file: string; args: readonly string[]; cwd: string }> = [];
    const runner = createLocalVisualUpscalerRunner(
      () => manager,
      () => toolsRoot,
      {
        vulkanPrecheck: () => ({ available: true }),
        execFileImpl: async (file, args, opts) => {
          execCalls.push({ file, args, cwd: opts.cwd });
          fs.writeFileSync(outputImg, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01]));
        },
      },
    );

    await runner({
      toolId: 'realesrgan_ncnn_vulkan',
      modelId: 'realesrgan-x4plus-anime',
      scale: 2,
      inputPath: inputImg,
      outputPath: outputImg,
    });
    expect(execCalls).toHaveLength(1);
    expect(path.resolve(execCalls[0]!.file)).toBe(path.resolve(customBin));
    expect(path.resolve(execCalls[0]!.cwd)).toBe(path.resolve(customDir));

    // Delete custom binary -> pre-run re-validation catches it before spawn
    fs.unlinkSync(customBin);
    await expect(
      runner({
        toolId: 'realesrgan_ncnn_vulkan',
        modelId: 'realesrgan-x4plus-anime',
        scale: 2,
        inputPath: inputImg,
        outputPath: outputImg,
      }),
    ).rejects.toThrow(/VISUAL_UPSCALER_CUSTOM_PATH_INVALID/);
    expect(execCalls).toHaveLength(1);

    // Linux Vulkan precheck failure blocks BEFORE execFileImpl
    const linuxExecSpy = vi.fn(async () => {});
    const linuxRunner = createLocalVisualUpscalerRunner(
      () => manager,
      () => toolsRoot,
      {
        platform: 'linux',
        vulkanPrecheck: () => ({
          available: false,
          skipped: false,
          icdFiles: [],
          hasLibVulkan: false,
          libVulkanPath: null,
          reasonCode: 'missing_both',
        }),
        execFileImpl: linuxExecSpy,
      },
    );
    await expect(
      linuxRunner({
        toolId: 'realesrgan_ncnn_vulkan',
        modelId: 'realesrgan-x4plus-anime',
        scale: 2,
        inputPath: inputImg,
        outputPath: outputImg,
      }),
    ).rejects.toThrow(/VISUAL_UPSCALER_VULKAN_UNAVAILABLE.*missing_both/);
    await expect(
      linuxRunner({
        toolId: 'waifu2x_caffe',
        modelId: 'anime',
        scale: 2,
        inputPath: inputImg,
        outputPath: outputImg,
      }),
    ).rejects.toThrow(/VISUAL_UPSCALER_PLATFORM_UNSUPPORTED/);
    expect(linuxExecSpy).not.toHaveBeenCalled();
  });
});
