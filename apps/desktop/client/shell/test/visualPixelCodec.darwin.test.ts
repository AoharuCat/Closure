import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  detectImageFormatFromMagic,
  encodeRawPixelsToPng,
  transcodeImageToFormat,
} from '@closure/media-research/imageStudio/visualPixelCodec';
import {
  transcodeToPngWithNativeImage,
  transcodeToWebpViaOffscreenCanvas,
  type NativeImageModuleLike,
  type OffscreenWebpWindowLike,
} from '@closure/media-research/imageStudio/pixelTranscodeFallback';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const VALID_PNG = encodeRawPixelsToPng(
  Buffer.from([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255]),
  2,
  2,
  2,
);
const VALID_JPEG = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9,
]);
const VALID_WEBP = Buffer.concat([
  Buffer.from('RIFF', 'ascii'),
  Buffer.from([12, 0, 0, 0]),
  Buffer.from('WEBP', 'ascii'),
  Buffer.from('VP8 ', 'ascii'),
  Buffer.from([4, 0, 0, 0, 0x01, 0x02, 0x03, 0x04]),
]);

function makeFakeNativeImage(opts?: {
  empty?: boolean;
  pngOut?: Buffer;
  jpegOut?: Buffer;
  size?: { width: number; height: number };
  onResize?: (args: { width?: number; height?: number; quality?: string }) => void;
}): NativeImageModuleLike {
  const buildImg = (size: { width: number; height: number }) => ({
    isEmpty: () => opts?.empty === true,
    getSize: () => size,
    resize: (resizeOpts: {
      width?: number;
      height?: number;
      quality?: 'good' | 'better' | 'best';
    }) => {
      opts?.onResize?.(resizeOpts);
      return buildImg({
        width: resizeOpts.width ?? size.width,
        height: resizeOpts.height ?? size.height,
      });
    },
    toPNG: () => opts?.pngOut ?? VALID_PNG,
    toJPEG: () => opts?.jpegOut ?? VALID_JPEG,
  });
  return {
    createFromBuffer: () => buildImg(opts?.size ?? { width: 2, height: 2 }),
  };
}

describe('macOS no-sharp PNG/JPEG/WebP pixel transcode fallback', () => {
  it('transcodes JPEG -> PNG via Electron nativeImage with optional resize when sharp is absent', async () => {
    const resizeCalls: Array<{ width?: number; height?: number; quality?: string }> = [];
    const nativeImageImpl = makeFakeNativeImage({
      pngOut: VALID_PNG,
      onResize: (arg) => resizeCalls.push(arg),
    });

    const res = await transcodeImageToFormat(VALID_JPEG, 'png', {
      sharpImpl: null,
      width: 320,
      height: 240,
      fallbackDeps: { nativeImageImpl },
    });

    expect(detectImageFormatFromMagic(res.bytes)).toBe('png');
    expect(res.width).toBe(320);
    expect(res.height).toBe(240);
    expect(resizeCalls).toEqual([{ width: 320, height: 240, quality: 'best' }]);
  });

  it('re-encodes PNG with resize via nativeImage even when sourceFormat is already png', async () => {
    const resizeCalls: Array<{ width?: number; height?: number }> = [];
    const res = await transcodeImageToFormat(VALID_PNG, 'png', {
      sharpImpl: null,
      width: 128,
      fallbackDeps: {
        nativeImageImpl: makeFakeNativeImage({
          onResize: (arg) => resizeCalls.push(arg),
        }),
      },
    });
    expect(detectImageFormatFromMagic(res.bytes)).toBe('png');
    expect(resizeCalls).toHaveLength(1);
    expect(resizeCalls[0]?.width).toBe(128);
  });

  it('fails closed if nativeImage returns empty or non-PNG bytes', async () => {
    expect(
      transcodeToPngWithNativeImage(VALID_JPEG, {
        nativeImageImpl: makeFakeNativeImage({ empty: true }),
      }),
    ).toBeNull();
    await expect(
      transcodeImageToFormat(VALID_JPEG, 'png', {
        sharpImpl: null,
        fallbackDeps: {
          nativeImageImpl: makeFakeNativeImage({ pngOut: Buffer.from('not-a-png') }),
        },
      }),
    ).rejects.toThrow(/VISUAL_PUBLISH_TRANSCODE_UNAVAILABLE/);
  });

  it('transcodes PNG -> WebP via hardened hidden offscreen BrowserWindow Canvas, enforces request allowlist, and always destroys window', async () => {
    const createdOptions: Array<Record<string, unknown>> = [];
    let capturedBeforeRequest:
      | ((details: { url?: string }, cb: (resp: { cancel: boolean }) => void) => void)
      | null = null;
    const clearedBeforeRequest = vi.fn();
    const destroySpy = vi.fn();

    const createOffscreenWindow = (opts: Record<string, unknown>): OffscreenWebpWindowLike => {
      createdOptions.push(opts);
      return {
        loadURL: vi.fn(async () => {}),
        isDestroyed: () => false,
        destroy: destroySpy,
        webContents: {
          executeJavaScript: vi.fn(async () => ({
            dataUrl: `data:image/webp;base64,${VALID_WEBP.toString('base64')}`,
            width: 128,
            height: 64,
          })),
          setWindowOpenHandler: vi.fn(),
          on: vi.fn(),
          session: {
            setPermissionRequestHandler: vi.fn(),
            setPermissionCheckHandler: vi.fn(),
            webRequest: {
              onBeforeRequest: (listener) => {
                if (listener === null) clearedBeforeRequest();
                else capturedBeforeRequest = listener;
              },
            },
          },
        },
      };
    };

    const res = await transcodeImageToFormat(VALID_PNG, 'webp', {
      sharpImpl: null,
      quality: 86,
      width: 128,
      fallbackDeps: { createOffscreenWindow },
    });

    expect(detectImageFormatFromMagic(res.bytes)).toBe('webp');
    expect(res.width).toBe(128);
    expect(res.height).toBe(64);
    expect(createdOptions).toHaveLength(1);
    expect(createdOptions[0]?.show).toBe(false);
    expect(createdOptions[0]?.webPreferences).toMatchObject({
      offscreen: true,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
    });
    expect(destroySpy).toHaveBeenCalledOnce();
    expect(clearedBeforeRequest).toHaveBeenCalledOnce();

    // Verify request allowlist blocks external and file URLs while allowing data:/about:blank
    expect(capturedBeforeRequest).not.toBeNull();
    const checkUrl = (url: string): boolean => {
      let cancelled = true;
      capturedBeforeRequest!({ url }, (resp) => {
        cancelled = resp.cancel;
      });
      return !cancelled;
    };
    expect(checkUrl('data:text/html;charset=utf-8,hello')).toBe(true);
    expect(checkUrl('about:blank')).toBe(true);
    expect(checkUrl('https://evil.example/exfil')).toBe(false);
    expect(checkUrl('file:///etc/passwd')).toBe(false);
  });

  it('rejects non-WebP data URL from offscreen canvas and cleans up on timeout without leaking windows', async () => {
    const destroyBad = vi.fn();
    await expect(
      transcodeImageToFormat(VALID_PNG, 'webp', {
        sharpImpl: null,
        fallbackDeps: {
          createOffscreenWindow: () => ({
            loadURL: async () => {},
            destroy: destroyBad,
            webContents: {
              executeJavaScript: async () => ({
                dataUrl: `data:image/png;base64,${VALID_PNG.toString('base64')}`,
                width: 2,
                height: 2,
              }),
            },
          }),
        },
      }),
    ).rejects.toThrow(/VISUAL_PUBLISH_TRANSCODE_UNAVAILABLE/);
    expect(destroyBad).toHaveBeenCalledOnce();

    const destroyTimeout = vi.fn();
    let rejectPendingExec: ((err: Error) => void) | null = null;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      await expect(
        transcodeToWebpViaOffscreenCanvas(VALID_PNG, 85, {
          timeoutMs: 100,
          createOffscreenWindow: () => ({
            loadURL: async () => {},
            destroy: () => {
              destroyTimeout();
              // Simulate Electron rejecting in-flight executeJavaScript when win.destroy() fires on timeout
              rejectPendingExec?.(
                new Error('Render frame was disposed before WebFrameMain could be accessed'),
              );
            },
            webContents: {
              executeJavaScript: () =>
                new Promise((_res, rej) => {
                  rejectPendingExec = rej;
                }),
            },
          }),
        }),
      ).rejects.toThrow(/VISUAL_WEBP_FALLBACK_TIMEOUT/);
      await new Promise((r) => setTimeout(r, 20));
      expect(destroyTimeout).toHaveBeenCalledOnce();
      expect(unhandled).toHaveLength(0);
    } finally {
      process.removeListener('unhandledRejection', onUnhandled);
    }
  });

  it('enforces bounded concurrency across parallel offscreen WebP transcodes', async () => {
    let inflight = 0;
    let peakInflight = 0;

    const createOffscreenWindow = (): OffscreenWebpWindowLike => ({
      loadURL: async () => {},
      destroy: () => {},
      webContents: {
        executeJavaScript: async () => {
          inflight += 1;
          peakInflight = Math.max(peakInflight, inflight);
          await new Promise((r) => setTimeout(r, 25));
          inflight -= 1;
          return {
            dataUrl: `data:image/webp;base64,${VALID_WEBP.toString('base64')}`,
            width: 2,
            height: 2,
          };
        },
      },
    });

    const results = await Promise.all([
      transcodeToWebpViaOffscreenCanvas(VALID_PNG, 80, { maxConcurrent: 1, createOffscreenWindow }),
      transcodeToWebpViaOffscreenCanvas(VALID_PNG, 80, { maxConcurrent: 1, createOffscreenWindow }),
      transcodeToWebpViaOffscreenCanvas(VALID_PNG, 80, { maxConcurrent: 1, createOffscreenWindow }),
    ]);

    expect(peakInflight).toBe(1);
    expect(results.every((r) => r !== null && detectImageFormatFromMagic(r.bytes) === 'webp')).toBe(
      true,
    );
  });

  it('never shells out to macOS /usr/bin/sips for WebP encoding', () => {
    const fallbackSrc = readFileSync(
      path.join(HERE, '../../../../../packages/media-research/src/imageStudio/pixelTranscodeFallback.ts'),
      'utf8',
    );
    const codecSrc = readFileSync(
      path.join(HERE, '../../../../../packages/media-research/src/imageStudio/visualPixelCodec.ts'),
      'utf8',
    );
    for (const src of [fallbackSrc, codecSrc]) {
      expect(src).not.toMatch(/spawn(?:Sync)?\s*\(\s*['"](?:\/usr\/bin\/)?sips['"]/);
      expect(src).not.toMatch(/execFile(?:Sync)?\s*\(\s*['"](?:\/usr\/bin\/)?sips['"]/);
      expect(src).not.toMatch(/exec(?:Sync)?\s*\(\s*['"][^'"]*\bsips\b/);
    }
  });
});
