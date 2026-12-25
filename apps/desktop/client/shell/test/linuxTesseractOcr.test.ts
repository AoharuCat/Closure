import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  normalizeLinuxTesseractOcrText,
  parseTesseractLanguagesOutput,
  probeLinuxTesseractCapability,
  runLinuxTesseractOcr,
} from '@closure/shell-core/platform/adapter/linux/vulkanAndOcr';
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

describe('Linux Tesseract offline OCR & native OCR facade', () => {
  it('parses tesseract --list-langs output and normalizes CJK spacing', () => {
    const langs = parseTesseractLanguagesOutput(
      'List of available languages in "/usr/share/tessdata/" (2):\nchi_sim\neng\n',
    );
    expect(langs).toEqual(['chi_sim', 'eng']);
    expect(normalizeLinuxTesseractOcrText('\uFEFF第 一 章\fHello  World\n')).toBe(
      '第一章\nHello  World',
    );
  });

  it('probes missing engine, missing lang pack, and ready states via injected deps', async () => {
    const missing = await probeLinuxTesseractCapability(
      {},
      { env: { PATH: '/usr/bin' }, isExecutableFileFn: async () => false },
    );
    expect(missing.status).toBe('missing_engine');
    expect(missing.backend).toBe('linux-tesseract');

    const missingLang = await probeLinuxTesseractCapability(
      {},
      {
        env: { PATH: '/usr/bin' },
        isExecutableFileFn: async (p) => p === '/usr/bin/tesseract',
        execFileFn: async () => ({
          stdout: 'List of available languages (1):\neng\n',
          stderr: '',
        }),
      },
    );
    expect(missingLang.status).toBe('missing_lang_pack');
    expect(missingLang.missingLanguages).toEqual(['chi_sim']);

    const ready = await probeLinuxTesseractCapability(
      {},
      {
        env: { PATH: '/usr/bin' },
        isExecutableFileFn: async (p) => p === '/usr/bin/tesseract',
        execFileFn: async () => ({
          stdout: 'List of available languages (2):\nchi_sim\neng\n',
          stderr: '',
        }),
      },
    );
    expect(ready.status).toBe('ready');
    expect(ready.availableLanguages).toEqual(['chi_sim', 'eng']);
  });

  it('runs tesseract OCR via adapter and routes PDF OCR through nativeOcr facade', async () => {
    const execFileFn = vi.fn(async () => ({ stdout: '第 一 章 测试\n', stderr: '' }));
    const text = await runLinuxTesseractOcr(
      '/tmp/scan.png',
      { languages: 'chi_sim+eng' },
      {
        env: { PATH: '/usr/bin' },
        fileExistsFn: async () => true,
        isExecutableFileFn: async (p) => p === '/usr/bin/tesseract',
        execFileFn,
      },
    );
    expect(text).toBe('第一章测试');
    expect(execFileFn).toHaveBeenCalledTimes(1);

    expect(isNativeOcrSupportedPlatform('linux')).toBe(true);
    expect(resolveNativeOcrVia('linux')).toBe('builtin-linux-ocr');
    expect(isNativeOcrSupportedImagePath('/tmp/a.png', 'linux')).toBe(true);
    expect(isNativeOcrSupportedImagePath('/tmp/a.heic', 'linux')).toBe(false);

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
  });
});
