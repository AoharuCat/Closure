import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { optionalLocalVisualToolStatusSchema } from '@closure/shared-contracts';
import {
  buildAllowedOffscreenFileUrls,
  buildCoverCompositeHtml,
  isAllowedOffscreenRenderRequestUrl,
  renderHtmlViaOffscreenWindow,
  resolveCanonicalTempDir,
} from '../main/imageStudio/visualCoverAndPosterRenderer';
import {
  OPTIONAL_LOCAL_VISUAL_TOOL_PLATFORM_MATRIX,
  OptionalLocalVisualToolManager,
  VisualPipelineError,
  resolveOptionalVisualToolPlatformSpec,
} from '@closure/media-research/imageStudio/optionalLocalVisualTools';
import { encodeRawPixelsToPng } from '@closure/media-research/imageStudio/visualPixelCodec';
import {
  buildDocxVisualPackage,
  buildEpub3ManuscriptBuffer,
  resolveManuscriptVisualBundle,
} from '@closure/media-research/fs/manuscriptExportVisuals';
import { writeImageToClipboardBestEffort } from '@closure/media-research/research/visionAnalysis';
import { rmBestEffort } from './rmBestEffort';

const SAMPLE_PNG = encodeRawPixelsToPng(Buffer.alloc(16 * 16 * 3, 120), 16, 16, 2);

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

async function buildZipBuffer(files: Record<string, Buffer>): Promise<Buffer<ArrayBuffer>> {
  const zip = new JSZip();
  for (const [name, content] of Object.entries(files)) {
    zip.file(name, content);
  }
  const bytes = await zip.generateAsync({ type: 'uint8array' });
  const copy = Buffer.allocUnsafe(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

describe('macOS offscreen cover/poster /private/var realpathSync, font stack, optional visual tools & vision clipboard', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmBestEffort(tempDirs.pop()!);
    }
  });

  it('resolves /var/folders -> /private/var/folders and allows dual-path + NFC file:// URLs in onBeforeRequest', async () => {
    const rawVarDir = '/var/folders/ab/cdef0123456789/T/closure-visual-render-xyz';
    const privateVarDir = '/private/var/folders/ab/cdef0123456789/T/closure-visual-render-xyz';

    expect(resolveCanonicalTempDir(rawVarDir, () => privateVarDir)).toBe(privateVarDir);

    const allowed = buildAllowedOffscreenFileUrls(
      `${rawVarDir}/render.html`,
      `${privateVarDir}/render.html`,
    );
    expect(isAllowedOffscreenRenderRequestUrl(`file://${rawVarDir}/render.html`, allowed)).toBe(
      true,
    );
    expect(isAllowedOffscreenRenderRequestUrl(`file://${privateVarDir}/render.html`, allowed)).toBe(
      true,
    );
    expect(isAllowedOffscreenRenderRequestUrl('data:image/png;base64,AAAA', allowed)).toBe(true);
    expect(isAllowedOffscreenRenderRequestUrl('file:///etc/passwd', allowed)).toBe(false);
    expect(isAllowedOffscreenRenderRequestUrl('https://evil.example/track.png', allowed)).toBe(
      false,
    );

    // Special URI characters (#, ?, %) in macOS temp paths are segment-encoded identically to pathToFileURL
    const specialRaw = '/var/folders/ab/dir#1?q%20test/render.html';
    const specialPriv = '/private/var/folders/ab/dir#1?q%20test/render.html';
    const specialAllowed = buildAllowedOffscreenFileUrls(specialRaw, specialPriv);
    expect(
      isAllowedOffscreenRenderRequestUrl(
        'file:///private/var/folders/ab/dir%231%3Fq%2520test/render.html',
        specialAllowed,
      ),
    ).toBe(true);
    expect(
      isAllowedOffscreenRenderRequestUrl(
        'file:///var/folders/ab/dir%231%3Fq%2520test/render.html',
        specialAllowed,
      ),
    ).toBe(true);

    // NFD vs NFC CJK filename equivalence
    const nfdDir = `/var/folders/ab/${'が'.normalize('NFD')}/closure-render`;
    const nfcPrivateDir = `/private/var/folders/ab/${'が'.normalize('NFC')}/closure-render`;
    const nfcAllowed = buildAllowedOffscreenFileUrls(
      `${nfdDir}/render.html`,
      `${nfcPrivateDir}/render.html`,
    );
    expect(
      isAllowedOffscreenRenderRequestUrl(`file://${encodeURI(nfdDir)}/render.html`, nfcAllowed),
    ).toBe(true);
    expect(
      isAllowedOffscreenRenderRequestUrl(
        `file://${encodeURI(nfcPrivateDir)}/render.html`,
        nfcAllowed,
      ),
    ).toBe(true);

    // Full offscreen render flow with mocked darwin realpathSync + onBeforeRequest verification
    const loadedPaths: string[] = [];
    const allowedChecks: boolean[] = [];
    const destroyed = vi.fn();
    const removedDirs: string[] = [];
    let beforeRequestHook:
      | ((details: { url?: string }, cb: (resp: { cancel: boolean }) => void) => void)
      | null = null;

    const png = await renderHtmlViaOffscreenWindow('<html><body>hello</body></html>', 600, 800, {
      mkdtempSync: () => rawVarDir,
      realpathSync: (p) => (p === rawVarDir ? privateVarDir : p),
      writeFileSync: () => {},
      rmSync: (dir) => removedDirs.push(dir),
      createBrowserWindow: () =>
        ({
          loadFile: async (filePath: string) => {
            loadedPaths.push(filePath);
            // Simulate Chromium firing onBeforeRequest with BOTH /private/var and /var URLs
            for (const candidateUrl of [
              `file://${privateVarDir}/render.html`,
              `file://${rawVarDir}/render.html`,
              'https://blocked.example/leak.png',
            ]) {
              let cancelled = true;
              beforeRequestHook?.({ url: candidateUrl }, (resp) => {
                cancelled = resp.cancel;
              });
              allowedChecks.push(!cancelled);
            }
          },
          isDestroyed: () => false,
          destroy: destroyed,
          webContents: {
            capturePage: async () => ({
              isEmpty: () => false,
              toPNG: () => SAMPLE_PNG,
            }),
            setWindowOpenHandler: () => {},
            on: () => {},
            session: {
              setPermissionRequestHandler: () => {},
              setPermissionCheckHandler: () => {},
              webRequest: {
                onBeforeRequest: (listener: typeof beforeRequestHook) => {
                  if (listener) beforeRequestHook = listener;
                },
              },
            },
          },
        }) as unknown as Electron.BrowserWindow,
    });

    expect(png.equals(SAMPLE_PNG)).toBe(true);
    expect(loadedPaths).toHaveLength(1);
    expect(loadedPaths[0]!.replace(/\\/g, '/')).toContain('/private/var/folders/');
    expect(allowedChecks).toEqual([true, true, false]);
    expect(destroyed).toHaveBeenCalledOnce();
    expect(removedDirs).toEqual([privateVarDir]);
  });

  it('includes macOS CJK and monospace fallback fonts in cover composite HTML', () => {
    const sansHtml = buildCoverCompositeHtml({
      width: 600,
      height: 800,
      titleText: '测试封面',
      subtitleText: '副标题',
      authorText: '作者',
      fontPreset: 'sans',
    });
    expect(sansHtml).toContain('PingFang SC');
    expect(sansHtml).toContain('Hiragino Sans GB');

    const serifHtml = buildCoverCompositeHtml({
      width: 600,
      height: 800,
      titleText: '测试封面',
      subtitleText: '',
      authorText: '作者',
      fontPreset: 'serif',
    });
    expect(serifHtml).toContain('Songti SC');
    expect(serifHtml).toContain('PingFang SC');

    const monoHtml = buildCoverCompositeHtml({
      width: 600,
      height: 800,
      titleText: 'SciFi',
      subtitleText: '',
      authorText: 'Author',
      fontPreset: 'mono',
    });
    expect(monoHtml).toContain('SF Mono');
    expect(monoHtml).toContain('Menlo');
  });

  it('enforces honest macOS optional local visual tool matrix: realesrgan checksumCalibrated=false Fail-Closed, .dylib 0o755 chmod, and waifu2x platformUnsupported', async () => {
    const toolsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'closure-opt-visual-darwin-'));
    tempDirs.push(toolsRoot);

    const realesrganMac = resolveOptionalVisualToolPlatformSpec('realesrgan_ncnn_vulkan', 'darwin');
    expect(realesrganMac.downloadUrl).toContain('realesrgan-ncnn-vulkan-20220424-macos.zip');
    expect(realesrganMac.checksumCalibrated).toBe(false);
    expect(realesrganMac.sha256).toBeNull();
    expect(realesrganMac.platformUnsupported).toBe(false);
    expect(
      OPTIONAL_LOCAL_VISUAL_TOOL_PLATFORM_MATRIX.realesrgan_ncnn_vulkan?.darwin?.checksumCalibrated,
    ).toBe(false);

    const waifuMac = resolveOptionalVisualToolPlatformSpec('waifu2x_caffe', 'darwin');
    expect(waifuMac.platformUnsupported).toBe(true);
    expect(waifuMac.downloadUrl).toBeNull();

    const manager = new OptionalLocalVisualToolManager({ platform: 'darwin' });

    // 1. waifu2x_caffe on darwin is flagged unsupported & blocks download BEFORE network
    const waifuStatus = manager.getToolStatus(toolsRoot, 'waifu2x_caffe');
    expect(waifuStatus.downloadAvailable).toBe(false);
    expect(waifuStatus.errorMessage).toContain('platformUnsupported');
    expect(optionalLocalVisualToolStatusSchema.safeParse(waifuStatus).success).toBe(true);

    const fetchSpy = vi.fn(async () => new Response(Buffer.from('never'), { status: 200 }));
    await expect(
      manager.downloadToolById('waifu2x_caffe', {
        toolsRootDir: toolsRoot,
        explicitUserConfirmed: true,
        fetchImpl: fetchSpy,
      }),
    ).rejects.toMatchObject({
      name: 'VisualPipelineError',
      code: 'VISUAL_TOOL_PLATFORM_UNSUPPORTED',
    });
    expect(fetchSpy).not.toHaveBeenCalled();

    // 2. realesrgan_ncnn_vulkan on darwin fails closed with VISUAL_TOOL_CHECKSUM_NOT_CALIBRATED when uncalibrated
    await expect(
      manager.downloadToolById('realesrgan_ncnn_vulkan', {
        toolsRootDir: toolsRoot,
        explicitUserConfirmed: true,
        fetchImpl: fetchSpy,
      }),
    ).rejects.toMatchObject({
      name: 'VisualPipelineError',
      code: 'VISUAL_TOOL_CHECKSUM_NOT_CALIBRATED',
    });
    expect(fetchSpy).not.toHaveBeenCalled();

    // 3. When override supplies verified test SHA-256, extracts macOS binary + .dylib and chmods both to 0o755
    const macZip = await buildZipBuffer({
      'realesrgan-ncnn-vulkan-20220424-macos/realesrgan-ncnn-vulkan': Buffer.from('mach-o-binary'),
      'realesrgan-ncnn-vulkan-20220424-macos/libMoltenVK.dylib': Buffer.from('mach-o-dylib'),
      'realesrgan-ncnn-vulkan-20220424-macos/models/realesrgan-x4plus.param': Buffer.from('param'),
    });
    const chmodCalls: Array<{ filePath: string; mode: number }> = [];
    const installed = await manager.downloadToolById('realesrgan_ncnn_vulkan', {
      toolsRootDir: toolsRoot,
      explicitUserConfirmed: true,
      platform: 'darwin',
      chmodSync: (filePath, mode) => {
        chmodCalls.push({ filePath: filePath.replace(/\\/g, '/'), mode });
        fs.chmodSync(filePath, mode);
      },
      trustedManifestOverride: {
        realesrgan_ncnn_vulkan: {
          version: 'v0.2.5.0',
          downloadUrl: realesrganMac.downloadUrl!,
          sha256: sha256(macZip),
        },
      },
      fetchImpl: async () => new Response(macZip, { status: 200 }),
    });

    expect(installed.installed).toBe(true);
    expect(
      chmodCalls.some((c) => c.filePath.endsWith('/realesrgan-ncnn-vulkan') && c.mode === 0o755),
    ).toBe(true);
    expect(
      chmodCalls.some((c) => c.filePath.endsWith('/libMoltenVK.dylib') && c.mode === 0o755),
    ).toBe(true);
  });

  it('copies vision images via cross-platform Electron clipboard API without Windows PowerShell', () => {
    const writtenItems: unknown[] = [];
    const okModern = writeImageToClipboardBestEffort(SAMPLE_PNG, {} as Electron.NativeImage, {
      clipboardImpl: {
        write: async (items) => {
          writtenItems.push(...items);
        },
      },
      createClipboardItem: (bytes) => ({ bytes }) as unknown as Electron.ClipboardItem,
    });
    expect(okModern).toBe(true);
    expect(writtenItems).toHaveLength(1);

    const legacyWriteImage = vi.fn();
    const fakeImg = { toPNG: () => SAMPLE_PNG } as unknown as Electron.NativeImage;
    const okLegacy = writeImageToClipboardBestEffort(SAMPLE_PNG, fakeImg, {
      clipboardImpl: { writeImage: legacyWriteImage },
    });
    expect(okLegacy).toBe(true);
    expect(legacyWriteImage).toHaveBeenCalledWith(fakeImg);

    // When both cb.write and cb.writeImage exist on mock but ClipboardItem is unavailable, cleanly falls back to writeImage
    const fallbackWriteImage = vi.fn();
    const okFallback = writeImageToClipboardBestEffort(SAMPLE_PNG, fakeImg, {
      clipboardImpl: {
        write: async () => {
          throw new Error('should-not-call-write-without-ClipboardItem');
        },
        writeImage: fallbackWriteImage,
      },
    });
    expect(okFallback).toBe(true);
    expect(fallbackWriteImage).toHaveBeenCalledWith(fakeImg);
  });

  it('embeds macOS CJK & monospace font fallback stacks in EPUB 3 stylesheet and locale-aware w:eastAsia in DOCX styles.xml', async () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'closure-export-fonts-darwin-'));
    tempDirs.push(projectDir);
    const chapters = [{ id: 'ch-1', title: '第一章 初雪', body: '正文内容。' }];
    const resolved = resolveManuscriptVisualBundle({
      projectPath: projectDir,
      chapters,
      exportScope: 'public_only',
    });

    const epub = await buildEpub3ManuscriptBuffer({
      projectPath: projectDir,
      title: '雪国手记',
      locale: 'zh-CN',
      chapters,
      resolved,
    });
    const epubZip = await JSZip.loadAsync(epub.buffer);
    const css = await epubZip.file('OEBPS/styles/manuscript.css')!.async('string');
    expect(css).toContain('Songti SC');
    expect(css).toContain('Songti TC');
    expect(css).toContain('Hiragino Mincho ProN');
    expect(css).toContain('PingFang SC');
    expect(css).toContain('"SF Mono", Menlo, Consolas, monospace');

    for (const [locale, expectedSerif, expectedSans] of [
      ['zh-CN', 'Songti SC', 'PingFang SC'],
      ['zh-TW', 'Songti TC', 'PingFang TC'],
      ['ja-JP', 'Hiragino Mincho ProN', 'Hiragino Sans'],
      ['ko-KR', 'AppleMyungjo', 'Apple SD Gothic Neo'],
    ] as const) {
      const docx = await buildDocxVisualPackage({
        projectPath: projectDir,
        title: '雪国手记',
        locale,
        chapters,
        resolved,
      });
      const docxZip = await JSZip.loadAsync(docx.buffer);
      const stylesXml = await docxZip.file('word/styles.xml')!.async('string');
      expect(stylesXml).toContain('<w:docDefaults>');
      expect(stylesXml).toContain(`w:eastAsia="${expectedSerif}"`);
      expect(stylesXml).toContain(`w:eastAsia="${expectedSans}"`);
    }
  });
});
