import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MACOS_OSASCRIPT_BIN,
  parseDarwinVisionOcrOutput,
  probeDarwinVisionOcrCapability,
  runDarwinVisionOcr,
} from '@closure/shell-core/platform/adapter/darwin/visionAndMetal';
import {
  isNativeOcrSupportedImagePath,
  isNativeOcrSupportedPlatform,
  ocrPdfPagesWithNativeOcr,
  resetNativeOcrCapabilityCacheForTest,
  resolveNativeOcrVia,
} from '@closure/media-research/research/nativeOcr';

afterEach(() => {
  resetNativeOcrCapabilityCacheForTest();
});

describe('macOS Apple Vision JXA offline OCR (darwin mocked)', () => {
  it('parses JSON array, { lines }, { text }, and plain text Vision outputs', () => {
    expect(parseDarwinVisionOcrOutput(JSON.stringify({ lines: ['第一行', '第二行'] }))).toBe(
      '第一行\n第二行',
    );
    expect(parseDarwinVisionOcrOutput(JSON.stringify(['A', 'B']))).toBe('A\nB');
    expect(parseDarwinVisionOcrOutput(JSON.stringify({ text: 'Line1\r\nLine2' }))).toBe(
      'Line1\nLine2',
    );
    expect(parseDarwinVisionOcrOutput('  \n')).toBeNull();
  });

  it('probes osascript availability and executes Vision JXA via injected execFileFn', async () => {
    const missing = await probeDarwinVisionOcrCapability({}, { fileExistsFn: async () => false });
    expect(missing).toEqual({
      status: 'missing_engine',
      backend: 'macos-vision',
      platform: 'darwin',
    });

    const ready = await probeDarwinVisionOcrCapability(
      {},
      {
        fileExistsFn: async (p) => p === MACOS_OSASCRIPT_BIN,
        execFileFn: async () => ({ stdout: 'ok\n', stderr: '' }),
      },
    );
    expect(ready.status).toBe('ready');
    expect(ready.backend).toBe('macos-vision');

    const execFileFn = vi.fn(async () => ({
      stdout: JSON.stringify({ lines: ['macOS Vision Line'] }),
      stderr: '',
    }));
    expect(
      await runDarwinVisionOcr(
        '/tmp/scan.heic',
        {},
        { fileExistsFn: async () => true, execFileFn },
      ),
    ).toBe('macOS Vision Line');
    expect(execFileFn).toHaveBeenCalledTimes(1);
  });

  it('routes darwin image extensions and PDF OCR cleanly via nativeOcr facade', async () => {
    expect(isNativeOcrSupportedPlatform('darwin')).toBe(true);
    expect(resolveNativeOcrVia('darwin')).toBe('builtin-macos-ocr');
    expect(isNativeOcrSupportedImagePath('/tmp/scan.heic', 'darwin')).toBe(true);
    expect(isNativeOcrSupportedImagePath('/tmp/scan.heic', 'win32')).toBe(false);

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
});
