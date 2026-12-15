import { EventEmitter } from 'node:events';
import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activeChildGroups } from '../main/platform/activeChildGroups';
import {
  MACOS_OCR_TIMEOUT_MS,
  MACOS_OSASCRIPT_EXECUTABLE,
  MACOS_VISION_OCR_ARGS,
  MACOS_VISION_OCR_JXA_SCRIPT,
  isMacosOcrSupportedImagePath,
  parseMacosVisionOcrOutput,
  runMacosVisionOcr,
} from '../main/research/macosVisionOcr';
import {
  isNativeOcrSupportedImagePath,
  isNativeOcrSupportedPlatform,
  ocrPdfPagesWithNativeOcr,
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

describe('macOS Apple Vision JXA offline OCR (darwin mocked)', () => {
  let tempDir: string;

  beforeEach(() => {
    vi.clearAllMocks();
    tempDir = mkdtempSync(path.join(os.tmpdir(), 'closure-macos-ocr-'));
  });

  afterEach(() => {
    rmBestEffort(tempDir);
  });

  it('uses /usr/bin/osascript -l JavaScript without ever invoking /usr/bin/swift', () => {
    expect(MACOS_OSASCRIPT_EXECUTABLE).toBe('/usr/bin/osascript');
    expect(MACOS_VISION_OCR_ARGS.slice(0, 3)).toEqual(['-l', 'JavaScript', '-e']);
    expect(MACOS_VISION_OCR_JXA_SCRIPT).toContain("ObjC.import('Vision')");
    expect(MACOS_VISION_OCR_JXA_SCRIPT).toContain("ObjC.import('AppKit')");
    expect(MACOS_VISION_OCR_JXA_SCRIPT).toContain('VNRecognizeTextRequest');
    expect(MACOS_VISION_OCR_JXA_SCRIPT).toContain('CLOSURE_OCR_IMAGE_PATH');
    expect(MACOS_VISION_OCR_JXA_SCRIPT).toContain('handler.isNil()');
    expect(MACOS_VISION_OCR_JXA_SCRIPT).toContain('vision-handler-nil');
    expect(MACOS_VISION_OCR_JXA_SCRIPT).toContain('vision-handler-error');
    expect(MACOS_VISION_OCR_JXA_SCRIPT).not.toMatch(/\/usr\/bin\/swift/i);
    expect(MACOS_OCR_TIMEOUT_MS).toBe(15_000);
  });

  it('decodes multi-byte CJK UTF-8 JSON split mid-character across stdout chunks without corruption', async () => {
    const pid = 48124;
    const fake = makeFakeChildProcess(pid);
    const fullBytes = Buffer.from(
      JSON.stringify({ lines: ['春眠不觉晓', '日本語テスト', '한국어 테스트'] }),
      'utf8',
    );
    // Split right inside the 3-byte UTF-8 sequence of a CJK character so naive per-chunk toString('utf8') would emit U+FFFD.
    const splitAt = fullBytes.indexOf(Buffer.from('春', 'utf8')) + 1;
    expect(splitAt).toBeGreaterThan(0);

    const spawnFn = vi.fn(() => {
      queueMicrotask(() => {
        fake.stdout.emit('data', fullBytes.subarray(0, splitAt));
        fake.stdout.emit('data', fullBytes.subarray(splitAt, splitAt + 2));
        fake.stdout.emit('data', fullBytes.subarray(splitAt + 2));
        fake.emitExit(0);
      });
      return fake.child;
    }) as unknown as typeof import('node:child_process').spawn;

    const text = await runMacosVisionOcr('/tmp/cjk-split.png', {
      platform: 'darwin',
      fileExists: () => true,
      spawnFn,
    });

    expect(text).toBe('春眠不觉晓\n日本語テスト\n한국어 테스트');
    expect(text).not.toContain('\uFFFD');
    expect(activeChildGroups.list().some((e) => e.pid === pid)).toBe(false);
  });

  it('passes image path strictly via CLOSURE_OCR_IMAGE_PATH env and never interpolates into script/args', async () => {
    const evilPath = `/Users/alice/Downloads/scan'; rm -rf /; $(whoami).png`;
    const execFileFn = vi.fn(async (_file, _args, _opts) => ({
      stdout: JSON.stringify({
        lines: ['第一章：夜雾', '  Chapter 1: Night Fog  ', '日本語テスト', '한국어 테스트'],
      }),
      stderr: '',
    }));

    const text = await runMacosVisionOcr(evilPath, {
      platform: 'darwin',
      fileExists: () => true,
      execFileFn,
    });

    expect(text).toBe('第一章：夜雾\nChapter 1: Night Fog\n日本語テスト\n한국어 테스트');
    expect(execFileFn).toHaveBeenCalledTimes(1);
    const [file, args, opts] = execFileFn.mock.calls[0]!;
    expect(file).toBe('/usr/bin/osascript');
    expect(args).toEqual(MACOS_VISION_OCR_ARGS);
    expect(args.join(' ')).not.toContain('rm -rf');
    expect(args.join(' ')).not.toContain('whoami');
    expect(opts.env.CLOSURE_OCR_IMAGE_PATH).toBe(evilPath);
  });

  it('parses multiline JSON lines, string arrays, and degrades empty output to null', () => {
    expect(parseMacosVisionOcrOutput('\uFEFF{"lines":["  Line 1  ","","Line 2\\r\\n"]}')).toBe(
      'Line 1\nLine 2',
    );
    expect(parseMacosVisionOcrOutput('["Alpha", "  ", "Beta"]')).toBe('Alpha\nBeta');
    expect(parseMacosVisionOcrOutput('{"lines":[]}')).toBeNull();
    expect(parseMacosVisionOcrOutput('   \n  ')).toBeNull();
    expect(isMacosOcrSupportedImagePath('/tmp/a.heic')).toBe(true);
    expect(isMacosOcrSupportedImagePath('/tmp/a.png')).toBe(true);
    expect(isMacosOcrSupportedImagePath('/tmp/a.txt')).toBe(false);
  });

  it('spawns detached osascript tracked in activeChildGroups and kills process group on timeout', async () => {
    const pid = 48123;
    const fake = makeFakeChildProcess(pid);
    const terminateTreeFn = vi.fn(async () => {
      fake.emitExit(null);
    });
    let observedTrackedDuringRun = false;

    const spawnFn = vi.fn(
      (file: string, _args: readonly string[], opts: Record<string, unknown>) => {
        expect(file).toBe('/usr/bin/osascript');
        expect(opts.detached).toBe(true);
        expect(opts.shell).toBe(false);
        queueMicrotask(() => {
          observedTrackedDuringRun = activeChildGroups
            .list()
            .some((e) => e.pid === pid && e.label === 'macos-vision-ocr');
        });
        return fake.child;
      },
    ) as unknown as typeof import('node:child_process').spawn;

    const result = await runMacosVisionOcr('/tmp/slow-scan.png', {
      platform: 'darwin',
      timeoutMs: 120,
      fileExists: () => true,
      spawnFn,
      terminateTreeFn,
    });

    expect(result).toBeNull();
    expect(observedTrackedDuringRun).toBe(true);
    expect(terminateTreeFn).toHaveBeenCalledWith(pid);
    expect(activeChildGroups.list().some((e) => e.pid === pid)).toBe(false);
  });

  it('returns null without spawning on non-darwin platforms and routes correctly via nativeOcr', async () => {
    const execFileFn = vi.fn();
    expect(
      await runMacosVisionOcr('/tmp/a.png', {
        platform: 'win32',
        fileExists: () => true,
        execFileFn,
      }),
    ).toBeNull();
    expect(
      await runMacosVisionOcr('/tmp/a.png', {
        platform: 'linux',
        fileExists: () => true,
        execFileFn,
      }),
    ).toBeNull();
    expect(execFileFn).not.toHaveBeenCalled();

    expect(isNativeOcrSupportedPlatform('darwin')).toBe(true);
    expect(isNativeOcrSupportedPlatform('win32')).toBe(true);
    expect(isNativeOcrSupportedPlatform('linux')).toBe(true);
    expect(isNativeOcrSupportedPlatform('freebsd')).toBe(false);
    expect(resolveNativeOcrVia('darwin')).toBe('builtin-macos-ocr');
    expect(resolveNativeOcrVia('win32')).toBe('builtin-win-ocr');
    expect(resolveNativeOcrVia('linux')).toBe('builtin-linux-ocr');
    expect(isNativeOcrSupportedImagePath('/tmp/scan.heic', 'darwin')).toBe(true);
    expect(isNativeOcrSupportedImagePath('/tmp/scan.heic', 'win32')).toBe(false);

    const macExec = vi.fn(async () => ({
      stdout: JSON.stringify({ lines: ['macOS Vision Line'] }),
      stderr: '',
    }));
    const winExec = vi.fn(async () => ({ stdout: 'Windows WinRT Line', stderr: '' }));

    expect(
      await runNativeOcr('/tmp/page.png', {
        platform: 'darwin',
        fileExists: () => true,
        macosOptions: { execFileFn: macExec },
        windowsOptions: { execFileFn: winExec },
      }),
    ).toBe('macOS Vision Line');
    expect(macExec).toHaveBeenCalledTimes(1);
    expect(winExec).not.toHaveBeenCalled();

    expect(
      await runNativeOcr('C:\\tmp\\page.png', {
        platform: 'win32',
        fileExists: () => true,
        macosOptions: { execFileFn: macExec },
        windowsOptions: { execFileFn: winExec },
      }),
    ).toBe('Windows WinRT Line');
    expect(winExec).toHaveBeenCalledTimes(1);

    const pdfOcr = await ocrPdfPagesWithNativeOcr(Buffer.from('%PDF-1.4-fake'), {
      platform: 'darwin',
      renderPages: async () => [
        { bytes: Buffer.from('img-1'), ext: '.png' },
        { bytes: Buffer.from('img-2'), ext: '.png' },
      ],
      ocrBufferFn: async (bytes) => `OCR:${Buffer.from(bytes).toString('utf8')}`,
    });
    expect(pdfOcr).toEqual({
      text: '## 第 1 页\n\nOCR:img-1\n\n## 第 2 页\n\nOCR:img-2',
      pagesRecognized: 2,
      imagesInspected: 2,
      pagesProcessed: 2,
    });
  });

  it('wires builtin-macos-ocr into parseDocumentHandlers for images and scanned PDFs on darwin', async () => {
    writeFileSync(
      path.join(tempDir, 'scan.png'),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );
    writeFileSync(path.join(tempDir, 'scan.pdf'), Buffer.from('%PDF-1.4-scanned'));

    const handler = createParseDocumentHandler({
      platform: 'darwin',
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
        expect(opts?.platform).toBe('darwin');
        return { text: 'Apple Vision 扫描页文字', pagesRecognized: 2, imagesInspected: 2 };
      },
      ocrImage: async (_file, opts) => {
        expect(opts?.platform).toBe('darwin');
        return 'Apple Vision 图片文字';
      },
    });

    const imgRes = await handler({
      params: { filePath: 'scan.png' },
      projectDir: tempDir,
      sessionId: 's-mac',
      abort: new AbortController().signal,
    });
    expect(imgRes.metadata).toMatchObject({ via: 'builtin-macos-ocr', kind: 'image' });
    expect(imgRes.output).toContain('Apple Vision 图片文字');
    expect(imgRes.output).toContain(PARSE_VIA_LABELS['builtin-macos-ocr']);

    const pdfRes = await handler({
      params: { filePath: 'scan.pdf' },
      projectDir: tempDir,
      sessionId: 's-mac',
      abort: new AbortController().signal,
    });
    expect(pdfRes.metadata).toMatchObject({ via: 'builtin-macos-ocr', kind: 'pdf', pages: 2 });
    expect(pdfRes.output).toContain('Apple Vision 扫描页文字');
    expect(pdfRes.output).toContain('macOS Apple Vision 离线 OCR');
  });
});
