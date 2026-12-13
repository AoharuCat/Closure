// Byte-only adaptation of NovelAIPromptStudio v1.9.14 (GPL-3.0-only),
// commit 2d6b5660d54340ab1c91a29071b7d965bf116989:
// electron/baseImage.js, vibeLibrary.js and the pixel section of inpaint.js.
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

export interface NovelAiPixelSize {
  readonly width: number;
  readonly height: number;
}
export interface NovelAiPixelRect extends NovelAiPixelSize {
  readonly x: number;
  readonly y: number;
}
export interface PreparedNovelAiPng extends NovelAiPixelSize {
  readonly bytes: Buffer;
  readonly b64Json: string;
  readonly mimeType: 'image/png';
}
export interface PreparedNovelAiMask {
  readonly bytes: Buffer;
  readonly low: Buffer;
  readonly width: number;
  readonly height: number;
  readonly request: PreparedNovelAiPng;
}
export interface NovelAiManagedPixels {
  cleanBaseImage(bytes: Uint8Array): Promise<Buffer>;
  prepareBaseImage(
    bytes: Uint8Array,
    width: number,
    height: number,
    model: string,
  ): Promise<PreparedNovelAiPng>;
  referenceImage(bytes: Uint8Array): Promise<PreparedNovelAiPng>;
  preciseImage(bytes: Uint8Array): Promise<PreparedNovelAiPng>;
  prepareInpaintImage(
    bytes: Uint8Array,
    rect: NovelAiPixelRect,
    size: NovelAiPixelSize,
    model: string,
  ): Promise<PreparedNovelAiPng>;
  prepareInpaintMask(
    bytes: Uint8Array,
    rect: NovelAiPixelRect,
    size: NovelAiPixelSize,
  ): Promise<PreparedNovelAiMask>;
}

export interface NovelAiRawImage extends NovelAiPixelSize {
  readonly channels: 1 | 2 | 3 | 4;
}
export interface NovelAiPixelPipeline {
  rotate(): NovelAiPixelPipeline;
  ensureAlpha(): NovelAiPixelPipeline;
  removeAlpha(): NovelAiPixelPipeline;
  raw(): NovelAiPixelPipeline;
  png(): NovelAiPixelPipeline;
  greyscale(): NovelAiPixelPipeline;
  flatten(options: { background: string }): NovelAiPixelPipeline;
  extract(options: {
    left: number;
    top: number;
    width: number;
    height: number;
  }): NovelAiPixelPipeline;
  resize(
    width: number,
    height: number,
    options: {
      fit: 'fill' | 'contain';
      kernel: 'lanczos3' | 'linear' | 'nearest';
      background?: string;
    },
  ): NovelAiPixelPipeline;
  toColourspace(space: 'srgb'): NovelAiPixelPipeline;
  metadata(): Promise<NovelAiPixelSize>;
  toBuffer(): Promise<Buffer>;
  toBuffer(options: { resolveWithObject: true }): Promise<{ data: Buffer; info: NovelAiRawImage }>;
}
export type NovelAiPixelEngine = (
  input: Buffer,
  options?: { raw: NovelAiRawImage },
) => NovelAiPixelPipeline;

const pngMagic = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const managedBytes = (bytes: Uint8Array) => {
  if (bytes.byteLength > 100 * 1024 * 1024) throw new Error('参考图过大');
  return Buffer.from(bytes);
};

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (let index = 0; index < bytes.length; index++) {
    crc ^= bytes[index]!;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, body: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const out = Buffer.alloc(body.length + 12);
  out.writeUInt32BE(body.length, 0);
  typeBuf.copy(out, 4);
  body.copy(out, 8);
  out.writeUInt32BE(crc32(Buffer.concat([typeBuf, body])), body.length + 8);
  return out;
}

function encodeFallbackPng(
  data: Buffer,
  width: number,
  height: number,
  channels: 1 | 2 | 3 | 4,
): Buffer {
  const colorType = channels === 1 ? 0 : channels === 2 ? 4 : channels === 3 ? 2 : 6;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const stride = width * channels;
  const rawScanlines = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    rawScanlines[rowStart] = 0;
    data.copy(rawScanlines, rowStart + 1, y * stride, (y + 1) * stride);
  }
  const compressed = deflateSync(rawScanlines);
  return Buffer.concat([
    pngMagic,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function tryDecodeViaNativeImage(
  input: Buffer,
): { data: Buffer; width: number; height: number; channels: 4 } | null {
  try {
    const req = createRequire(import.meta.url);
    const electronMod = req('electron') as {
      nativeImage?: {
        createFromBuffer(buffer: Buffer): {
          isEmpty(): boolean;
          getSize(): { width: number; height: number };
          toBitmap(): Buffer;
        };
      };
    };
    if (!electronMod?.nativeImage?.createFromBuffer) return null;
    const img = electronMod.nativeImage.createFromBuffer(input);
    if (img.isEmpty()) return null;
    const { width, height } = img.getSize();
    if (width <= 0 || height <= 0) return null;
    const bgra = img.toBitmap();
    if (bgra.length < width * height * 4) return null;
    const rgba = Buffer.alloc(width * height * 4);
    for (let i = 0; i < width * height * 4; i += 4) {
      const a = bgra[i + 3]!;
      if (a === 0) {
        rgba[i] = 0;
        rgba[i + 1] = 0;
        rgba[i + 2] = 0;
        rgba[i + 3] = 0;
      } else if (a === 255) {
        rgba[i] = bgra[i + 2]!;
        rgba[i + 1] = bgra[i + 1]!;
        rgba[i + 2] = bgra[i]!;
        rgba[i + 3] = 255;
      } else {
        // SkBitmap from Electron nativeImage is premultiplied BGRA; unpremultiply cleanly.
        rgba[i] = Math.min(255, Math.round((bgra[i + 2]! * 255) / a));
        rgba[i + 1] = Math.min(255, Math.round((bgra[i + 1]! * 255) / a));
        rgba[i + 2] = Math.min(255, Math.round((bgra[i]! * 255) / a));
        rgba[i + 3] = a;
      }
    }
    return { data: rgba, width, height, channels: 4 };
  } catch {
    return null;
  }
}

function decodeFallbackImage(input: Buffer): {
  data: Buffer;
  width: number;
  height: number;
  channels: 3 | 4;
} {
  if (input.length >= 8 && input.subarray(0, 8).equals(pngMagic)) {
    let offset = 8;
    let width = 0;
    let height = 0;
    let bitDepth = 0;
    let colorType = 0;
    let interlace = 0;
    let palette: Buffer | null = null;
    let trns: Buffer | null = null;
    const idatChunks: Buffer[] = [];
    while (offset + 12 <= input.length) {
      const length = input.readUInt32BE(offset);
      if (offset + 12 + length > input.length) throw new Error('PNG 数据损坏');
      const type = input.toString('ascii', offset + 4, offset + 8);
      const body = input.subarray(offset + 8, offset + 8 + length);
      if (type === 'IHDR') {
        width = body.readUInt32BE(0);
        height = body.readUInt32BE(4);
        bitDepth = body[8]!;
        colorType = body[9]!;
        interlace = body[12]!;
      } else if (type === 'PLTE') {
        palette = body;
      } else if (type === 'tRNS') {
        trns = body;
      } else if (type === 'IDAT') {
        idatChunks.push(body);
      } else if (type === 'IEND') {
        break;
      }
      offset += 12 + length;
    }
    if (
      width > 0 &&
      height > 0 &&
      bitDepth === 8 &&
      interlace === 0 &&
      [0, 2, 3, 4, 6].includes(colorType)
    ) {
      const bpp =
        colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 4 ? 2 : 4;
      const stride = width * bpp;
      const inflated = inflateSync(Buffer.concat(idatChunks));
      if (inflated.length >= (stride + 1) * height) {
        const unfiltered = Buffer.alloc(stride * height);
        for (let y = 0; y < height; y++) {
          const filter = inflated[y * (stride + 1)]!;
          const srcRow = y * (stride + 1) + 1;
          const dstRow = y * stride;
          const prevRow = (y - 1) * stride;
          for (let i = 0; i < stride; i++) {
            const x = inflated[srcRow + i]!;
            const a = i >= bpp ? unfiltered[dstRow + i - bpp]! : 0;
            const b = y > 0 ? unfiltered[prevRow + i]! : 0;
            const c = y > 0 && i >= bpp ? unfiltered[prevRow + i - bpp]! : 0;
            let val = x;
            if (filter === 1) val = (x + a) & 0xff;
            else if (filter === 2) val = (x + b) & 0xff;
            else if (filter === 3) val = (x + ((a + b) >>> 1)) & 0xff;
            else if (filter === 4) val = (x + paethPredictor(a, b, c)) & 0xff;
            unfiltered[dstRow + i] = val;
          }
        }
        if (colorType === 2) {
          return { data: unfiltered, width, height, channels: 3 };
        }
        if (colorType === 6) {
          return { data: unfiltered, width, height, channels: 4 };
        }
        const rgba = Buffer.alloc(width * height * 4);
        for (let p = 0; p < width * height; p++) {
          if (colorType === 0) {
            const g = unfiltered[p]!;
            const alpha = trns && trns.length >= 2 && trns[1] === g ? 0 : 255;
            rgba[p * 4] = g;
            rgba[p * 4 + 1] = g;
            rgba[p * 4 + 2] = g;
            rgba[p * 4 + 3] = alpha;
          } else if (colorType === 4) {
            const g = unfiltered[p * 2]!;
            rgba[p * 4] = g;
            rgba[p * 4 + 1] = g;
            rgba[p * 4 + 2] = g;
            rgba[p * 4 + 3] = unfiltered[p * 2 + 1]!;
          } else if (colorType === 3 && palette) {
            const idx = unfiltered[p]!;
            rgba[p * 4] = palette[idx * 3] ?? 0;
            rgba[p * 4 + 1] = palette[idx * 3 + 1] ?? 0;
            rgba[p * 4 + 2] = palette[idx * 3 + 2] ?? 0;
            rgba[p * 4 + 3] = trns && idx < trns.length ? trns[idx]! : 255;
          }
        }
        return { data: rgba, width, height, channels: 4 };
      }
    }
  }
  const viaNative = tryDecodeViaNativeImage(input);
  if (viaNative) return viaNative;
  throw new Error('不支持的图片格式（Lite 模式需要有效 PNG 或 Electron 原生解码支持）');
}

function parseHexColor(hex: string | undefined): [number, number, number] {
  const clean = (hex ?? '#000000').replace(/^#/, '');
  if (clean.length === 6) {
    const r = Number.parseInt(clean.slice(0, 2), 16);
    const g = Number.parseInt(clean.slice(2, 4), 16);
    const b = Number.parseInt(clean.slice(4, 6), 16);
    if ([r, g, b].every(Number.isFinite)) return [r, g, b];
  }
  return [0, 0, 0];
}

function resizeRawBuffer(
  src: Buffer,
  srcW: number,
  srcH: number,
  channels: 1 | 2 | 3 | 4,
  dstW: number,
  dstH: number,
  kernel: 'lanczos3' | 'linear' | 'nearest',
): Buffer {
  if (srcW === dstW && srcH === dstH) return Buffer.from(src);
  const out = Buffer.alloc(dstW * dstH * channels);
  if (kernel === 'nearest') {
    for (let y = 0; y < dstH; y++) {
      const sy = Math.min(srcH - 1, Math.floor(((y + 0.5) * srcH) / dstH));
      for (let x = 0; x < dstW; x++) {
        const sx = Math.min(srcW - 1, Math.floor(((x + 0.5) * srcW) / dstW));
        const srcIdx = (sy * srcW + sx) * channels;
        const dstIdx = (y * dstW + x) * channels;
        for (let c = 0; c < channels; c++) out[dstIdx + c] = src[srcIdx + c]!;
      }
    }
    return out;
  }
  for (let y = 0; y < dstH; y++) {
    const gy = ((y + 0.5) * srcH) / dstH - 0.5;
    const y0 = Math.max(0, Math.min(srcH - 1, Math.floor(gy)));
    const y1 = Math.max(0, Math.min(srcH - 1, y0 + 1));
    const wy = Math.max(0, Math.min(1, gy - y0));
    for (let x = 0; x < dstW; x++) {
      const gx = ((x + 0.5) * srcW) / dstW - 0.5;
      const x0 = Math.max(0, Math.min(srcW - 1, Math.floor(gx)));
      const x1 = Math.max(0, Math.min(srcW - 1, x0 + 1));
      const wx = Math.max(0, Math.min(1, gx - x0));
      const dstIdx = (y * dstW + x) * channels;
      const idx00 = (y0 * srcW + x0) * channels;
      const idx10 = (y0 * srcW + x1) * channels;
      const idx01 = (y1 * srcW + x0) * channels;
      const idx11 = (y1 * srcW + x1) * channels;
      for (let c = 0; c < channels; c++) {
        const top = src[idx00 + c]! * (1 - wx) + src[idx10 + c]! * wx;
        const bottom = src[idx01 + c]! * (1 - wx) + src[idx11 + c]! * wx;
        out[dstIdx + c] = Math.round(top * (1 - wy) + bottom * wy);
      }
    }
  }
  return out;
}

function createFallbackPixelEngine(): NovelAiPixelEngine {
  return (input: Buffer, options?: { raw: NovelAiRawImage }): NovelAiPixelPipeline => {
    type Step = (state: {
      data: Buffer;
      width: number;
      height: number;
      channels: 1 | 2 | 3 | 4;
    }) => {
      data: Buffer;
      width: number;
      height: number;
      channels: 1 | 2 | 3 | 4;
    };
    const steps: Step[] = [];
    let outputFormat: 'png' | 'raw' = 'png';

    const readInitialState = (): {
      data: Buffer;
      width: number;
      height: number;
      channels: 1 | 2 | 3 | 4;
    } => {
      if (options?.raw) {
        return {
          data: Buffer.from(input),
          width: options.raw.width,
          height: options.raw.height,
          channels: options.raw.channels,
        };
      }
      return decodeFallbackImage(input);
    };

    const runSteps = () => {
      let current = readInitialState();
      for (const step of steps) {
        current = step(current);
      }
      return current;
    };

    const pipeline: NovelAiPixelPipeline = {
      rotate() {
        return pipeline;
      },
      ensureAlpha() {
        steps.push((s) => {
          if (s.channels === 4) return s;
          const pixels = s.width * s.height;
          const out = Buffer.alloc(pixels * 4);
          if (s.channels === 3) {
            for (let i = 0; i < pixels; i++) {
              out[i * 4] = s.data[i * 3]!;
              out[i * 4 + 1] = s.data[i * 3 + 1]!;
              out[i * 4 + 2] = s.data[i * 3 + 2]!;
              out[i * 4 + 3] = 255;
            }
          } else if (s.channels === 2) {
            for (let i = 0; i < pixels; i++) {
              const g = s.data[i * 2]!;
              out[i * 4] = g;
              out[i * 4 + 1] = g;
              out[i * 4 + 2] = g;
              out[i * 4 + 3] = s.data[i * 2 + 1]!;
            }
          } else {
            for (let i = 0; i < pixels; i++) {
              const g = s.data[i]!;
              out[i * 4] = g;
              out[i * 4 + 1] = g;
              out[i * 4 + 2] = g;
              out[i * 4 + 3] = 255;
            }
          }
          return { data: out, width: s.width, height: s.height, channels: 4 };
        });
        return pipeline;
      },
      removeAlpha() {
        steps.push((s) => {
          if (s.channels === 3 || s.channels === 1) return s;
          const pixels = s.width * s.height;
          if (s.channels === 2) {
            const out = Buffer.alloc(pixels);
            for (let i = 0; i < pixels; i++) out[i] = s.data[i * 2]!;
            return { data: out, width: s.width, height: s.height, channels: 1 };
          }
          const out = Buffer.alloc(pixels * 3);
          for (let i = 0; i < pixels; i++) {
            out[i * 3] = s.data[i * 4]!;
            out[i * 3 + 1] = s.data[i * 4 + 1]!;
            out[i * 3 + 2] = s.data[i * 4 + 2]!;
          }
          return { data: out, width: s.width, height: s.height, channels: 3 };
        });
        return pipeline;
      },
      greyscale() {
        steps.push((s) => {
          if (s.channels === 1) return s;
          const pixels = s.width * s.height;
          const out = Buffer.alloc(pixels);
          for (let i = 0; i < pixels; i++) {
            if (s.channels === 2) {
              out[i] = s.data[i * 2]!;
            } else {
              const base = i * s.channels;
              out[i] = Math.round(
                0.299 * s.data[base]! + 0.587 * s.data[base + 1]! + 0.114 * s.data[base + 2]!,
              );
            }
          }
          return { data: out, width: s.width, height: s.height, channels: 1 };
        });
        return pipeline;
      },
      toColourspace() {
        steps.push((s) => {
          if (s.channels === 3 || s.channels === 4) return s;
          const pixels = s.width * s.height;
          if (s.channels === 1) {
            const out = Buffer.alloc(pixels * 3);
            for (let i = 0; i < pixels; i++) {
              const g = s.data[i]!;
              out[i * 3] = g;
              out[i * 3 + 1] = g;
              out[i * 3 + 2] = g;
            }
            return { data: out, width: s.width, height: s.height, channels: 3 };
          }
          const out = Buffer.alloc(pixels * 4);
          for (let i = 0; i < pixels; i++) {
            const g = s.data[i * 2]!;
            out[i * 4] = g;
            out[i * 4 + 1] = g;
            out[i * 4 + 2] = g;
            out[i * 4 + 3] = s.data[i * 2 + 1]!;
          }
          return { data: out, width: s.width, height: s.height, channels: 4 };
        });
        return pipeline;
      },
      flatten({ background }) {
        const [br, bg, bb] = parseHexColor(background);
        steps.push((s) => {
          if (s.channels === 3) return s;
          const pixels = s.width * s.height;
          const out = Buffer.alloc(pixels * 3);
          for (let i = 0; i < pixels; i++) {
            const r = s.channels === 4 ? s.data[i * 4]! : s.data[i * s.channels]!;
            const g = s.channels === 4 ? s.data[i * 4 + 1]! : r;
            const b = s.channels === 4 ? s.data[i * 4 + 2]! : r;
            const a =
              s.channels === 4 ? s.data[i * 4 + 3]! : s.channels === 2 ? s.data[i * 2 + 1]! : 255;
            out[i * 3] = Math.round((r * a + br * (255 - a)) / 255);
            out[i * 3 + 1] = Math.round((g * a + bg * (255 - a)) / 255);
            out[i * 3 + 2] = Math.round((b * a + bb * (255 - a)) / 255);
          }
          return { data: out, width: s.width, height: s.height, channels: 3 };
        });
        return pipeline;
      },
      extract({ left, top, width, height }) {
        steps.push((s) => {
          const out = Buffer.alloc(width * height * s.channels);
          const rowBytes = width * s.channels;
          for (let y = 0; y < height; y++) {
            const srcStart = ((top + y) * s.width + left) * s.channels;
            s.data.copy(out, y * rowBytes, srcStart, srcStart + rowBytes);
          }
          return { data: out, width, height, channels: s.channels };
        });
        return pipeline;
      },
      resize(width, height, resizeOpts) {
        steps.push((s) => {
          if (resizeOpts.fit === 'fill') {
            return {
              data: resizeRawBuffer(
                s.data,
                s.width,
                s.height,
                s.channels,
                width,
                height,
                resizeOpts.kernel,
              ),
              width,
              height,
              channels: s.channels,
            };
          }
          const scale = Math.min(width / s.width, height / s.height);
          const scaledW = Math.max(1, Math.round(s.width * scale));
          const scaledH = Math.max(1, Math.round(s.height * scale));
          const scaled = resizeRawBuffer(
            s.data,
            s.width,
            s.height,
            s.channels,
            scaledW,
            scaledH,
            resizeOpts.kernel,
          );
          const [br, bg, bb] = parseHexColor(resizeOpts.background);
          const canvas = Buffer.alloc(width * height * s.channels);
          for (let p = 0; p < width * height; p++) {
            if (s.channels === 1) {
              canvas[p] = br;
            } else if (s.channels === 2) {
              canvas[p * 2] = br;
              canvas[p * 2 + 1] = 255;
            } else if (s.channels === 3) {
              canvas[p * 3] = br;
              canvas[p * 3 + 1] = bg;
              canvas[p * 3 + 2] = bb;
            } else {
              canvas[p * 4] = br;
              canvas[p * 4 + 1] = bg;
              canvas[p * 4 + 2] = bb;
              canvas[p * 4 + 3] = 255;
            }
          }
          const offsetX = Math.floor((width - scaledW) / 2);
          const offsetY = Math.floor((height - scaledH) / 2);
          const rowBytes = scaledW * s.channels;
          for (let y = 0; y < scaledH; y++) {
            scaled.copy(
              canvas,
              ((offsetY + y) * width + offsetX) * s.channels,
              y * rowBytes,
              (y + 1) * rowBytes,
            );
          }
          return { data: canvas, width, height, channels: s.channels };
        });
        return pipeline;
      },
      raw() {
        outputFormat = 'raw';
        return pipeline;
      },
      png() {
        outputFormat = 'png';
        return pipeline;
      },
      async metadata() {
        const s = readInitialState();
        return { width: s.width, height: s.height };
      },
      toBuffer(bufOpts?: { resolveWithObject: true }): Promise<any> {
        const finalState = runSteps();
        const data =
          outputFormat === 'raw'
            ? Buffer.from(finalState.data)
            : encodeFallbackPng(
                finalState.data,
                finalState.width,
                finalState.height,
                finalState.channels,
              );
        if (bufOpts?.resolveWithObject) {
          return Promise.resolve({
            data,
            info: {
              width: finalState.width,
              height: finalState.height,
              channels: finalState.channels,
            },
          });
        }
        return Promise.resolve(data);
      },
    };
    return pipeline;
  };
}

/**
 * Loads packaged Sharp from `local-embedding/runtime/node_modules/sharp` when present
 * (Full tier), or degrades cleanly to Electron `nativeImage` + Node `zlib` PNG/RGBA
 * processing when Lite tier omits `local-embedding/runtime`.
 */
export function loadNovelAiPixelEngine(
  resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath,
): NovelAiPixelEngine {
  if (!resourcesPath || !path.isAbsolute(resourcesPath)) {
    throw new Error('novelai-pixel-resources-unavailable');
  }
  const runtime = path.join(resourcesPath, 'local-embedding', 'runtime');
  const runtimePkg = path.join(runtime, 'package.json');
  const sharpDir = path.join(runtime, 'node_modules', 'sharp');
  if (existsSync(runtimePkg) && existsSync(sharpDir)) {
    try {
      const loadPackagedModule = createRequire(runtimePkg);
      return loadPackagedModule(sharpDir) as NovelAiPixelEngine;
    } catch {
      return createFallbackPixelEngine();
    }
  }
  return createFallbackPixelEngine();
}

/** Main-only resource root and already-contained managed bytes. No path from a
 * recipe is read; the caller retains native/source/target/cancel authority. */
export function createNovelAiManagedPixels(
  resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath,
): NovelAiManagedPixels {
  const sharp = loadNovelAiPixelEngine(resourcesPath);
  const png = async (pipeline: NovelAiPixelPipeline): Promise<PreparedNovelAiPng> => {
    const { data, info } = await pipeline.png().toBuffer({ resolveWithObject: true });
    return {
      bytes: data,
      b64Json: data.toString('base64'),
      mimeType: 'image/png',
      width: info.width,
      height: info.height,
    };
  };
  const cleanBaseImage = async (bytes: Uint8Array): Promise<Buffer> => {
    const { data, info } = await sharp(managedBytes(bytes))
      .rotate()
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    for (let i = 3; i < data.length; i += 4) if (data[i]) data[i] |= 1;
    return sharp(data, { raw: info }).png().toBuffer();
  };
  const referenceImage = (bytes: Uint8Array) =>
    png(sharp(managedBytes(bytes)).rotate().removeAlpha());
  return Object.freeze({
    cleanBaseImage,
    async prepareBaseImage(bytes, width, height, model) {
      let image = sharp(await cleanBaseImage(bytes));
      if (!model.startsWith('nai-diffusion-5-')) image = image.flatten({ background: '#ffffff' });
      return png(image.resize(width, height, { fit: 'fill', kernel: 'lanczos3' }));
    },
    referenceImage,
    async preciseImage(bytes) {
      const image = await referenceImage(bytes);
      const [width, height] = [
        [1024, 1536],
        [1536, 1024],
        [1472, 1472],
      ].sort(
        (a, b) =>
          Math.abs(a[0] / a[1] - image.width / image.height) -
          Math.abs(b[0] / b[1] - image.width / image.height),
      )[0];
      return png(
        sharp(image.bytes).resize(width, height, {
          fit: 'contain',
          background: '#000000',
          kernel: 'lanczos3',
        }),
      );
    },
    async prepareInpaintImage(bytes, rect, size, model) {
      const input = managedBytes(bytes),
        source = await sharp(input).metadata();
      if (
        !['x', 'y', 'width', 'height'].every((key) =>
          Number.isSafeInteger(rect[key as keyof NovelAiPixelRect]),
        ) ||
        rect.x < 0 ||
        rect.y < 0 ||
        rect.width < 64 ||
        rect.height < 64 ||
        rect.x + rect.width > source.width ||
        rect.y + rect.height > source.height
      )
        throw new Error('重绘范围无效');
      if (size.width > 2048 || size.height > 2048 || size.width * size.height > 1536 * 2048)
        throw new Error('重绘尺寸超过上限');
      let crop = sharp(await cleanBaseImage(input)).extract({
        left: rect.x,
        top: rect.y,
        width: rect.width,
        height: rect.height,
      });
      if (!model.startsWith('nai-diffusion-5-')) crop = crop.flatten({ background: '#ffffff' });
      return png(crop.resize(size.width, size.height, { fit: 'fill', kernel: 'lanczos3' }));
    },
    async prepareInpaintMask(bytes, rect, size) {
      const input = managedBytes(bytes);
      if (!input.subarray(0, 8).equals(pngMagic)) throw new Error('遮罩必须是 PNG');
      const image = sharp(input),
        meta = await image.metadata();
      if (meta.width !== rect.width || meta.height !== rect.height)
        throw new Error('遮罩尺寸与重绘范围不一致');
      const rgba = await image.ensureAlpha().raw().toBuffer();
      if (!rgba.some((value, index) => index % 4 === 3 && value > 127))
        throw new Error('先涂上要重画的地方');
      const width = Math.max(1, Math.floor(size.width / 8)),
        height = Math.max(1, Math.floor(size.height / 8));
      const small = await sharp(rgba, {
        raw: { width: rect.width, height: rect.height, channels: 4 },
      })
        .resize(width, height, { fit: 'fill', kernel: 'nearest' })
        .raw()
        .toBuffer();
      const low = Buffer.alloc(width * height);
      for (let i = 0; i < low.length; i++) low[i] = small[i * 4 + 3] > 127 ? 255 : 0;
      if (!low.some(Boolean)) throw new Error('先涂上要重画的地方');
      const request = await png(
        sharp(low, { raw: { width, height, channels: 1 } })
          .resize(size.width, size.height, { fit: 'fill', kernel: 'nearest' })
          .toColourspace('srgb')
          .ensureAlpha(),
      );
      return { bytes: input, low, width, height, request };
    },
  } satisfies NovelAiManagedPixels);
}
