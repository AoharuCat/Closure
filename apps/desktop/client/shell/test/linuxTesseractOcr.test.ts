import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activeChildGroups } from '../main/platform/activeChildGroups';
import {
  LINUX_OCR_PROBE_TIMEOUT_MS,
  LINUX_OCR_TIMEOUT_MS,
  findLinuxTesseractExecutable,
  isLinuxOcrSupportedImagePath,
  normalizeLinuxTesseractOcrText,
  parseTesseractLanguagesOutput,
  probeLinuxTesseractCapability,
  probeLinuxTesseractCapabilitySync,
  runLinuxTesseractOcr,
  runLinuxTesseractOcrBuffer,
} from '../main/research/linuxTesseractOcr';
import {
  isNativeOcrSupportedImagePath,
  isNativeOcrSupportedPlatform,
  ocrPdfPagesWithNativeOcr,
  probePlatformNativeOcrCapability,
  resetNativeOcrCapabilityCacheForTest,
  resolveNativeOcrVia,
  runNativeOcr,
} from '../main/research/nativeOcr';
import {
  PARSE_VIA_LABELS,
  createParseDocumentHandler,
} from '../main/ipc/toolHandlers/parseDocumentHandlers';
import { rmBestEffort } from './rmBestEffort';

const { getDb, warn, info } = vi.hoisted(() => ({
  getDb: vi.fn(() => ({ prepare: () => ({ all: () => [] }) })),
  warn: vi.fn(),
  info: vi.fn(),
}));

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => false),
    encryptString: vi.fn(),
    decryptString: vi.fn(),
  },
  session: { defaultSession: { setProxy: vi.fn().mockResolvedValue(undefined) } },
  net: { fetch: vi.fn() },
}));
vi.mock('../main/db/index', () => ({ getDb }));
vi.mock('../main/db/projectRepository', () => ({ getProjectById: vi.fn(), getProject: vi.fn() }));
vi.mock('../main/logger', () => ({ getLogger: () => ({ warn, info }) }));
vi.mock('../main/research/documentParseService', () => ({
  readRetainedDocumentPdf: vi.fn(async () => undefined),
}));
vi.mock('../main/research/docParserConfigV2', () => ({
  readDocParserV2View: () => ({ mode: 'local' }),
  readDocParserConfig: () => ({}),
}));

function makeFakeChildProcess(pid: number): {
  child: ChildProcess;
  stdout: EventEmitter;
  stderr: EventEmitter;
  emitExit: (code: number | null) => void;
} {
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  const proc = Object.assign(new EventEmitter(), {
    pid,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    stdout,
    stderr,
  });
  return {
    child: proc as unknown as ChildProcess,
    stdout,
    stderr,
    emitExit(code: number | null) {
      proc.exitCode = code;
      proc.emit('close', code, null);
    },
  };
}

describe('Linux Tesseract offline OCR & 3-platform native OCR facade', () => {
  let tempDir: string;

  beforeEach(() => {
    vi.clearAllMocks();
    resetNativeOcrCapabilityCacheForTest();
    tempDir = mkdtempSync(path.join(os.tmpdir(), 'closure-linux-ocr-'));
  });

  afterEach(() => {
    resetNativeOcrCapabilityCacheForTest();
    rmBestEffort(tempDir);
  });

  it('parses tesseract --list-langs output and normalizes CJK spacing cleanly', () => {
    const raw = [
      'List of available languages in "/usr/share/tesseract-ocr/5/tessdata/" (3):',
      'chi_sim',
      'eng',
      'osd',
      'chi_sim',
    ].join('\n');
    expect(parseTesseractLanguagesOutput(raw)).toEqual(['chi_sim', 'eng', 'osd']);
    expect(normalizeLinuxTesseractOcrText('\uFEFF第 一 章  夜 雾\fHello World\r\n')).toBe(
      '第一章夜雾\nHello World',
    );
    expect(isLinuxOcrSupportedImagePath('/tmp/scan.png')).toBe(true);
    expect(isLinuxOcrSupportedImagePath('/tmp/scan.tiff')).toBe(true);
    expect(isLinuxOcrSupportedImagePath('/tmp/scan.heic')).toBe(false);
    expect(isLinuxOcrSupportedImagePath('/tmp/doc.pdf')).toBe(false);
    expect(LINUX_OCR_TIMEOUT_MS).toBe(15_000);
    expect(LINUX_OCR_PROBE_TIMEOUT_MS).toBe(5_000);
  });

  it('probes tesseract executable & chi_sim/eng packs with shell:false and 5s timeout', async () => {
    const missingExec = vi.fn();
    const missing = await probeLinuxTesseractCapability({
      platform: 'linux',
      skipEnvHydration: true,
      env: { PATH: '/usr/bin:/bin' },
      isExecutableFile: () => false,
      execFileFn: missingExec,
    });
    expect(missing).toEqual({
      status: 'missing_engine',
      backend: 'linux-tesseract',
      platform: 'linux',
      availableLanguages: [],
      missingLanguages: ['chi_sim', 'eng'],
      installHint: 'sudo apt install tesseract-ocr tesseract-ocr-chi-sim',
    });
    expect(missingExec).not.toHaveBeenCalled();

    const missingLangExec = vi.fn(async (_file, _args, _opts) => ({
      stdout: 'List of available languages (2):\neng\nosd\n',
      stderr: '',
    }));
    const missingLang = await probeLinuxTesseractCapability({
      platform: 'linux',
      skipEnvHydration: true,
      env: { PATH: '/usr/local/bin:/usr/bin' },
      isExecutableFile: (p) => p === '/usr/local/bin/tesseract',
      execFileFn: missingLangExec,
    });
    expect(missingLang).toEqual({
      status: 'missing_lang_pack',
      backend: 'linux-tesseract',
      platform: 'linux',
      availableLanguages: ['eng', 'osd'],
      missingLanguages: ['chi_sim'],
      installHint: 'sudo apt install tesseract-ocr-chi-sim',
    });
    expect(missingLangExec).toHaveBeenCalledWith(
      '/usr/local/bin/tesseract',
      ['--list-langs'],
      expect.objectContaining({ shell: false, timeout: 5_000 }),
    );

    const readyExec = vi.fn(async () => ({
      stdout: '',
      stderr: 'List of available languages in "/usr/share/tessdata/" (2):\nchi_sim\neng\n',
    }));
    const ready = await probeLinuxTesseractCapability({
      platform: 'linux',
      skipEnvHydration: true,
      env: { PATH: '/usr/bin' },
      isExecutableFile: (p) => p === '/usr/bin/tesseract',
      execFileFn: readyExec,
    });
    expect(ready).toEqual({
      status: 'ready',
      backend: 'linux-tesseract',
      platform: 'linux',
      availableLanguages: ['chi_sim', 'eng'],
    });

    const syncFromStderr = probeLinuxTesseractCapabilitySync({
      platform: 'linux',
      env: { PATH: '/usr/bin' },
      isExecutableFile: (p) => p === '/usr/bin/tesseract',
      spawnSyncFn: (_file, args, opts) => {
        expect(args).toEqual(['--list-langs']);
        expect(opts.shell).toBe(false);
        return {
          status: 0,
          stdout: '',
          stderr: 'List of available languages (2):\nchi_sim\neng\n',
        };
      },
    });
    expect(syncFromStderr).toEqual({
      status: 'ready',
      backend: 'linux-tesseract',
      platform: 'linux',
      availableLanguages: ['chi_sim', 'eng'],
    });
  });

  it('finds tesseract via hydrated PATH and runs OCR without shell interpolation', async () => {
    const found = findLinuxTesseractExecutable({
      env: { PATH: '/opt/custom/bin:/usr/bin' },
      isExecutableFile: (p) => p === '/opt/custom/bin/tesseract',
    });
    expect(found.executablePath).toBe('/opt/custom/bin/tesseract');

    const evilPath = `/home/alice/scan'; rm -rf /; $(whoami).png`;
    const execFileFn = vi.fn(async (_file, _args, _opts) => ({
      stdout: '第 一 章 黎 明\nChapter 1 Dawn\n',
      stderr: '',
    }));
    const text = await runLinuxTesseractOcr(evilPath, {
      platform: 'linux',
      skipEnvHydration: true,
      env: { PATH: '/usr/bin' },
      isExecutableFile: (p) => p === '/usr/bin/tesseract',
      fileExists: () => true,
      execFileFn,
    });

    expect(text).toBe('第一章黎明\nChapter 1 Dawn');
    expect(execFileFn).toHaveBeenCalledTimes(1);
    const [bin, args, opts] = execFileFn.mock.calls[0]!;
    expect(bin).toBe('/usr/bin/tesseract');
    expect(args).toEqual([evilPath, 'stdout', '-l', 'chi_sim+eng']);
    expect(opts.shell).toBe(false);
    expect(opts.timeout).toBe(15_000);
  });

  it('spawns detached tesseract tracked in activeChildGroups, handles split UTF-8 chunks, and kills process tree on timeout', async () => {
    const pidOk = 51201;
    const fakeOk = makeFakeChildProcess(pidOk);
    const fullBytes = Buffer.from('春 眠 不 觉 晓\nSpring Dawn\n', 'utf8');
    const splitAt = fullBytes.indexOf(Buffer.from('春', 'utf8')) + 1;

    const spawnOk = vi.fn(
      (file: string, args: readonly string[], opts: Record<string, unknown>) => {
        expect(file).toBe('/usr/bin/tesseract');
        expect(args).toEqual(['/tmp/cjk.png', 'stdout', '-l', 'chi_sim+eng']);
        expect(opts.detached).toBe(true);
        expect(opts.shell).toBe(false);
        queueMicrotask(() => {
          fakeOk.stdout.emit('data', fullBytes.subarray(0, splitAt));
          fakeOk.stdout.emit('data', fullBytes.subarray(splitAt, splitAt + 2));
          fakeOk.stdout.emit('data', fullBytes.subarray(splitAt + 2));
          fakeOk.emitExit(0);
        });
        return fakeOk.child;
      },
    ) as unknown as typeof import('node:child_process').spawn;

    const text = await runLinuxTesseractOcr('/tmp/cjk.png', {
      platform: 'linux',
      skipEnvHydration: true,
      env: { PATH: '/usr/bin' },
      isExecutableFile: (p) => p === '/usr/bin/tesseract',
      fileExists: () => true,
      spawnFn: spawnOk,
    });
    expect(text).toBe('春眠不觉晓\nSpring Dawn');
    expect(text).not.toContain('\uFFFD');
    expect(activeChildGroups.list().some((e) => e.pid === pidOk)).toBe(false);

    const pidSlow = 51202;
    const fakeSlow = makeFakeChildProcess(pidSlow);
    const terminateTreeFn = vi.fn(async () => {
      fakeSlow.emitExit(null);
    });
    let observedTracked = false;
    const spawnSlow = vi.fn(() => {
      queueMicrotask(() => {
        observedTracked = activeChildGroups
          .list()
          .some((e) => e.pid === pidSlow && e.label === 'linux-tesseract-ocr');
      });
      return fakeSlow.child;
    }) as unknown as typeof import('node:child_process').spawn;

    const timedOut = await runLinuxTesseractOcr('/tmp/slow.png', {
      platform: 'linux',
      timeoutMs: 120,
      skipEnvHydration: true,
      env: { PATH: '/usr/bin' },
      isExecutableFile: (p) => p === '/usr/bin/tesseract',
      fileExists: () => true,
      spawnFn: spawnSlow,
      terminateTreeFn,
    });
    expect(timedOut).toBeNull();
    expect(observedTracked).toBe(true);
    expect(terminateTreeFn).toHaveBeenCalledWith(pidSlow);
    expect(activeChildGroups.list().some((e) => e.pid === pidSlow)).toBe(false);
  });

  it('cleans up temp file in runLinuxTesseractOcrBuffer and gates non-linux platforms', async () => {
    let seenPath = '';
    const execFileFn = vi.fn(async (_bin: string, args: readonly string[]) => {
      seenPath = args[0]!;
      expect(existsSync(seenPath)).toBe(true);
      return { stdout: 'Buffer OCR Text', stderr: '' };
    });

    const out = await runLinuxTesseractOcrBuffer(Buffer.from([0x89, 0x50, 0x4e, 0x47]), '.png', {
      platform: 'linux',
      skipEnvHydration: true,
      env: { PATH: '/usr/bin' },
      isExecutableFile: (p) => p === '/usr/bin/tesseract',
      execFileFn,
    });
    expect(out).toBe('Buffer OCR Text');
    expect(seenPath).toMatch(/closure-linux-ocr-.*\.png$/);
    expect(existsSync(seenPath)).toBe(false);

    const nonLinuxExec = vi.fn();
    expect(
      await runLinuxTesseractOcr('/tmp/a.png', {
        platform: 'win32',
        fileExists: () => true,
        execFileFn: nonLinuxExec,
      }),
    ).toBeNull();
    expect(
      await runLinuxTesseractOcr('/tmp/a.png', {
        platform: 'darwin',
        fileExists: () => true,
        execFileFn: nonLinuxExec,
      }),
    ).toBeNull();
    expect(nonLinuxExec).not.toHaveBeenCalled();
  });

  it('probes native OCR capability across win32, darwin, linux, and unsupported platforms', async () => {
    const winReady = await probePlatformNativeOcrCapability({
      platform: 'win32',
      windowsExecFileFn: async () => ({ stdout: 'zh-Hans-CN\nen-US\n', stderr: '' }),
    });
    expect(winReady).toEqual({
      status: 'ready',
      backend: 'windows-winrt',
      platform: 'win32',
      availableLanguages: ['zh-Hans-CN', 'en-US'],
    });

    const winNoLang = await probePlatformNativeOcrCapability({
      platform: 'win32',
      windowsExecFileFn: async () => ({ stdout: '  \n', stderr: '' }),
    });
    expect(winNoLang.status).toBe('missing_lang_pack');
    expect(winNoLang.backend).toBe('windows-winrt');

    const macReady = await probePlatformNativeOcrCapability({
      platform: 'darwin',
      fileExists: () => true,
      macosExecFileFn: async () => ({ stdout: 'ok\n', stderr: '' }),
    });
    expect(macReady).toMatchObject({
      status: 'ready',
      backend: 'macos-vision',
      platform: 'darwin',
    });

    const macMissing = await probePlatformNativeOcrCapability({
      platform: 'darwin',
      fileExists: () => false,
    });
    expect(macMissing).toEqual({
      status: 'missing_engine',
      backend: 'macos-vision',
      platform: 'darwin',
    });

    const linuxMissingLang = await probePlatformNativeOcrCapability({
      platform: 'linux',
      linuxOptions: {
        skipEnvHydration: true,
        env: { PATH: '/usr/bin' },
        isExecutableFile: (p) => p === '/usr/bin/tesseract',
        execFileFn: async () => ({ stdout: 'List of available languages (1):\neng\n', stderr: '' }),
      },
    });
    expect(linuxMissingLang).toMatchObject({
      status: 'missing_lang_pack',
      backend: 'linux-tesseract',
      platform: 'linux',
      missingLanguages: ['chi_sim'],
    });

    const other = await probePlatformNativeOcrCapability({ platform: 'freebsd' });
    expect(other).toEqual({
      status: 'unsupported',
      backend: 'none',
      platform: 'freebsd',
    });
  });

  it('routes linux images and scanned PDFs through nativeOcr and parseDocumentHandlers as builtin-linux-ocr', async () => {
    expect(isNativeOcrSupportedPlatform('linux')).toBe(true);
    expect(resolveNativeOcrVia('linux')).toBe('builtin-linux-ocr');
    expect(isNativeOcrSupportedImagePath('/tmp/a.png', 'linux')).toBe(true);
    expect(isNativeOcrSupportedImagePath('/tmp/a.heic', 'linux')).toBe(false);

    const linuxExec = vi.fn(async () => ({ stdout: 'Linux Native Line', stderr: '' }));
    expect(
      await runNativeOcr('/tmp/page.png', {
        platform: 'linux',
        fileExists: () => true,
        linuxOptions: {
          skipEnvHydration: true,
          env: { PATH: '/usr/bin' },
          isExecutableFile: (p) => p === '/usr/bin/tesseract',
          execFileFn: linuxExec,
        },
      }),
    ).toBe('Linux Native Line');

    const pdfOcr = await ocrPdfPagesWithNativeOcr(Buffer.from('%PDF-1.4-fake'), {
      platform: 'linux',
      renderPages: async () => [{ bytes: Buffer.from('img-1'), ext: '.png' }],
      ocrBufferFn: async (bytes) => `OCR:${Buffer.from(bytes).toString('utf8')}`,
    });
    expect(pdfOcr).toEqual({
      text: 'OCR:img-1',
      pagesRecognized: 1,
      imagesInspected: 1,
      pagesProcessed: 1,
    });

    writeFileSync(
      path.join(tempDir, 'scan.png'),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );
    writeFileSync(path.join(tempDir, 'scan.pdf'), Buffer.from('%PDF-1.4-scanned'));

    const handler = createParseDocumentHandler({
      platform: 'linux',
      parseMineruPdf: async () => ({
        ok: false,
        reason: 'parse-failed',
        kind: 'pdf',
        error: 'local-runtime-not-installed',
      }),
      extractPdf: async () => ({
        text: '',
        pageTexts: [''],
        pages: 2,
        totalChars: 0,
        avgCharsPerPage: 0,
        scannedPages: [1, 2],
        isScannedCandidate: true,
      }),
      ocrPdf: async (_buf, opts) => {
        expect(opts?.platform).toBe('linux');
        return { text: 'Linux Tesseract 扫描页文字', pagesRecognized: 2, imagesInspected: 2 };
      },
      ocrImage: async (_file, opts) => {
        expect(opts?.platform).toBe('linux');
        return 'Linux Tesseract 图片文字';
      },
    });

    const imgRes = await handler({
      params: { filePath: 'scan.png' },
      projectDir: tempDir,
      sessionId: 's-linux',
      abort: new AbortController().signal,
    });
    expect(imgRes.metadata).toMatchObject({ via: 'builtin-linux-ocr', kind: 'image' });
    expect(imgRes.output).toContain('Linux Tesseract 图片文字');
    expect(imgRes.output).toContain(PARSE_VIA_LABELS['builtin-linux-ocr']);

    const pdfRes = await handler({
      params: { filePath: 'scan.pdf' },
      projectDir: tempDir,
      sessionId: 's-linux',
      abort: new AbortController().signal,
    });
    expect(pdfRes.metadata).toMatchObject({ via: 'builtin-linux-ocr', kind: 'pdf', pages: 2 });
    expect(pdfRes.output).toContain('Linux Tesseract 扫描页文字');
    expect(pdfRes.output).toContain('Linux Tesseract 离线 OCR');
  });
});
