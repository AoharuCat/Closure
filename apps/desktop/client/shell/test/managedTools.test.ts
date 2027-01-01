import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResearchManagedToolsSnapshot } from '@closure/shared-contracts';
import type { ToolHandler, ToolHandlerContext } from '../main/ipc/toolHandlers/types';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { findExecutable } from '@closure/media-research/research/browser/chromium';
import {
  _resetManagedToolsStateForTest,
  _setManagedToolsDepsForTest,
  _setManagedToolsRootForTest,
  buildToolPickerDialogOptions,
  defaultFallbackDirsForPlatform,
  getManagedToolsConfigPath,
  getManagedToolsStatus,
  getResearchAsrMode,
  parseRegQueryDefaultValue,
  resolveManagedFfmpegExecutables,
  resolveManagedWhisperRuntime,
  resolveManagedYtDlpExecutable,
  resolveResearchBrowserExecutable,
  resolveSelectedExecutablePath,
  runManagedToolAction,
  subscribeManagedToolsProgress,
} from '@closure/media-research/research/managedTools';
import {
  _setAsrTranscribeDepsForTest,
  parseSubtitleTextToCues,
  runAsrTranscribe,
} from '@closure/media-research/research/media/asrTranscribe';
import { registerMediaToolHandlers } from '../main/research/media/mediaToolHandlers';
import {
  _setPublicVideoIngestDepsForTest,
  fetchPublicVideoEvidence,
} from '../main/research/media/publicVideoIngest';
import { getLinuxStaticUserBinDirs } from '@closure/shell-core/platform/adapter/linux/shellEnv';
import { assertValidManagedToolExecutablePath } from '@closure/media-research/research/managedToolsPathValidation';
import { rmBestEffort } from './rmBestEffort';
const fsMock = vi.hoisted(() => ({ hideSystemApps: false }));
vi.mock('node:fs', async (orig) => {
  const actual = await orig<typeof import('node:fs')>();
  const hide = (p: unknown) =>
    fsMock.hideSystemApps && (p === '/Applications' || String(p).startsWith('/Applications/'));
  return {
    ...actual,
    existsSync: (p: Parameters<typeof actual.existsSync>[0]) =>
      hide(p) ? false : actual.existsSync(p),
  };
});
function makeStreamResponse(
  chunks: Uint8Array[],
  opts: { status?: number; headers?: Record<string, string>; delayMs?: number } = {},
): Response {
  const { status = 200, headers = {}, delayMs = 0 } = opts;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const chunk of chunks) {
        if (delayMs > 0) {
          await new Promise((r) => setTimeout(r, delayMs));
        }
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });
  return new Response(stream, { status, headers });
}
function sha256Hex(data: Buffer | Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}
describe('managedTools — 3-tier auto-discovery, streaming download, cancel & YAML persistence', () => {
  let rootDir: string;
  beforeEach(() => {
    rootDir = mkdtempSync(path.join(os.tmpdir(), 'closure-managed-tools-'));
    _setManagedToolsRootForTest(rootDir);
    _resetManagedToolsStateForTest();
  });
  afterEach(() => {
    _resetManagedToolsStateForTest();
    _setManagedToolsDepsForTest(null);
    _setManagedToolsRootForTest(null);
    _setAsrTranscribeDepsForTest(null);
    _setPublicVideoIngestDepsForTest(null);
    rmBestEffort(rootDir);
  });
  it('Tier 1: discovers FFmpeg/yt-dlp/Whisper from WinGet & Scoop and Browser from Windows Registry App Paths (D:/ drive)', async () => {
    const localAppData = path.join(rootDir, 'LocalAppData');
    const wingetFfmpegBin = path.join(
      localAppData,
      'Microsoft',
      'WinGet',
      'Packages',
      'Gyan.FFmpeg_Microsoft.Winget.Source_8wekyb3d8bbwe',
      'ffmpeg-7.1-essentials_build',
      'bin',
    );
    const wingetYtDlpDir = path.join(
      localAppData,
      'Microsoft',
      'WinGet',
      'Packages',
      'yt-dlp.yt-dlp_Microsoft.Winget.Source_8wekyb3d8bbwe',
    );
    const scoopWhisperDir = path.join(rootDir, 'home', 'scoop', 'apps', 'whisper-cpp', 'current');
    const customDriveBrowserDir = path.join(rootDir, 'D_Drive_Apps', 'Edge', 'Application');
    mkdirSync(wingetFfmpegBin, { recursive: true });
    mkdirSync(wingetYtDlpDir, { recursive: true });
    mkdirSync(scoopWhisperDir, { recursive: true });
    mkdirSync(customDriveBrowserDir, { recursive: true });
    const ffmpegExe = path.join(wingetFfmpegBin, 'ffmpeg.exe');
    const ffprobeExe = path.join(wingetFfmpegBin, 'ffprobe.exe');
    const ytDlpExe = path.join(wingetYtDlpDir, 'yt-dlp.exe');
    const whisperExe = path.join(scoopWhisperDir, 'whisper-cli.exe');
    const whisperModelDir = path.join(rootDir, 'managed-tools', 'whisper', 'models');
    mkdirSync(whisperModelDir, { recursive: true });
    const whisperModel = path.join(whisperModelDir, 'ggml-base.bin');
    const edgeExe = path.join(customDriveBrowserDir, 'msedge.exe');
    for (const file of [ffmpegExe, ffprobeExe, ytDlpExe, whisperExe, whisperModel, edgeExe]) {
      writeFileSync(file, 'MZ-fixture-binary');
    }
    _setManagedToolsDepsForTest({
      platform: 'win32',
      arch: 'x64',
      homedir: path.join(rootDir, 'home'),
      env: { LOCALAPPDATA: localAppData, PATH: '' },
      regQueryFn: (regKey) => {
        if (regKey.endsWith('\\msedge.exe')) {
          return `\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\msedge.exe\r\n    (默认)    REG_SZ    "${edgeExe}"\r\n`;
        }
        return null;
      },
    });
    expect(parseRegQueryDefaultValue(`    (Default)    REG_SZ    "${edgeExe}"`)).toBe(edgeExe);
    const snapshot = await getManagedToolsStatus();
    expect(snapshot.tools.ffmpeg).toMatchObject({
      state: 'ready',
      source: 'system',
      executablePath: ffmpegExe,
      auxExecutablePath: ffprobeExe,
    });
    expect(snapshot.tools.ytDlp).toMatchObject({
      state: 'ready',
      source: 'system',
      executablePath: ytDlpExe,
    });
    expect(snapshot.tools.whisper).toMatchObject({
      state: 'ready',
      source: 'system',
      executablePath: whisperExe,
      auxExecutablePath: whisperModel,
    });
    expect(snapshot.whisperModelReady).toBe(true);
    expect(snapshot.tools.browser).toMatchObject({
      state: 'ready',
      source: 'system',
      executablePath: edgeExe,
    });

    expect(resolveManagedFfmpegExecutables()).toEqual({ ffmpeg: ffmpegExe, ffprobe: ffprobeExe });
    expect(resolveManagedYtDlpExecutable()).toBe(ytDlpExe);
    expect(resolveManagedWhisperRuntime()).toMatchObject({
      executable: whisperExe,
      modelPath: whisperModel,
    });
    expect(resolveResearchBrowserExecutable('edge')).toBe(edgeExe);
    await expect(findExecutable('edge')).resolves.toBe(edgeExe);
  });

  it('Tier 2: streams downloads with 302 redirects, byte progress, GitHub & HuggingFace mirror fallback, and archive verification', async () => {
    const ffmpegZip = new JSZip();
    ffmpegZip.file('ffmpeg-win64/bin/ffmpeg.exe', Buffer.from('MZ-ffmpeg'));
    ffmpegZip.file('ffmpeg-win64/bin/ffprobe.exe', Buffer.from('MZ-ffprobe'));
    const ffmpegZipBytes = await ffmpegZip.generateAsync({ type: 'uint8array' });

    const whisperZip = new JSZip();
    whisperZip.file('Release/whisper-cli.exe', Buffer.from('MZ-whisper'));
    whisperZip.file('Release/ggml.dll', Buffer.from('MZ-ggml-dll'));
    const whisperZipBytes = await whisperZip.generateAsync({ type: 'uint8array' });

    const ytDlpBytes = Buffer.concat([Buffer.from('MZ-yt-dlp-'), Buffer.from('standalone')]);
    const whisperModelBytes = Buffer.from('GGML-BASE-MODEL-FIXTURE');

    const requestedUrls: string[] = [];
    const progressEvents: ResearchManagedToolsSnapshot[] = [];
    const unsubscribe = subscribeManagedToolsProgress((snap) => progressEvents.push(snap));

    _setManagedToolsDepsForTest({
      platform: 'win32',
      arch: 'x64',
      homedir: path.join(rootDir, 'empty-home'),
      env: { PATH: '' },
      regQueryFn: () => null,
      githubMirrorPrefixes: ['', 'https://mirror.example/'],
      artifactSha256Manifest: {
        'yt-dlp.exe': sha256Hex(ytDlpBytes),
        'ffmpeg-master-latest-win64-lgpl.zip': sha256Hex(ffmpegZipBytes),
        'whisper-bin-x64.zip': sha256Hex(whisperZipBytes),
        'ggml-base.bin': sha256Hex(whisperModelBytes),
      },
      // Force JSZip extraction path in test so it validates archive extraction deterministically
      extractZipFn: async (zipPath, destDir) => {
        const archive = await JSZip.loadAsync(readFileSync(zipPath));
        for (const [entryName, entry] of Object.entries(archive.files)) {
          if (entry.dir) continue;
          const target = path.join(destDir, entryName);
          mkdirSync(path.dirname(target), { recursive: true });
          writeFileSync(target, await entry.async('nodebuffer'));
        }
      },
      verifyExecFn: async (exe, args) => {
        expect(existsSync(exe)).toBe(true);
        return `${path.basename(exe)} ${args.join(' ')} verified-ok`;
      },
      fetchFn: async (url) => {
        requestedUrls.push(url);
        // Simulate direct GitHub failing so mirror prefix takes over
        if (url.startsWith('https://github.com/')) {
          return new Response('gateway timeout', { status: 502 });
        }
        // Simulate 302 redirect on mirror yt-dlp download
        if (
          url ===
          'https://mirror.example/https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe'
        ) {
          return new Response(null, {
            status: 302,
            headers: { location: 'https://cdn.mirror.example/yt-dlp.exe' },
          });
        }
        if (url === 'https://cdn.mirror.example/yt-dlp.exe') {
          const part1 = Buffer.from('MZ-yt-dlp-');
          const part2 = Buffer.from('standalone');
          return makeStreamResponse([part1, part2], {
            headers: { 'content-length': String(part1.length + part2.length) },
          });
        }
        if (url.includes('ffmpeg') && url.endsWith('.zip')) {
          const mid = Math.floor(ffmpegZipBytes.length / 2);
          return makeStreamResponse([ffmpegZipBytes.slice(0, mid), ffmpegZipBytes.slice(mid)], {
            headers: { 'content-length': String(ffmpegZipBytes.length) },
          });
        }
        if (url.includes('whisper-bin-x64.zip')) {
          return makeStreamResponse([whisperZipBytes], {
            headers: { 'content-length': String(whisperZipBytes.length) },
          });
        }
        // Simulate direct HuggingFace failing so hf-mirror.com takes over
        if (url.startsWith('https://huggingface.co/')) {
          throw new Error('connect ETIMEDOUT huggingface.co');
        }
        if (url.startsWith('https://hf-mirror.com/')) {
          const modelBytes = Buffer.from('GGML-BASE-MODEL-FIXTURE');
          return makeStreamResponse([modelBytes], {
            headers: { 'content-length': String(modelBytes.length) },
          });
        }
        return new Response('not found', { status: 404 });
      },
    });

    try {
      const afterYtDlp = await runManagedToolAction({ action: 'download', toolId: 'ytDlp' });
      expect(afterYtDlp.tools.ytDlp.state).toBe('ready');
      expect(afterYtDlp.tools.ytDlp.source).toBe('managed');

      const afterFfmpeg = await runManagedToolAction({ action: 'download', toolId: 'ffmpeg' });
      expect(afterFfmpeg.tools.ffmpeg.state).toBe('ready');
      expect(afterFfmpeg.tools.ffmpeg.source).toBe('managed');
      expect(afterFfmpeg.tools.ffmpeg.auxExecutablePath).toMatch(/ffprobe\.exe$/);

      const afterWhisper = await runManagedToolAction({ action: 'download', toolId: 'whisper' });
      expect(afterWhisper.tools.whisper.state).toBe('ready');
      expect(afterWhisper.whisperModelReady).toBe(true);
      expect(existsSync(path.join(rootDir, 'managed-tools', 'whisper', 'ggml.dll'))).toBe(true);

      // Verify mirror fallback and streaming progress were exercised
      expect(requestedUrls.some((u) => u.startsWith('https://mirror.example/'))).toBe(true);
      expect(requestedUrls.some((u) => u.startsWith('https://hf-mirror.com/'))).toBe(true);
      expect(
        progressEvents.some(
          (snap) =>
            snap.tools.ffmpeg.state === 'downloading' || snap.tools.ytDlp.state === 'downloading',
        ),
      ).toBe(true);
    } finally {
      unsubscribe();
    }
  });

  it('supports mid-stream cancel-download cleanly without leaving error state or temp files', async () => {
    let streamStartedResolve!: () => void;
    const streamStarted = new Promise<void>((resolve) => {
      streamStartedResolve = resolve;
    });

    _setManagedToolsDepsForTest({
      platform: 'win32',
      arch: 'x64',
      homedir: path.join(rootDir, 'empty-home'),
      env: { PATH: '' },
      regQueryFn: () => null,
      githubMirrorPrefixes: [''],
      artifactSha256Manifest: {
        'yt-dlp.exe': sha256Hex('chunk-1'),
      },
      fetchFn: async (_url, init) => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(Buffer.from('chunk-1'));
            streamStartedResolve();
            init?.signal?.addEventListener('abort', () => {
              controller.error(new Error('aborted'));
            });
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-length': '1048576' } });
      },
    });

    const downloadPromise = runManagedToolAction({ action: 'download', toolId: 'ytDlp' });
    await streamStarted;

    const afterCancel = await runManagedToolAction({ action: 'cancel-download', toolId: 'ytDlp' });
    await downloadPromise;

    expect(afterCancel.tools.ytDlp.state).toBe('missing');
    expect(afterCancel.tools.ytDlp.errorMessage).toBeUndefined();
    const tmpDir = path.join(rootDir, 'managed-tools', '.tmp');
    if (existsSync(tmpDir)) {
      expect(readdirSync(tmpDir)).toHaveLength(0);
    }
  });

  it('Tier 3: persists pick-path, set-path (with sibling ffprobe derivation), clear-path and set-asr-mode in managed-tools.yaml', async () => {
    const customBinDir = path.join(rootDir, 'custom-ffmpeg');
    mkdirSync(customBinDir, { recursive: true });
    const customFfmpeg = path.join(customBinDir, 'ffmpeg.exe');
    const customFfprobe = path.join(customBinDir, 'ffprobe.exe');
    const pickedYtDlp = path.join(customBinDir, 'yt-dlp.exe');
    writeFileSync(customFfmpeg, 'MZ-custom-ffmpeg');
    writeFileSync(customFfprobe, 'MZ-custom-ffprobe');
    writeFileSync(pickedYtDlp, 'MZ-picked-ytdlp');

    _setManagedToolsDepsForTest({
      platform: 'win32',
      arch: 'x64',
      homedir: path.join(rootDir, 'empty-home'),
      env: { PATH: '' },
      regQueryFn: () => null,
      pickFileFn: async () => pickedYtDlp,
    });

    const snap1 = await runManagedToolAction({
      action: 'set-path',
      toolId: 'ffmpeg',
      executablePath: customFfmpeg,
    });
    expect(snap1.tools.ffmpeg).toMatchObject({
      state: 'ready',
      source: 'custom',
      executablePath: customFfmpeg,
      auxExecutablePath: customFfprobe,
    });

    const snap2 = await runManagedToolAction({ action: 'pick-path', toolId: 'ytDlp' });
    expect(snap2.tools.ytDlp).toMatchObject({
      state: 'ready',
      source: 'custom',
      executablePath: pickedYtDlp,
    });

    const snap3 = await runManagedToolAction({ action: 'set-asr-mode', asrMode: 'local' });
    expect(snap3.asrMode).toBe('local');
    expect(existsSync(getManagedToolsConfigPath())).toBe(true);

    const snap4 = await runManagedToolAction({ action: 'clear-path', toolId: 'ffmpeg' });
    expect(snap4.tools.ffmpeg.state).toBe('missing');
  });

  it('supports darwin/linux fallback dirs, arm64 download routing, POSIX whisper model-only download, and macOS .app bundle / Linux Flatpak browser discovery', async () => {
    expect(defaultFallbackDirsForPlatform('darwin', '/Users/alice')).toEqual([
      '/opt/homebrew/bin',
      '/usr/local/bin',
      path.join('/Users/alice', '.local', 'bin'),
    ]);
    const linuxFallbacks = defaultFallbackDirsForPlatform('linux', '/home/alice');
    expect(linuxFallbacks).toEqual(
      expect.arrayContaining([
        path.join('/home/alice', '.local', 'bin'),
        ...getLinuxStaticUserBinDirs('/home/alice'),
        '/usr/local/bin',
        '/usr/bin',
        '/snap/bin',
      ]),
    );
    expect(linuxFallbacks.indexOf('/usr/bin')).toBeLessThan(linuxFallbacks.indexOf('/snap/bin'));

    // Picker dialog options omit .exe title & extension filter on darwin/linux
    const winPicker = buildToolPickerDialogOptions('ffmpeg', 'win32');
    expect(winPicker.title).toContain('.exe');
    expect(winPicker.filters).toBeDefined();

    const macPicker = buildToolPickerDialogOptions('ffmpeg', 'darwin');
    expect(macPicker.title).not.toContain('.exe');
    expect(macPicker.filters).toBeUndefined();

    // 1. win32 + arm64 download URL routing (yt-dlp_arm64.exe + BtbN winarm64-lgpl.zip)
    const arm64Urls: string[] = [];
    const arm64FfmpegZip = new JSZip();
    arm64FfmpegZip.file('ffmpeg-winarm64/bin/ffmpeg.exe', Buffer.from('MZ-arm64-ffmpeg'));
    arm64FfmpegZip.file('ffmpeg-winarm64/bin/ffprobe.exe', Buffer.from('MZ-arm64-ffprobe'));
    const arm64ZipBytes = await arm64FfmpegZip.generateAsync({ type: 'uint8array' });

    _setManagedToolsDepsForTest({
      platform: 'win32',
      arch: 'arm64',
      homedir: path.join(rootDir, 'win-arm64-home'),
      env: { PATH: '' },
      regQueryFn: () => null,
      githubMirrorPrefixes: [''],
      artifactSha256Manifest: {
        'yt-dlp_arm64.exe': sha256Hex('MZ-ytdlp-arm64'),
        'ffmpeg-master-latest-winarm64-lgpl.zip': sha256Hex(arm64ZipBytes),
      },
      extractZipFn: async (zipPath, destDir) => {
        const archive = await JSZip.loadAsync(readFileSync(zipPath));
        for (const [entryName, entry] of Object.entries(archive.files)) {
          if (entry.dir) continue;
          const target = path.join(destDir, entryName);
          mkdirSync(path.dirname(target), { recursive: true });
          writeFileSync(target, await entry.async('nodebuffer'));
        }
      },
      verifyExecFn: async () => 'arm64-ok',
      fetchFn: async (url) => {
        arm64Urls.push(url);
        if (url.endsWith('/yt-dlp_arm64.exe')) {
          return makeStreamResponse([Buffer.from('MZ-ytdlp-arm64')]);
        }
        if (url.includes('winarm64-lgpl.zip')) {
          return makeStreamResponse([arm64ZipBytes]);
        }
        return new Response('unexpected url', { status: 404 });
      },
    });

    const arm64YtSnap = await runManagedToolAction({ action: 'download', toolId: 'ytDlp' });
    expect(arm64YtSnap.tools.ytDlp.state).toBe('ready');
    expect(arm64Urls).toContain(
      'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_arm64.exe',
    );

    const arm64FfSnap = await runManagedToolAction({ action: 'download', toolId: 'ffmpeg' });
    expect(arm64FfSnap.tools.ffmpeg.state).toBe('ready');
    expect(arm64Urls).toContain(
      'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-winarm64-lgpl.zip',
    );

    // 2. darwin: missing whisper-cli -> canDownload=false & brew hint; ffmpeg download blocked cleanly;
    //    when homebrew whisper-cli exists in fallback dir -> canDownload=true & downloads ONLY ggml-base.bin!
    const macHome = path.join(rootDir, 'mac-home');
    const homebrewBin = path.join(rootDir, 'opt-homebrew-bin');
    mkdirSync(homebrewBin, { recursive: true });

    // Also create a ~/Applications/Google Chrome.app bundle with Info.plist CFBundleExecutable
    const chromeAppDir = path.join(macHome, 'Applications', 'Google Chrome.app');
    const chromeMacosDir = path.join(chromeAppDir, 'Contents', 'MacOS');
    mkdirSync(chromeMacosDir, { recursive: true });
    writeFileSync(
      path.join(chromeAppDir, 'Contents', 'Info.plist'),
      '<?xml version="1.0" encoding="UTF-8"?><plist><dict><key>CFBundleExecutable</key><string>Google Chrome</string></dict></plist>',
      'utf8',
    );
    const chromeMacBin = path.join(chromeMacosDir, 'Google Chrome');
    writeFileSync(chromeMacBin, 'MACHO-CHROME');
    if (process.platform !== 'win32') chmodSync(chromeMacBin, 0o755);

    const macFetchedUrls: string[] = [];
    _setManagedToolsDepsForTest({
      platform: 'darwin',
      arch: 'arm64',
      homedir: macHome,
      env: { PATH: '' },
      systemFallbackDirs: [homebrewBin],
      githubMirrorPrefixes: [''],
      artifactSha256Manifest: {
        'yt-dlp_macos': sha256Hex('MACHO-YTDLP'),
        'ggml-base.bin': sha256Hex('GGML-MODEL-ONLY'),
      },
      verifyExecFn: async () => 'mac-ok',
      fetchFn: async (url) => {
        macFetchedUrls.push(url);
        if (url.endsWith('/yt-dlp_macos')) {
          return makeStreamResponse([Buffer.from('MACHO-YTDLP')]);
        }
        if (url.endsWith('/ggml-base.bin')) {
          return makeStreamResponse([Buffer.from('GGML-MODEL-ONLY')]);
        }
        return new Response('unexpected', { status: 404 });
      },
    });

    // Resolve .app directory selection into Contents/MacOS/<CFBundleExecutable>
    expect(resolveSelectedExecutablePath(chromeAppDir, 'darwin')).toBe(chromeMacBin);
    fsMock.hideSystemApps = true;
    const macInitial = await getManagedToolsStatus().finally(() => {
      fsMock.hideSystemApps = false;
    });
    expect(macInitial.tools.whisper.canDownload).toBe(false);
    expect(macInitial.tools.whisper.installCommand).toBe('brew install whisper-cpp');
    expect(macInitial.tools.browser).toMatchObject({
      state: 'ready',
      source: 'system',
      executablePath: chromeMacBin,
      label: 'Google Chrome',
    });

    // Non-win32 ffmpeg download refuses cleanly with brew guidance
    const macFfmpegAttempt = await runManagedToolAction({ action: 'download', toolId: 'ffmpeg' });
    expect(macFfmpegAttempt.tools.ffmpeg.state).toBe('error');
    expect(macFfmpegAttempt.tools.ffmpeg.errorMessage).toContain('brew install ffmpeg');
    // Now install whisper-cli + ffmpeg in homebrew fallback dir (simulating GUI app with empty PATH)
    const brewFfmpeg = path.join(homebrewBin, 'ffmpeg');
    const brewFfprobe = path.join(homebrewBin, 'ffprobe');
    const brewWhisper = path.join(homebrewBin, 'whisper-cli');
    writeFileSync(brewFfmpeg, 'MACHO-FFMPEG');
    writeFileSync(brewFfprobe, 'MACHO-FFPROBE');
    writeFileSync(brewWhisper, 'MACHO-WHISPER');
    if (process.platform !== 'win32') {
      chmodSync(brewFfmpeg, 0o755);
      chmodSync(brewFfprobe, 0o755);
      chmodSync(brewWhisper, 0o755);
    }

    const macWithBrew = await runManagedToolAction({ action: 'probe' });
    expect(macWithBrew.tools.ffmpeg).toMatchObject({
      state: 'ready',
      source: 'system',
      executablePath: brewFfmpeg,
      auxExecutablePath: brewFfprobe,
    });
    expect(macWithBrew.tools.whisper.state).toBe('missing');
    expect(macWithBrew.tools.whisper.canDownload).toBe(true);
    expect(macWithBrew.tools.whisper.label).toContain('尚缺离线语音模型');
    const macAfterWhisperModel = await runManagedToolAction({
      action: 'download',
      toolId: 'whisper',
    });
    expect(macAfterWhisperModel.tools.whisper).toMatchObject({
      state: 'ready',
      source: 'system',
      executablePath: brewWhisper,
    });
    expect(macAfterWhisperModel.whisperModelReady).toBe(true);
    expect(macFetchedUrls.some((u) => u.includes('.zip'))).toBe(false);
    expect(macFetchedUrls.some((u) => u.endsWith('/ggml-base.bin'))).toBe(true);

    // 3. linux + arm64: yt-dlp_linux_aarch64, distinct Linux hints, and Flatpak browser discovery
    const linuxHome = path.join(rootDir, 'linux-home');
    const flatpakBinDir = path.join(linuxHome, '.local', 'share', 'flatpak', 'exports', 'bin');
    mkdirSync(flatpakBinDir, { recursive: true });
    const flatpakChromium = path.join(flatpakBinDir, 'org.chromium.Chromium');
    writeFileSync(flatpakChromium, '#!/bin/sh\n');
    if (process.platform !== 'win32') chmodSync(flatpakChromium, 0o755);

    const linuxUrls: string[] = [];
    _setManagedToolsDepsForTest({
      platform: 'linux',
      arch: 'arm64',
      homedir: linuxHome,
      env: { PATH: '' },
      systemFallbackDirs: [],
      githubMirrorPrefixes: [''],
      artifactSha256Manifest: {
        'yt-dlp_linux_aarch64': sha256Hex('ELF-YTDLP-AARCH64'),
      },
      verifyExecFn: async () => 'linux-arm64-ok',
      fetchFn: async (url) => {
        linuxUrls.push(url);
        if (url.endsWith('/yt-dlp_linux_aarch64')) {
          return makeStreamResponse([Buffer.from('ELF-YTDLP-AARCH64')]);
        }
        return new Response('unexpected', { status: 404 });
      },
    });

    const linuxStatus = await runManagedToolAction({ action: 'probe' });
    expect(linuxStatus.tools.whisper.canDownload).toBe(false);
    expect(linuxStatus.tools.whisper.installCommand).toContain('云端语音 API');
    expect(linuxStatus.tools.ffmpeg.installCommand).toContain('apt install ffmpeg');
    expect(linuxStatus.tools.browser.installCommand).toContain('apt install chromium');
    expect(linuxStatus.tools.browser).toMatchObject({
      state: 'ready',
      source: 'system',
      executablePath: flatpakChromium,
      label: 'Chromium',
    });

    const linuxYt = await runManagedToolAction({ action: 'download', toolId: 'ytDlp' });
    expect(linuxYt.tools.ytDlp.state).toBe('ready');
    expect(linuxUrls).toEqual([
      'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux_aarch64',
    ]);
  });

  it('Linux: allows valid executable system symlinks, enforces X_OK, and copies SONAME .so.1 libraries for whisper', async () => {
    const linuxHome = path.join(rootDir, 'linux-home-sym');
    const realBinDir = path.join(rootDir, 'opt-bin');
    const linkBinDir = path.join(rootDir, 'usr-bin');
    mkdirSync(linuxHome, { recursive: true });
    mkdirSync(realBinDir, { recursive: true });
    mkdirSync(linkBinDir, { recursive: true });

    const realFfmpeg = path.join(realBinDir, 'ffmpeg');
    writeFileSync(realFfmpeg, '#!/bin/sh\necho ffmpeg\n');
    if (process.platform !== 'win32') chmodSync(realFfmpeg, 0o755);

    const linkFfmpeg = path.join(linkBinDir, 'ffmpeg');
    let symlinkCreated = false;
    try {
      symlinkSync(realFfmpeg, linkFfmpeg);
      symlinkCreated = true;
    } catch {
      // Unprivileged Windows without Developer Mode
    }

    // Build a whisper ZIP containing whisper-cli + libwhisper.so.1 + libggml.so.0.9.4
    const whisperZip = new JSZip();
    whisperZip.file('whisper-cli', Buffer.from('\x7fELF-whisper-cli'), {
      unixPermissions: 0o100755,
    });
    whisperZip.file('libwhisper.so.1', Buffer.from('\x7fELF-libwhisper'), {
      unixPermissions: 0o100644,
    });
    whisperZip.file('libggml.so.0.9.4', Buffer.from('\x7fELF-libggml'), {
      unixPermissions: 0o100644,
    });
    const whisperZipBuf = await whisperZip.generateAsync({ type: 'nodebuffer' });
    const modelBuf = Buffer.from('ggml-base-model-bytes');

    _setManagedToolsDepsForTest({
      platform: 'linux',
      arch: 'x64',
      homedir: linuxHome,
      env: { PATH: '' },
      systemFallbackDirs: [],
      githubMirrorPrefixes: [''],
      toolDownloadUrls: {
        whisper: {
          binaryUrls: ['https://example.invalid/whisper-linux-x64.zip'],
          modelUrls: ['https://example.invalid/ggml-base.bin'],
        },
      },
      artifactSha256Manifest: {
        'whisper:linux:x64': sha256Hex(whisperZipBuf),
        'ggml-base.bin': sha256Hex(modelBuf),
      },
      verifyExecFn: async () => 'whisper-ok',
      fetchFn: async (url) => {
        if (url.endsWith('/whisper-linux-x64.zip')) return makeStreamResponse([whisperZipBuf]);
        if (url.endsWith('/ggml-base.bin')) return makeStreamResponse([modelBuf]);
        return new Response('not found', { status: 404 });
      },
    });

    if (symlinkCreated) {
      const snap = await runManagedToolAction({
        action: 'set-path',
        toolId: 'ffmpeg',
        executablePath: linkFfmpeg,
      });
      expect(snap.tools.ffmpeg.state).toBe('ready');
      expect(snap.tools.ffmpeg.executablePath).toBe(realpathSync(realFfmpeg));

      // Broken symlink is still rejected
      const brokenLink = path.join(linkBinDir, 'ffmpeg-broken');
      try {
        symlinkSync(path.join(realBinDir, 'missing-ffmpeg'), brokenLink);
        await expect(
          runManagedToolAction({
            action: 'set-path',
            toolId: 'ffmpeg',
            executablePath: brokenLink,
          }),
        ).rejects.toThrow();
      } catch {
        /* ignore */
      }
    }

    if (process.platform === 'linux') {
      const nonExecFfmpeg = path.join(realBinDir, 'ffmpeg-noexec');
      const noExecDir = path.join(rootDir, 'noexec-bin');
      mkdirSync(noExecDir, { recursive: true });
      const noExecPath = path.join(noExecDir, 'ffmpeg');
      writeFileSync(noExecPath, '#!/bin/sh\n');
      chmodSync(noExecPath, 0o644);
      await expect(
        runManagedToolAction({ action: 'set-path', toolId: 'ffmpeg', executablePath: noExecPath }),
      ).rejects.toThrow(/managed-tool-not-executable/);
      void nonExecFfmpeg;
    }

    const whisperSnap = await runManagedToolAction({ action: 'download', toolId: 'whisper' });
    expect(whisperSnap.tools.whisper.state).toBe('ready');
    const whisperDir = path.join(rootDir, 'managed-tools', 'whisper');
    expect(existsSync(path.join(whisperDir, 'libwhisper.so.1'))).toBe(true);
    expect(existsSync(path.join(whisperDir, 'libggml.so.0.9.4'))).toBe(true);
  });

  it('Linux path validation accepts /snap/bin/<allowed> -> /usr/bin/snap & anchored Flatpak browser wrappers while rejecting spoofed/out-of-root/non-browser Flatpak targets', () => {
    const fileStat = { isSymbolicLink: () => false, isFile: () => true };
    expect(
      assertValidManagedToolExecutablePath(
        'browser',
        '/snap/bin/chromium',
        '/snap/bin/chromium',
        'linux',
        {
          realpathSync: () => '/usr/bin/snap',
          lstatSync: () => fileStat,
          accessSync: () => {},
          hostPlatform: 'linux',
        },
      ),
    ).toBe('/snap/bin/chromium');

    // System Flatpak browser wrapper pointing strictly inside /var/lib/flatpak/ -> allowed
    expect(
      assertValidManagedToolExecutablePath(
        'browser',
        '/var/lib/flatpak/exports/bin/org.chromium.Chromium',
        '/var/lib/flatpak/exports/bin/org.chromium.Chromium',
        'linux',
        {
          realpathSync: () =>
            '/var/lib/flatpak/app/org.chromium.Chromium/current/active/export/bin/chrome-wrapper',
          lstatSync: () => fileStat,
          accessSync: () => {},
          hostPlatform: 'linux',
        },
      ),
    ).toBe('/var/lib/flatpak/exports/bin/org.chromium.Chromium');

    // User Flatpak browser wrapper anchored strictly to `${homedir}/.local/share/flatpak` -> allowed
    expect(
      assertValidManagedToolExecutablePath(
        'browser',
        '/home/alice/.local/share/flatpak/exports/bin/com.google.Chrome',
        '/home/alice/.local/share/flatpak/exports/bin/com.google.Chrome',
        'linux',
        {
          realpathSync: () =>
            '/home/alice/.local/share/flatpak/app/com.google.Chrome/current/active/export/bin/chrome-wrapper',
          lstatSync: () => fileStat,
          accessSync: () => {},
          hostPlatform: 'linux',
          homedir: '/home/alice',
        },
      ),
    ).toBe('/home/alice/.local/share/flatpak/exports/bin/com.google.Chrome');

    // Security regression: spoofed `/tmp/evil/.local/share/flatpak/exports/bin/ffmpeg -> /bin/sh` MUST be rejected
    expect(() =>
      assertValidManagedToolExecutablePath(
        'ffmpeg',
        '/tmp/evil/.local/share/flatpak/exports/bin/ffmpeg',
        '/tmp/evil/.local/share/flatpak/exports/bin/ffmpeg',
        'linux',
        {
          realpathSync: () => '/bin/sh',
          lstatSync: () => fileStat,
          accessSync: () => {},
          hostPlatform: 'linux',
          homedir: '/home/alice',
        },
      ),
    ).toThrow(/managed-tool-unexpected-executable/);

    // Security regression: Flatpak browser wrapper escaping outside Flatpak root to `/bin/sh` MUST be rejected
    expect(() =>
      assertValidManagedToolExecutablePath(
        'browser',
        '/home/alice/.local/share/flatpak/exports/bin/org.chromium.Chromium',
        '/home/alice/.local/share/flatpak/exports/bin/org.chromium.Chromium',
        'linux',
        {
          realpathSync: () => '/bin/sh',
          lstatSync: () => fileStat,
          accessSync: () => {},
          hostPlatform: 'linux',
          homedir: '/home/alice',
        },
      ),
    ).toThrow(/managed-tool-unexpected-executable/);

    // Security regression: non-browser toolId under real Flatpak dir pointing to `/bin/sh` or wrapper MUST be rejected
    expect(() =>
      assertValidManagedToolExecutablePath(
        'ffmpeg',
        '/home/alice/.local/share/flatpak/exports/bin/ffmpeg',
        '/home/alice/.local/share/flatpak/exports/bin/ffmpeg',
        'linux',
        {
          realpathSync: () => '/home/alice/.local/share/flatpak/app/fake/wrapper',
          lstatSync: () => fileStat,
          accessSync: () => {},
          hostPlatform: 'linux',
          homedir: '/home/alice',
        },
      ),
    ).toThrow(/managed-tool-unexpected-executable/);

    expect(() =>
      assertValidManagedToolExecutablePath('browser', '/snap/bin/bash', '/snap/bin/bash', 'linux', {
        realpathSync: () => '/usr/bin/snap',
        lstatSync: () => fileStat,
        accessSync: () => {},
        hostPlatform: 'linux',
      }),
    ).toThrow(/managed-tool-unexpected-executable/);
  });
});

describe('media ASR transcription & public video evidence pipeline', () => {
  let projectDir: string;
  let toolsRoot: string;

  beforeEach(() => {
    projectDir = mkdtempSync(path.join(os.tmpdir(), 'closure-media-asr-proj-'));
    toolsRoot = mkdtempSync(path.join(os.tmpdir(), 'closure-media-asr-tools-'));
    mkdirSync(path.join(projectDir, 'materials'), { recursive: true });
    allowPath(projectDir);
    _setManagedToolsRootForTest(toolsRoot);
    _resetManagedToolsStateForTest();
  });

  afterEach(() => {
    _resetManagedToolsStateForTest();
    _setManagedToolsDepsForTest(null);
    _setManagedToolsRootForTest(null);
    _setAsrTranscribeDepsForTest(null);
    _setPublicVideoIngestDepsForTest(null);
    revokePath(projectDir);
    rmBestEffort(projectDir);
    rmBestEffort(toolsRoot);
  });

  it('transcribes無字幕 audio/video in API mode (OpenAI & Gemini fallback) and shifts timestamps by range.startMs', async () => {
    const sampleVideo = path.join(projectDir, 'materials', 'interview.mp4');
    writeFileSync(sampleVideo, 'FAKE-MP4-DATA');
    const fakeFfmpeg = path.join(toolsRoot, 'ffmpeg.exe');
    writeFileSync(fakeFfmpeg, 'MZ-ffmpeg');

    const srtBody = [
      '1',
      '00:00:01,000 --> 00:00:03,500',
      '第一句受访者发言',
      '',
      '2',
      '00:00:04,000 --> 00:00:06,200',
      '第二句关键线索',
      '',
    ].join('\n');

    const res = await runAsrTranscribe(
      {
        projectPath: projectDir,
        sourceAbsPath: sampleVideo,
        sourceLabel: 'interview.mp4',
        range: { startMs: 10_000, endMs: 25_000 },
        mode: 'api',
      },
      {
        ffmpegPath: fakeFfmpeg,
        readModelConfig: () => ({
          keys: [
            {
              id: 'k-openai',
              name: 'OpenAI Key',
              protocol: 'openai-compatible',
              apiKey: 'sk-test',
              baseUrl: 'https://api.openai.example/v1',
              models: [{ id: 'whisper-1', alias: 'Whisper 1', capability: 'text', enabled: true }],
            },
          ],
        }),
        runProcessFn: async (_exe, args) => {
          const outPath = args[args.length - 1]!;
          writeFileSync(outPath, Buffer.from('FAKE-MP3-AUDIO'));
          return { stdout: '', stderr: '' };
        },
        fetchFn: async (url) => {
          expect(url).toBe('https://api.openai.example/v1/audio/transcriptions');
          return new Response(srtBody, { status: 200 });
        },
      },
    );

    expect(res.modeUsed).toBe('api');
    expect(res.cueCount).toBe(2);
    expect(res.cues[0]).toMatchObject({ startMs: 11_000, endMs: 13_500, text: '第一句受访者发言' });
    expect(res.cues[1]).toMatchObject({ startMs: 14_000, endMs: 16_200, text: '第二句关键线索' });
    expect(res.srtRelativePath).toMatch(/^materials\/\.derived\/asr\/interview-[0-9a-f]{8}\.srt$/);
    expect(existsSync(path.join(projectDir, res.srtRelativePath))).toBe(true);
  });

  it('transcribes offline in local mode via whisper-cli and writes SRT artifact under materials/.derived/asr/', async () => {
    const sampleAudio = path.join(projectDir, 'materials', 'voice-note.wav');
    writeFileSync(sampleAudio, 'RIFF-WAVE');
    const fakeFfmpeg = path.join(toolsRoot, 'ffmpeg.exe');
    const fakeWhisper = path.join(toolsRoot, 'whisper-cli.exe');
    const fakeModel = path.join(toolsRoot, 'ggml-base.bin');
    writeFileSync(fakeFfmpeg, 'MZ-ffmpeg');
    writeFileSync(fakeWhisper, 'MZ-whisper');
    writeFileSync(fakeModel, 'GGML-MODEL');

    const res = await runAsrTranscribe(
      {
        projectPath: projectDir,
        sourceAbsPath: sampleAudio,
        sourceLabel: 'voice-note.wav',
        mode: 'local',
        language: 'zh',
      },
      {
        ffmpegPath: fakeFfmpeg,
        whisperRuntime: { executable: fakeWhisper, modelPath: fakeModel, isFasterWhisper: false },
        runProcessFn: async (exe, args) => {
          if (exe === fakeFfmpeg) {
            const outWav = args[args.length - 1]!;
            writeFileSync(outWav, Buffer.from('PCM16-WAV'));
            return { stdout: '', stderr: '' };
          }
          const ofIdx = args.indexOf('-of');
          const prefix = args[ofIdx + 1]!;
          writeFileSync(
            `${prefix}.srt`,
            '1\n00:00:00,200 --> 00:00:02,800\n离线语音识别成功\n',
            'utf8',
          );
          return { stdout: '', stderr: '' };
        },
      },
    );

    expect(res.modeUsed).toBe('local');
    expect(res.cues).toEqual([{ index: 1, startMs: 200, endMs: 2800, text: '离线语音识别成功' }]);
    expect(parseSubtitleTextToCues('WEBVTT\n\n00:01.000 --> 00:02.500\nVTT 字幕兼容\n')).toEqual([
      { index: 1, startMs: 1000, endMs: 2500, text: 'VTT 字幕兼容' },
    ]);

    // Linux whisper-cli prepends whisper binary directory into LD_LIBRARY_PATH
    let capturedWhisperEnv: NodeJS.ProcessEnv | undefined;
    await runAsrTranscribe(
      {
        projectPath: projectDir,
        sourceAbsPath: sampleAudio,
        sourceLabel: 'voice-note.wav',
        mode: 'local',
        language: 'zh',
      },
      {
        platform: 'linux',
        ffmpegPath: fakeFfmpeg,
        whisperRuntime: { executable: fakeWhisper, modelPath: fakeModel, isFasterWhisper: false },
        runProcessFn: async (exe, args, opts) => {
          if (exe === fakeFfmpeg) {
            writeFileSync(args[args.length - 1]!, Buffer.from('PCM16-WAV'));
            return { stdout: '', stderr: '' };
          }
          capturedWhisperEnv = opts.env;
          writeFileSync(
            `${args[args.indexOf('-of') + 1]!}.srt`,
            '1\n00:00:00,000 --> 00:00:01,000\nok\n',
            'utf8',
          );
          return { stdout: '', stderr: '' };
        },
      },
    );
    const expectedWhisperDir = path.dirname(fakeWhisper);
    const ldPath = capturedWhisperEnv?.LD_LIBRARY_PATH ?? '';
    expect(ldPath === expectedWhisperDir || ldPath.startsWith(`${expectedWhisperDir}:`)).toBe(true);
  });

  it('fetchPublicVideoEvidence blocks non-http/private SSRF URLs, extracts subtitles first, and registers media_transcribe + video_fetch_evidence handlers', async () => {
    const fakeYtDlp = path.join(toolsRoot, 'yt-dlp.exe');
    writeFileSync(fakeYtDlp, 'MZ-ytdlp');

    await expect(
      fetchPublicVideoEvidence(
        { projectPath: projectDir, url: 'file:///C:/Windows/win.ini' },
        { ytDlpPath: fakeYtDlp },
      ),
    ).rejects.toThrow(/http\/https/);

    await expect(
      fetchPublicVideoEvidence(
        { projectPath: projectDir, url: 'http://127.0.0.1:8080/internal.mp4' },
        { ytDlpPath: fakeYtDlp },
      ),
    ).rejects.toThrow();

    const subResult = await fetchPublicVideoEvidence(
      { projectPath: projectDir, url: 'https://www.bilibili.com/video/BV1xx411c7mD', mode: 'auto' },
      {
        ytDlpPath: fakeYtDlp,
        ffmpegPath: path.join(toolsRoot, 'ffmpeg'),
        guard: async () => undefined,
        runYtDlpFn: async (_exe, args, opts) => {
          expect(args).toContain('--no-playlist');
          expect(args).toContain('--skip-download');
          expect(args).toContain('--ffmpeg-location');
          expect(args[args.indexOf('--ffmpeg-location') + 1]).toBe(toolsRoot);
          writeFileSync(path.join(opts.cwd, 'title.txt'), '世界观考据设定解析\n', 'utf8');
          writeFileSync(
            path.join(opts.cwd, 'sub.zh-Hans.srt'),
            '1\n00:00:01,000 --> 00:00:04,000\n这里是设定考据第一幕\n',
            'utf8',
          );
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      },
    );

    expect(subResult.outcome).toBe('subtitles');
    expect(subResult.title).toBe('世界观考据设定解析');
    expect(subResult.cues).toHaveLength(1);
    expect(subResult.savedRelativePath).toMatch(/^materials\/世界观考据设定解析-[0-9a-f]{8}\.srt$/);

    // Verify registerMediaToolHandlers wires both media_transcribe and video_fetch_evidence
    const handlers = new Map<string, ToolHandler>();
    const abortController = new AbortController();
    registerMediaToolHandlers(
      (id, handler) => handlers.set(id, handler),
      () => ({
        projectPath: projectDir,
        projectId: 'proj-1',
        parentId: 'parent-1',
        signal: abortController.signal,
        assertCurrent: vi.fn(),
        packageObservation: vi.fn(),
      }),
    );

    expect([...handlers.keys()].sort()).toEqual([
      'media_observe',
      'media_subtitles',
      'media_transcribe',
      'video_fetch_evidence',
    ]);

    _setPublicVideoIngestDepsForTest({
      ytDlpPath: fakeYtDlp,
      guard: async () => undefined,
      runYtDlpFn: async (_exe, _args, opts) => {
        writeFileSync(
          path.join(opts.cwd, 'sub.en.vtt'),
          'WEBVTT\n\n00:00.500 --> 00:02.000\nHandler subtitle line\n',
        );
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    });

    const ctx: ToolHandlerContext = {
      projectDir,
      params: { url: 'https://example.com/watch?v=123', mode: 'subtitles' },
      abort: abortController.signal,
    } as unknown as ToolHandlerContext;

    const toolResp = await handlers.get('video_fetch_evidence')!(ctx);
    expect(toolResp.title).toBe('公开视频字幕与参考取证');
    expect(JSON.parse(toolResp.output)).toMatchObject({
      outcome: 'subtitles',
      cueCount: 1,
    });
  });

  it('hardens 302 redirect SSRF, CLI flag injection, and Windows reserved filenames across managedTools, publicVideoIngest, and asrTranscribe', async () => {
    const fakeYtDlp = path.join(toolsRoot, 'yt-dlp.exe');
    writeFileSync(fakeYtDlp, 'MZ-ytdlp');

    // 1. managedTools blocks 302 redirect from mirror to loopback 127.0.0.1 before issuing the second fetch
    const requestedUrls: string[] = [];
    _setManagedToolsDepsForTest({
      env: { PATH: '' },
      homedir: path.join(toolsRoot, 'empty-home'),
      platform: 'win32',
      arch: 'x64',
      regQueryFn: () => null,
      githubMirrorPrefixes: [''],
      artifactSha256Manifest: {
        'yt-dlp.exe': sha256Hex('MZ-should-never-reach'),
      },
      toolDownloadUrls: {
        ytDlp: {
          binaryUrls: ['https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe'],
        },
      },
      fetchFn: async (url) => {
        requestedUrls.push(url);
        if (url.startsWith('https://github.com/')) {
          return new Response(null, {
            status: 302,
            headers: { location: 'http://127.0.0.1:8080/internal-admin' },
          });
        }
        return makeStreamResponse([Buffer.from('MZ-should-never-reach')]);
      },
    });

    const blockedSnap = await runManagedToolAction({ toolId: 'ytDlp', action: 'download' });
    expect(blockedSnap.tools.ytDlp.state).toBe('error');
    expect(blockedSnap.tools.ytDlp.errorMessage).toMatch(/127\.0\.0\.1|安全策略/);
    expect(requestedUrls).toEqual([
      'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe',
    ]);

    // 2. fetchPublicVideoEvidence blocks 302 redirect hop to 127.0.0.1 before spawning yt-dlp
    const runYtDlpSpy = vi.fn();
    await expect(
      fetchPublicVideoEvidence(
        { projectPath: projectDir, url: 'https://short.example/v/123', mode: 'subtitles' },
        {
          ytDlpPath: fakeYtDlp,
          guard: async (targetUrl) => {
            if (targetUrl.includes('127.0.0.1')) {
              throw new Error('SSRF blocked: loopback redirect');
            }
          },
          redirectFetchFn: async (targetUrl) => {
            if (targetUrl === 'https://short.example/v/123') {
              return new Response(null, {
                status: 302,
                headers: { location: 'http://127.0.0.1:9222/json' },
              });
            }
            return new Response('ok', { status: 200 });
          },
          runYtDlpFn: runYtDlpSpy,
        },
      ),
    ).rejects.toThrow(/SSRF blocked/);
    expect(runYtDlpSpy).not.toHaveBeenCalled();

    // 3. fetchPublicVideoEvidence rejects leading-dash flag injection in subLangs and prefixes Windows reserved stem CON
    await expect(
      fetchPublicVideoEvidence(
        { projectPath: projectDir, url: 'https://example.com/watch?v=1', subLangs: '--exec=calc' },
        { ytDlpPath: fakeYtDlp, guard: async () => undefined, runYtDlpFn: runYtDlpSpy },
      ),
    ).rejects.toThrow(/subLangs/);
    expect(runYtDlpSpy).not.toHaveBeenCalled();

    const reservedRes = await fetchPublicVideoEvidence(
      { projectPath: projectDir, url: 'https://example.com/watch?v=reserved', mode: 'subtitles' },
      {
        ytDlpPath: fakeYtDlp,
        guard: async () => undefined,
        runYtDlpFn: async (_exe, _args, opts) => {
          writeFileSync(path.join(opts.cwd, 'title.txt'), 'CON.\n', 'utf8');
          writeFileSync(
            path.join(opts.cwd, 'sub.zh.srt'),
            '1\n00:00:00,000 --> 00:00:01,000\nsafe title\n',
            'utf8',
          );
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      },
    );
    expect(reservedRes.savedRelativePath).toMatch(/^materials\/_CON-[0-9a-f]{8}\.srt$/);

    // 4. runAsrTranscribe rejects CLI flag / prompt injection in language parameter
    const sampleMedia = path.join(projectDir, 'materials', 'clip.mp4');
    mkdirSync(path.dirname(sampleMedia), { recursive: true });
    writeFileSync(sampleMedia, 'fake-mp4');
    await expect(
      runAsrTranscribe({
        projectPath: projectDir,
        sourceAbsPath: sampleMedia,
        sourceLabel: 'clip.mp4',
        language: '--model=evil',
      }),
    ).rejects.toThrow(/无效的语音转写语言参数/);
  });

  it('probes versions & registry asynchronously in parallel, caches by stat(mtimeMs, size) for 5m SWR, and bypasses cache on action: probe', async () => {
    const binDir = path.join(toolsRoot, 'managed-tools', 'ffmpeg');
    const ytDir = path.join(toolsRoot, 'managed-tools', 'yt-dlp');
    const whisperDir = path.join(toolsRoot, 'managed-tools', 'whisper');
    const whisperModelsDir = path.join(whisperDir, 'models');
    const browserDir = path.join(toolsRoot, 'BrowserApp');
    for (const d of [binDir, ytDir, whisperDir, whisperModelsDir, browserDir]) {
      mkdirSync(d, { recursive: true });
    }
    const ffmpegExe = path.join(binDir, 'ffmpeg.exe');
    const ffprobeExe = path.join(binDir, 'ffprobe.exe');
    const ytDlpExe = path.join(ytDir, 'yt-dlp.exe');
    const whisperExe = path.join(whisperDir, 'whisper-cli.exe');
    const whisperModel = path.join(whisperModelsDir, 'ggml-base.bin');
    const edgeExe = path.join(browserDir, 'msedge.exe');
    for (const f of [ffmpegExe, ffprobeExe, ytDlpExe, whisperExe, whisperModel, edgeExe]) {
      writeFileSync(f, 'MZ-v1');
    }

    let nowMs = 1_000_000;
    let versionCounter = 1;
    const probeCalls: string[] = [];
    const regCalls: string[] = [];

    _setManagedToolsDepsForTest({
      platform: 'win32',
      arch: 'x64',
      homedir: path.join(toolsRoot, 'home'),
      env: { PATH: '' },
      nowFn: () => nowMs,
      regQueryAsyncFn: async (regKey) => {
        regCalls.push(regKey);
        if (regKey.endsWith('\\msedge.exe')) {
          return `    (Default)    REG_SZ    "${edgeExe}"\r\n`;
        }
        return null;
      },
      probeVersionFn: async (exe) => {
        probeCalls.push(path.basename(exe));
        return `${path.basename(exe)}-${versionCounter}`;
      },
    });

    const first = await getManagedToolsStatus();
    expect(first.tools.ffmpeg.version).toBe('ffmpeg.exe-1');
    expect(first.tools.ytDlp.version).toBe('yt-dlp.exe-1');
    expect(first.tools.whisper.state).toBe('ready');
    expect(first.whisperModelReady).toBe(true);
    expect(first.tools.browser.executablePath).toBe(edgeExe);
    // Whisper binary + ggml-base.bin ready on disk & uncustomized -> auto-defaults to 'local'
    expect(first.asrMode).toBe('local');
    expect(getResearchAsrMode()).toBe('local');

    const initialProbeCount = probeCalls.length;
    const initialRegCount = regCalls.length;
    expect(initialProbeCount).toBe(2);
    expect(initialRegCount).toBe(6);

    // Warm SWR hit within 5 minutes (fast in-memory + stat check, zero subprocess spawns)
    nowMs += 60_000;
    versionCounter = 2;
    const t0 = performance.now();
    const warm = await getManagedToolsStatus();
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(150);
    expect(warm.tools.ffmpeg.version).toBe('ffmpeg.exe-1');
    expect(probeCalls.length).toBe(initialProbeCount);
    expect(regCalls.length).toBe(initialRegCount);

    // File size change invalidates stat(mtimeMs, size) fingerprint -> re-probes changed binary
    writeFileSync(ffmpegExe, 'MZ-v2-updated-larger-binary');
    const afterModify = await getManagedToolsStatus();
    expect(afterModify.tools.ffmpeg.version).toBe('ffmpeg.exe-2');
    expect(afterModify.tools.ytDlp.version).toBe('yt-dlp.exe-1');

    // Past 5-minute TTL -> returns cached snapshot immediately and refreshes silently in background
    const progressSnapshots: ResearchManagedToolsSnapshot[] = [];
    const unsubscribe = subscribeManagedToolsProgress((snap) => progressSnapshots.push(snap));
    try {
      versionCounter = 3;
      nowMs += 305_000;
      const staleImmediate = await getManagedToolsStatus();
      expect(staleImmediate.tools.ytDlp.version).toBe('yt-dlp.exe-1');

      await vi.waitFor(() => {
        expect(progressSnapshots.at(-1)?.tools.ytDlp.version).toBe('yt-dlp.exe-3');
      });

      // Explicit `action: 'probe'` bypasses fresh SWR cache immediately
      versionCounter = 4;
      nowMs += 1_000;
      const explicitProbe = await runManagedToolAction({ action: 'probe' });
      expect(explicitProbe.tools.ffmpeg.version).toBe('ffmpeg.exe-4');
      expect(explicitProbe.tools.ytDlp.version).toBe('yt-dlp.exe-4');
    } finally {
      unsubscribe();
    }

    // Explicit user ASR switch to 'api' is 100% preserved even when local Whisper remains ready
    const switched = await runManagedToolAction({ action: 'set-asr-mode', asrMode: 'api' });
    expect(switched.asrMode).toBe('api');
    _resetManagedToolsStateForTest();
    _setManagedToolsDepsForTest({
      platform: 'win32',
      arch: 'x64',
      homedir: path.join(toolsRoot, 'home'),
      env: { PATH: '' },
      regQueryAsyncFn: async () => null,
      probeVersionFn: async () => 'v4',
    });
    const reloaded = await getManagedToolsStatus();
    expect(reloaded.whisperModelReady).toBe(true);
    expect(reloaded.asrMode).toBe('api');
    expect(getResearchAsrMode()).toBe('api');
  });
});
