import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { rmBestEffort } from './rmBestEffort';

const TEST_ROOT = vi.hoisted(
  () =>
    (process.env.TEMP ?? process.cwd()) +
    (process.platform === 'win32' ? '\\' : '/') +
    `closure-round10-opt-vis-tools-${process.pid}`,
);
const PROFILE_DIR = vi.hoisted(
  () => `${TEST_ROOT}${process.platform === 'win32' ? '\\' : '/'}profile`,
);
const ipcHandlers = vi.hoisted(
  () => new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
);

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getPath: () => PROFILE_DIR,
  },
  BrowserWindow: {
    getAllWindows: () => [],
    fromWebContents: () => null,
  },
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
  shell: {
    trashItem: vi.fn(),
  },
}));

import {
  OPTIONAL_LOCAL_VISUAL_TOOL_REGISTRY_META,
  VISUAL_STUDIO_IPC_CHANNELS,
  optionalLocalVisualToolStatusSchema,
  type OptionalLocalVisualToolStatus,
} from '@closure/shared-contracts';
import {
  OPTIONAL_LOCAL_VISUAL_TOOL_CATALOG,
  OptionalLocalVisualToolManager,
  VisualPipelineError,
  resolveInstalledUpscalerExecutable,
} from '../main/imageStudio/optionalLocalVisualTools';
import { createLocalVisualUpscalerRunner } from '../main/imageStudio/visualCoverAndPosterRenderer';
import { registerVisualDirectorIpc } from '../main/ipc/visualDirectorIpc';

const mainFrame = { isDestroyed: () => false };
const fakeMainEvent = {
  sender: { id: 99, mainFrame, isDestroyed: () => false },
  senderFrame: mainFrame,
};

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

async function buildZipBuffer(
  files: Record<string, string | Buffer>,
): Promise<Buffer<ArrayBuffer>> {
  const zip = new JSZip();
  for (const [name, content] of Object.entries(files)) {
    zip.file(name, content);
  }
  const bytes = await zip.generateAsync({ type: 'uint8array' });
  const copy = Buffer.allocUnsafe(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

describe('Round 10 Micro P1-1: Optional Local Visual Tools Calibration, Safe ZIP Extraction & Upscaler Runner', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ipcHandlers.clear();
    rmBestEffort(TEST_ROOT);
    fs.mkdirSync(PROFILE_DIR, { recursive: true });
  });

  afterAll(() => {
    rmBestEffort(TEST_ROOT);
  });

  it('exposes honest pending_sha256_calibration status for all 6 uncalibrated tools and fails closed before network', async () => {
    const manager = new OptionalLocalVisualToolManager();
    const toolsRoot = path.join(TEST_ROOT, 'tools-uncalibrated');
    const statuses = manager.listToolStatuses(toolsRoot);

    expect(statuses).toHaveLength(OPTIONAL_LOCAL_VISUAL_TOOL_REGISTRY_META.length);
    for (const item of statuses) {
      expect(OPTIONAL_LOCAL_VISUAL_TOOL_CATALOG[item.toolId].pinnedSha256).toBeNull();
      expect(item.installed).toBe(false);
      expect(item.downloadAvailable).toBe(false);
      expect(item.calibrationStatus).toBe('pending_sha256_calibration');
      expect(item.executableReady).toBe(false);
      expect(item.executableRelPath).toBeNull();
      const { meta: _meta, ...statusOnly } = item;
      expect(optionalLocalVisualToolStatusSchema.safeParse(statusOnly).success).toBe(true);
    }

    const fetchSpy = vi.fn(
      async () => new Response(Buffer.from('should-never-run'), { status: 200 }),
    );
    const progressEvents: unknown[] = [];

    let caught: unknown;
    try {
      await manager.downloadToolById('realesrgan_ncnn_vulkan', {
        toolsRootDir: toolsRoot,
        explicitUserConfirmed: true,
        fetchImpl: fetchSpy,
        onProgress: (ev) => progressEvents.push(ev),
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(VisualPipelineError);
    expect((caught as VisualPipelineError).code).toBe('VISUAL_TOOL_CHECKSUM_NOT_CALIBRATED');
    expect((caught as VisualPipelineError).message).toMatch(/VISUAL_TOOL_CHECKSUM_NOT_CALIBRATED/);
    expect((caught as VisualPipelineError).message).toMatch(/SHA-256/i);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(progressEvents).toHaveLength(0);
    expect(manager.getToolStatus(toolsRoot, 'realesrgan_ncnn_vulkan').state).toBe('not_installed');

    // IPC surface returns honest DTO fields and refuses forged renderer URL/SHA-256 without network
    const globalFetchSpy = vi.spyOn(globalThis, 'fetch');
    const dispose = registerVisualDirectorIpc({ profileDir: PROFILE_DIR });
    try {
      const statusHandler = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.publishToolsStatus)!;
      const statusPayload = (await statusHandler(fakeMainEvent)) as {
        tools: OptionalLocalVisualToolStatus[];
      };
      expect(statusPayload.tools).toHaveLength(6);
      expect(statusPayload.tools.every((t) => t.downloadAvailable === false)).toBe(true);
      expect(
        statusPayload.tools.every((t) => t.calibrationStatus === 'pending_sha256_calibration'),
      ).toBe(true);
      expect(statusPayload.tools.every((t) => t.executableReady === false)).toBe(true);

      const downloadHandler = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.publishToolDownload)!;
      await expect(
        downloadHandler(fakeMainEvent, {
          toolId: 'realesrgan_ncnn_vulkan',
          explicitUserConfirmed: true,
          downloadUrl: 'https://evil.example/fake.zip',
          sha256: 'a'.repeat(64),
        }),
      ).rejects.toThrow(/VISUAL_TOOL_CHECKSUM_NOT_CALIBRATED/);
      expect(globalFetchSpy).not.toHaveBeenCalled();
    } finally {
      dispose();
      globalFetchSpy.mockRestore();
    }
  });

  it('safely extracts verified realesrgan & waifu2x .zip packages, records executableRelPath, and launches via execFile with cwd & models/', async () => {
    const manager = new OptionalLocalVisualToolManager();
    const toolsRoot = path.join(TEST_ROOT, 'tools-zip-ok');
    const isWin = process.platform === 'win32';
    const realesrganBinName = isWin ? 'realesrgan-ncnn-vulkan.exe' : 'realesrgan-ncnn-vulkan';

    const realesrganZip = await buildZipBuffer({
      [`realesrgan-ncnn-vulkan-20220424-windows/${realesrganBinName}`]:
        Buffer.from('MZ-real-upscaler-binary'),
      'realesrgan-ncnn-vulkan-20220424-windows/models/realesrgan-x4plus-anime.param':
        Buffer.from('param-data'),
      'realesrgan-ncnn-vulkan-20220424-windows/models/realesrgan-x4plus-anime.bin':
        Buffer.from('weight-data'),
    });
    const realesrganSha = sha256(realesrganZip);
    const officialRealesrganUrl =
      OPTIONAL_LOCAL_VISUAL_TOOL_CATALOG.realesrgan_ncnn_vulkan.pinnedDownloadUrl;

    const installed = await manager.downloadToolById('realesrgan_ncnn_vulkan', {
      toolsRootDir: toolsRoot,
      explicitUserConfirmed: true,
      trustedManifestOverride: {
        realesrgan_ncnn_vulkan: {
          version: 'v0.2.5.0',
          downloadUrl: officialRealesrganUrl,
          sha256: realesrganSha,
        },
      },
      fetchImpl: async () => new Response(realesrganZip, { status: 200 }),
    });

    expect(installed.installed).toBe(true);
    expect(installed.state).toBe('ready');
    expect(installed.verifiedSha256).toBe(realesrganSha);
    expect(installed.executableReady).toBe(true);
    expect(installed.executableRelPath).toBe(
      `extracted/v0.2.5.0/realesrgan-ncnn-vulkan-20220424-windows/${realesrganBinName}`,
    );
    expect(optionalLocalVisualToolStatusSchema.safeParse(installed).success).toBe(true);

    // Ensure no raw .zip or .bin wrapper was persisted at tool root
    const toolDir = path.join(toolsRoot, 'realesrgan_ncnn_vulkan');
    const rootEntries = fs.readdirSync(toolDir);
    expect(
      rootEntries.some(
        (f) => f.endsWith('.zip') || f.endsWith('.zip.download') || f.endsWith('.bin'),
      ),
    ).toBe(false);

    const manifest = JSON.parse(
      fs.readFileSync(path.join(toolDir, 'tool-manifest.json'), 'utf8'),
    ) as {
      executableRelPath: string;
      extractedDir: string;
      fileName: string;
    };
    expect(manifest.extractedDir).toBe('extracted/v0.2.5.0');
    expect(manifest.executableRelPath).toBe(installed.executableRelPath);
    expect(manifest.fileName).toBe(installed.executableRelPath);

    // Runner executes the extracted binary with cwd = binary dirname and models dir argument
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
          fs.writeFileSync(outputImg, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02]));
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
    const expectedExecAbs = path.join(toolDir, ...installed.executableRelPath!.split('/'));
    expect(path.resolve(execCalls[0]!.file)).toBe(path.resolve(expectedExecAbs));
    expect(path.resolve(execCalls[0]!.cwd)).toBe(path.resolve(path.dirname(expectedExecAbs)));
    expect(execCalls[0]!.args).toContain('-m');
    expect(execCalls[0]!.args).toContain(path.join(path.dirname(expectedExecAbs), 'models'));
    expect(execCalls[0]!.args).toContain('-n');
    expect(execCalls[0]!.args).toContain('realesrgan-x4plus-anime');

    // waifu2x_caffe prefers CLI binary waifu2x-caffe-cui(.exe) over GUI binary
    const waifuCui = isWin ? 'waifu2x-caffe-cui.exe' : 'waifu2x-caffe-cui';
    const waifuGui = isWin ? 'waifu2x-caffe.exe' : 'waifu2x-caffe';
    const waifuZip = await buildZipBuffer({
      [`waifu2x-caffe/${waifuGui}`]: Buffer.from('MZ-gui'),
      [`waifu2x-caffe/${waifuCui}`]: Buffer.from('MZ-cui'),
    });
    const waifuStatus = await manager.downloadToolById('waifu2x_caffe', {
      toolsRootDir: toolsRoot,
      explicitUserConfirmed: true,
      trustedManifestOverride: {
        waifu2x_caffe: {
          version: '1.2.0.4',
          downloadUrl: OPTIONAL_LOCAL_VISUAL_TOOL_CATALOG.waifu2x_caffe.pinnedDownloadUrl,
          sha256: sha256(waifuZip),
        },
      },
      fetchImpl: async () => new Response(waifuZip, { status: 200 }),
    });
    expect(waifuStatus.installed).toBe(true);
    expect(waifuStatus.executableReady).toBe(true);
    expect(waifuStatus.executableRelPath).toBe(`extracted/1.2.0.4/waifu2x-caffe/${waifuCui}`);
  });

  it('blocks Zip-Slip archives, missing executables, and cleans up partial staging directories', async () => {
    const manager = new OptionalLocalVisualToolManager();
    const toolsRoot = path.join(TEST_ROOT, 'tools-zip-bad');
    const officialUrl = OPTIONAL_LOCAL_VISUAL_TOOL_CATALOG.realesrgan_ncnn_vulkan.pinnedDownloadUrl;

    // 1. Zip-Slip traversal entry MUST be blocked before writing outside toolDir
    const slipZip = await buildZipBuffer({
      '../../escaped-pwn.exe': Buffer.from('evil-payload'),
      'realesrgan-ncnn-vulkan.exe': Buffer.from('MZ-decoy'),
    });
    await expect(
      manager.downloadToolById('realesrgan_ncnn_vulkan', {
        toolsRootDir: toolsRoot,
        explicitUserConfirmed: true,
        trustedManifestOverride: {
          realesrgan_ncnn_vulkan: {
            version: 'v0.2.5.0',
            downloadUrl: officialUrl,
            sha256: sha256(slipZip),
          },
        },
        fetchImpl: async () => new Response(slipZip, { status: 200 }),
      }),
    ).rejects.toMatchObject({ name: 'VisualPipelineError', code: 'VISUAL_TOOL_EXTRACT_FAILED' });

    expect(fs.existsSync(path.join(TEST_ROOT, 'escaped-pwn.exe'))).toBe(false);
    expect(manager.getToolStatus(toolsRoot, 'realesrgan_ncnn_vulkan').installed).toBe(false);
    const toolDir = path.join(toolsRoot, 'realesrgan_ncnn_vulkan');
    if (fs.existsSync(toolDir)) {
      expect(
        fs.readdirSync(toolDir).filter((n) => n.includes('staging') || n.endsWith('.download')),
      ).toHaveLength(0);
    }

    // 2. Valid ZIP without required platform executable fails closed & cleans up staging
    const noExecZip = await buildZipBuffer({
      'README.txt': Buffer.from('no executable here'),
    });
    await expect(
      manager.downloadToolById('realesrgan_ncnn_vulkan', {
        toolsRootDir: toolsRoot,
        explicitUserConfirmed: true,
        trustedManifestOverride: {
          realesrgan_ncnn_vulkan: {
            version: 'v0.2.5.0',
            downloadUrl: officialUrl,
            sha256: sha256(noExecZip),
          },
        },
        fetchImpl: async () => new Response(noExecZip, { status: 200 }),
      }),
    ).rejects.toMatchObject({ name: 'VisualPipelineError', code: 'VISUAL_TOOL_EXTRACT_FAILED' });
    expect(manager.getToolStatus(toolsRoot, 'realesrgan_ncnn_vulkan').installed).toBe(false);
    if (fs.existsSync(toolDir)) {
      expect(
        fs.readdirSync(toolDir).filter((n) => n.includes('staging') || n.endsWith('.download')),
      ).toHaveLength(0);
    }
  });

  it('flags legacy .bin/.zip archives as executableReady=false and refuses to pass raw archives or escaping paths to execFile', async () => {
    const manager = new OptionalLocalVisualToolManager();
    const toolsRoot = path.join(TEST_ROOT, 'tools-legacy-bin');
    const toolDir = path.join(toolsRoot, 'realesrgan_ncnn_vulkan');
    fs.mkdirSync(toolDir, { recursive: true });

    // Legacy install: raw .zip bytes saved as .bin
    const rawZipBytes = await buildZipBuffer({ 'realesrgan-ncnn-vulkan.exe': Buffer.from('MZ') });
    const legacyFile = 'realesrgan_ncnn_vulkan-v0.2.5.0.bin';
    fs.writeFileSync(path.join(toolDir, legacyFile), rawZipBytes);
    fs.writeFileSync(
      path.join(toolDir, 'tool-manifest.json'),
      JSON.stringify({
        toolId: 'realesrgan_ncnn_vulkan',
        version: 'v0.2.5.0',
        verifiedSha256: sha256(rawZipBytes),
        fileName: legacyFile,
        installedAt: new Date().toISOString(),
      }),
    );

    const status = manager.getToolStatus(toolsRoot, 'realesrgan_ncnn_vulkan');
    expect(status.installed).toBe(true);
    expect(status.executableReady).toBe(false);
    expect(status.executableRelPath).toBeNull();

    const execSpy = vi.fn(async () => {});
    const runner = createLocalVisualUpscalerRunner(
      () => manager,
      () => toolsRoot,
      { vulkanPrecheck: () => ({ available: true }), execFileImpl: execSpy },
    );

    await expect(
      runner({
        toolId: 'realesrgan_ncnn_vulkan',
        modelId: 'realesrgan-x4plus-anime',
        scale: 2,
        inputPath: path.join(TEST_ROOT, 'in.png'),
        outputPath: path.join(TEST_ROOT, 'out.png'),
      }),
    ).rejects.toThrow(/VISUAL_UPSCALER_REINSTALL_REQUIRED/);
    expect(execSpy).not.toHaveBeenCalled();

    // Tampered manifest with path escape (`../outside.exe`) is rejected before execFile
    const outsideExec = path.join(toolsRoot, 'outside.exe');
    fs.writeFileSync(outsideExec, Buffer.from('MZ-outside'));
    fs.writeFileSync(
      path.join(toolDir, 'tool-manifest.json'),
      JSON.stringify({
        toolId: 'realesrgan_ncnn_vulkan',
        version: 'v0.2.5.0',
        verifiedSha256: sha256(rawZipBytes),
        fileName: '../outside.exe',
        executableRelPath: '../outside.exe',
        installedAt: new Date().toISOString(),
      }),
    );

    const escapedCheck = resolveInstalledUpscalerExecutable(toolDir, 'realesrgan_ncnn_vulkan');
    expect(escapedCheck.ok).toBe(false);
    if (!escapedCheck.ok) expect(escapedCheck.reason).toBe('unsafe_path');
    expect(manager.getToolStatus(toolsRoot, 'realesrgan_ncnn_vulkan').executableReady).toBe(false);
    await expect(
      runner({
        toolId: 'realesrgan_ncnn_vulkan',
        modelId: 'realesrgan-x4plus-anime',
        scale: 2,
        inputPath: path.join(TEST_ROOT, 'in.png'),
        outputPath: path.join(TEST_ROOT, 'out.png'),
      }),
    ).rejects.toThrow(/VISUAL_UPSCALER_NOT_INSTALLED|VISUAL_UPSCALER_EXECUTABLE_MISSING/);
    expect(execSpy).not.toHaveBeenCalled();
  });
});
