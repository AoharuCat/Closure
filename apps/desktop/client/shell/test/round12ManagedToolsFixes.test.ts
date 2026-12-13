import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BUILTIN_MANAGED_TOOL_SHA256_MANIFEST,
  MANAGED_TOOLS_ALLOWED_DOMAINS,
  _resetManagedToolsStateForTest,
  _setManagedToolsDepsForTest,
  _setManagedToolsRootForTest,
  getManagedToolsStatus,
  runManagedToolAction,
} from '../main/research/managedTools';
import { rmBestEffort } from './rmBestEffort';

function makeStreamResponse(
  chunks: Uint8Array[],
  opts: { status?: number; headers?: Record<string, string> } = {},
): Response {
  const { status = 200, headers = {} } = opts;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
  return new Response(stream, { status, headers });
}

function sha256Hex(data: Buffer | Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

async function buildFakeFfmpegZip(tag: string): Promise<Uint8Array> {
  const zip = new JSZip();
  zip.file(`ffmpeg-${tag}/bin/ffmpeg.exe`, Buffer.from(`MZ-ffmpeg-${tag}`));
  zip.file(`ffmpeg-${tag}/bin/ffprobe.exe`, Buffer.from(`MZ-ffprobe-${tag}`));
  return zip.generateAsync({ type: 'uint8array' });
}

async function extractZipWithJsZip(zipPath: string, destDir: string): Promise<void> {
  const archive = await JSZip.loadAsync(readFileSync(zipPath));
  for (const [entryName, entry] of Object.entries(archive.files)) {
    if (entry.dir) continue;
    const target = path.join(destDir, entryName);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, await entry.async('nodebuffer'));
  }
}

describe('Round 12 managedTools fixes — XetHub allowlist, Windows Whisper model-only & honest probe, per-source ffmpeg SHA-256', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = mkdtempSync(path.join(os.tmpdir(), 'closure-r12-managed-tools-'));
    _setManagedToolsRootForTest(rootDir);
    _resetManagedToolsStateForTest();
  });

  afterEach(() => {
    _resetManagedToolsStateForTest();
    _setManagedToolsDepsForTest(null);
    _setManagedToolsRootForTest(null);
    rmBestEffort(rootDir);
  });

  it('(a) includes Hugging Face XetHub domains in MANAGED_TOOLS_ALLOWED_DOMAINS', () => {
    expect(MANAGED_TOOLS_ALLOWED_DOMAINS).toContain('xethub.hf.co');
    expect(MANAGED_TOOLS_ALLOWED_DOMAINS).toContain('cas-bridge.xethub.hf.co');
  });

  it('(b) Windows with existing whisper-cli.exe (custom & system) reports canDownload=true and downloads ONLY ggml-base.bin (supporting XetHub 302 redirect)', async () => {
    const customDir = path.join(rootDir, 'custom-whisper');
    mkdirSync(customDir, { recursive: true });
    const customExe = path.join(customDir, 'whisper-cli.exe');
    writeFileSync(customExe, 'MZ-custom-whisper-cli');

    const modelBytes = Buffer.from('GGML-BASE-FIXTURE-WIN-MODEL-ONLY');
    const requestedUrls: string[] = [];

    // 1. Custom whisper-cli.exe on Windows, only ggml-base.bin missing (NO whisper-bin-x64.zip SHA-256 in manifest)
    _setManagedToolsDepsForTest({
      platform: 'win32',
      arch: 'x64',
      homedir: path.join(rootDir, 'home'),
      env: { PATH: '' },
      regQueryFn: () => null,
      githubMirrorPrefixes: [''],
      artifactSha256Manifest: {
        'ggml-base.bin': sha256Hex(modelBytes),
      },
      verifyExecFn: async (exe, args) => {
        expect(exe).toBe(customExe);
        expect(args).toEqual(['--help']);
        return 'whisper-cli help ok';
      },
      fetchFn: async (url) => {
        requestedUrls.push(url);
        if (url === 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.bin') {
          return new Response(null, {
            status: 302,
            headers: { location: 'https://cas-bridge.xethub.hf.co/xet-bridge-us/ggml-base.bin' },
          });
        }
        if (url === 'https://cas-bridge.xethub.hf.co/xet-bridge-us/ggml-base.bin') {
          return makeStreamResponse([modelBytes], {
            headers: { 'content-length': String(modelBytes.length) },
          });
        }
        return new Response('unexpected', { status: 404 });
      },
    });

    const afterSetPath = await runManagedToolAction({
      action: 'set-path',
      toolId: 'whisper',
      executablePath: customExe,
    });
    expect(afterSetPath.tools.whisper.state).toBe('ready');
    expect(afterSetPath.tools.whisper.source).toBe('custom');
    expect(afterSetPath.tools.whisper.canDownload).toBe(true);
    expect(afterSetPath.whisperModelReady).toBe(false);

    const afterModelDownload = await runManagedToolAction({
      action: 'download',
      toolId: 'whisper',
    });
    expect(afterModelDownload.tools.whisper.state).toBe('ready');
    expect(afterModelDownload.tools.whisper.source).toBe('custom');
    expect(afterModelDownload.whisperModelReady).toBe(true);
    expect(afterModelDownload.tools.whisper.auxExecutablePath).toMatch(/ggml-base\.bin$/);
    expect(requestedUrls).toEqual([
      'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.bin',
      'https://cas-bridge.xethub.hf.co/xet-bridge-us/ggml-base.bin',
    ]);
    expect(requestedUrls.some((u) => u.includes('whisper-bin-x64.zip'))).toBe(false);

    // 2. Production manifest check (zero artifactSha256Manifest override): system whisper-cli.exe on Windows
    //    hits BUILTIN_MANAGED_TOOL_SHA256_MANIFEST['ggml-base.bin'] (NOT missing-sha256) and allows XetHub redirect.
    const rootDir2 = mkdtempSync(path.join(os.tmpdir(), 'closure-r12-win-builtin-'));
    try {
      _setManagedToolsRootForTest(rootDir2);
      _resetManagedToolsStateForTest();
      const scoopDir = path.join(rootDir2, 'home', 'scoop', 'apps', 'whisper-cpp', 'current');
      mkdirSync(scoopDir, { recursive: true });
      const systemWhisper = path.join(scoopDir, 'whisper-cli.exe');
      writeFileSync(systemWhisper, 'MZ-scoop-whisper');

      const prodUrls: string[] = [];
      _setManagedToolsDepsForTest({
        platform: 'win32',
        arch: 'x64',
        homedir: path.join(rootDir2, 'home'),
        env: { PATH: '' },
        regQueryFn: () => null,
        githubMirrorPrefixes: [''],
        verifyExecFn: async () => 'ok',
        fetchFn: async (url) => {
          prodUrls.push(url);
          if (url === 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.bin') {
            return new Response(null, {
              status: 302,
              headers: { location: 'https://cas-bridge.xethub.hf.co/xet-bridge-us/ggml-base.bin' },
            });
          }
          if (url === 'https://cas-bridge.xethub.hf.co/xet-bridge-us/ggml-base.bin') {
            return makeStreamResponse([Buffer.from('wrong-bytes-to-verify-builtin-hash')]);
          }
          return new Response('unexpected', { status: 404 });
        },
      });

      const probed = await getManagedToolsStatus({ force: true });
      expect(probed.tools.whisper.state).toBe('missing');
      expect(probed.tools.whisper.executablePath).toBe(systemWhisper);
      expect(probed.tools.whisper.canDownload).toBe(true);
      expect(probed.whisperModelReady).toBe(false);

      const attempt = await runManagedToolAction({ action: 'download', toolId: 'whisper' });
      expect(attempt.tools.whisper.state).toBe('error');
      // Must verify against BUILTIN_MANAGED_TOOL_SHA256_MANIFEST (sha256 mismatch), NOT missing-sha256 or domain-not-allowed
      expect(attempt.tools.whisper.errorMessage).toContain(
        BUILTIN_MANAGED_TOOL_SHA256_MANIFEST['ggml-base.bin'].slice(0, 12),
      );
      expect(attempt.tools.whisper.errorMessage).not.toContain('缺少工具产物');
      expect(prodUrls.some((u) => u.includes('whisper-bin-x64.zip'))).toBe(false);
      expect(prodUrls).toContain('https://cas-bridge.xethub.hf.co/xet-bridge-us/ggml-base.bin');
    } finally {
      _setManagedToolsRootForTest(rootDir);
      rmBestEffort(rootDir2);
    }
  });

  it('(c) Windows without whisper-cli.exe reports canDownload=false honestly when uncalibrated, and still supports full bundle when calibrated', async () => {
    const fetchCalls: string[] = [];
    _setManagedToolsDepsForTest({
      platform: 'win32',
      arch: 'x64',
      homedir: path.join(rootDir, 'empty-home'),
      env: { PATH: '' },
      regQueryFn: () => null,
      githubMirrorPrefixes: [''],
      verifyExecFn: async () => 'ok',
      fetchFn: async (url) => {
        fetchCalls.push(url);
        return new Response('should-not-fetch', { status: 500 });
      },
    });

    const uncalibrated = await getManagedToolsStatus({ force: true });
    expect(uncalibrated.tools.whisper.state).toBe('missing');
    expect(uncalibrated.tools.whisper.canDownload).toBe(false);
    expect(uncalibrated.tools.whisper.installCommand).toBe(
      'winget install GeorgiGerganov.Whisper.cpp',
    );
    expect(uncalibrated.tools.whisper.label).toContain('whisper-cli.exe');
    expect(uncalibrated.tools.whisper.label).toContain('ggml-base.bin');

    // Direct action invocation still fails cleanly with clear guidance and zero bogus network requests
    const blocked = await runManagedToolAction({ action: 'download', toolId: 'whisper' });
    expect(blocked.tools.whisper.state).toBe('error');
    expect(blocked.tools.whisper.canDownload).toBe(false);
    expect(blocked.tools.whisper.errorMessage).toContain('whisper-cli.exe');
    expect(fetchCalls).toHaveLength(0);

    // When authoritative SHA-256 calibration IS injected, full bundle download succeeds
    const whisperZip = new JSZip();
    whisperZip.file('Release/whisper-cli.exe', Buffer.from('MZ-whisper-calibrated'));
    whisperZip.file('Release/ggml.dll', Buffer.from('MZ-ggml-calibrated'));
    const whisperZipBytes = await whisperZip.generateAsync({ type: 'uint8array' });
    const modelBytes = Buffer.from('GGML-BASE-CALIBRATED');

    _setManagedToolsDepsForTest({
      platform: 'win32',
      arch: 'x64',
      homedir: path.join(rootDir, 'empty-home'),
      env: { PATH: '' },
      regQueryFn: () => null,
      githubMirrorPrefixes: [''],
      artifactSha256Manifest: {
        'whisper-bin-x64.zip': sha256Hex(whisperZipBytes),
        'ggml-base.bin': sha256Hex(modelBytes),
      },
      extractZipFn: extractZipWithJsZip,
      verifyExecFn: async () => 'calibrated-ok',
      fetchFn: async (url) => {
        if (url.endsWith('/whisper-bin-x64.zip')) return makeStreamResponse([whisperZipBytes]);
        if (url.endsWith('/ggml-base.bin')) return makeStreamResponse([modelBytes]);
        return new Response('not found', { status: 404 });
      },
    });

    const calibratedProbe = await getManagedToolsStatus({ force: true });
    expect(calibratedProbe.tools.whisper.canDownload).toBe(true);

    const calibratedRes = await runManagedToolAction({ action: 'download', toolId: 'whisper' });
    expect(calibratedRes.tools.whisper.state).toBe('ready');
    expect(calibratedRes.tools.whisper.source).toBe('managed');
    expect(calibratedRes.whisperModelReady).toBe(true);
    expect(existsSync(path.join(rootDir, 'managed-tools', 'whisper', 'ggml.dll'))).toBe(true);
  });

  it('(d) ffmpeg resolves per-source SHA-256 so gyan.dev fallback verifies against gyan.dev .sha256 instead of BtbN checksums.sha256', async () => {
    const btbnZipBytes = await buildFakeFfmpegZip('btbn');
    const gyanZipBytes = await buildFakeFfmpegZip('gyan');
    const btbnSha = sha256Hex(btbnZipBytes);
    const gyanSha = sha256Hex(gyanZipBytes);
    expect(btbnSha).not.toBe(gyanSha);

    const requestedUrls: string[] = [];
    _setManagedToolsDepsForTest({
      platform: 'win32',
      arch: 'x64',
      homedir: path.join(rootDir, 'empty-home'),
      env: { PATH: '' },
      regQueryFn: () => null,
      githubMirrorPrefixes: [''],
      extractZipFn: extractZipWithJsZip,
      verifyExecFn: async () => 'ffmpeg-gyan-ok',
      fetchFn: async (url) => {
        requestedUrls.push(url);
        // BtbN official checksum manifest succeeds, but BtbN zip download fails (502)
        if (
          url === 'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/checksums.sha256'
        ) {
          return new Response(`${btbnSha}  ffmpeg-master-latest-win64-lgpl.zip\n`, { status: 200 });
        }
        if (
          url ===
          'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-lgpl.zip'
        ) {
          return new Response('btbn unavailable', { status: 502 });
        }
        // Fallback source gyan.dev serves its own bare-digest .sha256 sidecar and matching zip
        if (url === 'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip.sha256') {
          return new Response(`${gyanSha}\n`, { status: 200 });
        }
        if (url === 'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip') {
          return makeStreamResponse([gyanZipBytes], {
            headers: { 'content-length': String(gyanZipBytes.length) },
          });
        }
        return new Response('unexpected', { status: 404 });
      },
    });

    const snap = await runManagedToolAction({ action: 'download', toolId: 'ffmpeg' });
    expect(snap.tools.ffmpeg.state).toBe('ready');
    expect(snap.tools.ffmpeg.source).toBe('managed');
    expect(requestedUrls).toEqual([
      'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/checksums.sha256',
      'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-lgpl.zip',
      'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip.sha256',
      'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip',
    ]);
    // Verify the installed binary actually came from gyan.dev
    expect(readFileSync(snap.tools.ffmpeg.executablePath!, 'utf8')).toBe('MZ-ffmpeg-gyan');

    // Negative check: tampered gyan.dev zip (mismatching gyan.dev .sha256) MUST fail closed
    const rootDir2 = mkdtempSync(path.join(os.tmpdir(), 'closure-r12-ffmpeg-tamper-'));
    try {
      _setManagedToolsRootForTest(rootDir2);
      _resetManagedToolsStateForTest();
      _setManagedToolsDepsForTest({
        platform: 'win32',
        arch: 'x64',
        homedir: path.join(rootDir2, 'empty-home'),
        env: { PATH: '' },
        regQueryFn: () => null,
        githubMirrorPrefixes: [''],
        extractZipFn: extractZipWithJsZip,
        verifyExecFn: async () => 'should-not-exec',
        fetchFn: async (url) => {
          if (url.includes('BtbN/FFmpeg-Builds')) return new Response('btbn down', { status: 502 });
          if (url === 'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip.sha256') {
            return new Response(`${gyanSha}\n`, { status: 200 });
          }
          if (url === 'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip') {
            return makeStreamResponse([btbnZipBytes]); // wrong bytes for gyan.dev hash!
          }
          return new Response('not found', { status: 404 });
        },
      });
      const failed = await runManagedToolAction({ action: 'download', toolId: 'ffmpeg' });
      expect(failed.tools.ffmpeg.state).toBe('error');
      expect(failed.tools.ffmpeg.errorMessage).toMatch(/SHA-256|sha256/i);

      // Uncalibrated secondary fallback URL must never reuse primary BtbN SHA-256
      _resetManagedToolsStateForTest();
      const uncalibratedFallbackUrls: string[] = [];
      _setManagedToolsDepsForTest({
        platform: 'win32',
        arch: 'x64',
        homedir: path.join(rootDir2, 'empty-home'),
        env: { PATH: '' },
        regQueryFn: () => null,
        githubMirrorPrefixes: [''],
        artifactSha256Manifest: { ffmpeg: btbnSha },
        toolDownloadUrls: {
          ffmpeg: {
            binaryUrls: [
              'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-lgpl.zip',
              'https://www.gyan.dev/ffmpeg/builds/ffmpeg-unknown-custom.zip',
            ],
          },
        },
        fetchFn: async (url) => {
          uncalibratedFallbackUrls.push(url);
          return new Response('primary down', { status: 502 });
        },
      });
      const uncalibratedFail = await runManagedToolAction({ action: 'download', toolId: 'ffmpeg' });
      expect(uncalibratedFail.tools.ffmpeg.state).toBe('error');
      expect(uncalibratedFail.tools.ffmpeg.errorMessage).toContain('SHA-256');
      expect(uncalibratedFallbackUrls).not.toContain(
        'https://www.gyan.dev/ffmpeg/builds/ffmpeg-unknown-custom.zip',
      );
    } finally {
      _setManagedToolsRootForTest(rootDir);
      rmBestEffort(rootDir2);
    }
  });

  it('(e) yt-dlp download failure unwraps sanitized error.cause instead of surfacing bare fetch failed', async () => {
    _setManagedToolsDepsForTest({
      platform: 'win32',
      arch: 'x64',
      homedir: path.join(rootDir, 'empty-home'),
      env: { PATH: '' },
      regQueryFn: () => null,
      githubMirrorPrefixes: [''],
      verifyExecFn: async () => 'ok',
      fetchFn: async () => {
        const rootCause = Object.assign(
          new Error('read ECONNRESET via socks5://user:my-proxy-secret@127.0.0.1:7891'),
          { code: 'ECONNRESET', syscall: 'read' },
        );
        throw new TypeError('fetch failed', { cause: rootCause });
      },
    });

    const failed = await runManagedToolAction({ action: 'download', toolId: 'ytDlp' });
    expect(failed.tools.ytDlp.state).toBe('error');
    expect(failed.tools.ytDlp.errorMessage).toContain('fetch failed');
    expect(failed.tools.ytDlp.errorMessage).toContain('ECONNRESET');
    expect(failed.tools.ytDlp.errorMessage).not.toContain('my-proxy-secret');
    expect(failed.tools.ytDlp.errorMessage).not.toContain('user:');
  });
});
