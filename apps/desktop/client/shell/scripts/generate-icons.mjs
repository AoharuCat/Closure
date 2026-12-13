// Generate the Windows .ico and Linux multi-size PNG icon set from resources/icon.png.
//
// - Windows: resources/icon.ico (embedded sizes 16..256 via `png-to-ico`).
// - Linux: build/icons/{16x16,24x24,32x32,48x48,64x64,128x128,256x256,512x512}.png
//   using a zero-dependency pure-Node PNG decoder, premultiplied-alpha area-box
//   downscaler, and PNG encoder so icon generation is deterministic on both
//   Windows and Linux without external native image toolchains.
//
// Run from the shell package: `pnpm gen:icons` (or `--linux-only` for PNG set only)

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs/promises';
import { deflateSync, inflateSync } from 'node:zlib';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const shellDir = path.resolve(__dirname, '..');
const resourcesDir = path.join(shellDir, 'resources');
const linuxIconsDir = path.join(shellDir, 'build', 'icons');
const srcPng = path.join(resourcesDir, 'icon.png');
const outIco = path.join(resourcesDir, 'icon.ico');

const LINUX_ICON_SIZES = [16, 24, 32, 48, 64, 128, 256, 512];
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePngToRgba(buffer) {
  if (buffer.length < 33 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('Invalid PNG signature');
  }
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idatChunks = [];

  let offset = 8;
  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.subarray(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buffer.length) {
      throw new Error(`Truncated PNG chunk: ${type}`);
    }
    const data = buffer.subarray(dataStart, dataEnd);
    offset = dataEnd + 4;

    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'IDAT') {
      idatChunks.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }

  if (!width || !height) throw new Error('PNG missing IHDR dimensions');
  if (bitDepth !== 8 || interlace !== 0) {
    throw new Error(`Unsupported PNG format (bitDepth=${bitDepth}, interlace=${interlace})`);
  }
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : 0;
  if (channels === 0) {
    throw new Error(`Unsupported PNG colorType=${colorType} (expected 2=RGB or 6=RGBA)`);
  }

  const raw = inflateSync(Buffer.concat(idatChunks));
  const stride = width * channels;
  const expectedLen = height * (stride + 1);
  if (raw.length < expectedLen) {
    throw new Error(`Truncated PNG image data: got ${raw.length}, expected ${expectedLen}`);
  }

  const unpacked = new Uint8Array(height * stride);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    const srcRow = y * (stride + 1) + 1;
    const dstRow = y * stride;
    const prevRow = (y - 1) * stride;
    for (let x = 0; x < stride; x += 1) {
      const xVal = raw[srcRow + x];
      const a = x >= channels ? unpacked[dstRow + x - channels] : 0;
      const b = y > 0 ? unpacked[prevRow + x] : 0;
      const c = y > 0 && x >= channels ? unpacked[prevRow + x - channels] : 0;
      let val;
      if (filter === 0) val = xVal;
      else if (filter === 1) val = xVal + a;
      else if (filter === 2) val = xVal + b;
      else if (filter === 3) val = xVal + ((a + b) >>> 1);
      else if (filter === 4) val = xVal + paethPredictor(a, b, c);
      else throw new Error(`Unsupported PNG filter type: ${filter}`);
      unpacked[dstRow + x] = val & 0xff;
    }
  }

  if (channels === 4) {
    return { width, height, rgba: unpacked };
  }
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, j = 0; i < unpacked.length; i += 3, j += 4) {
    rgba[j] = unpacked[i];
    rgba[j + 1] = unpacked[i + 1];
    rgba[j + 2] = unpacked[i + 2];
    rgba[j + 3] = 255;
  }
  return { width, height, rgba };
}

function resizeRgbaArea(srcWidth, srcHeight, srcRgba, dstWidth, dstHeight) {
  const dst = new Uint8Array(dstWidth * dstHeight * 4);
  const scaleX = srcWidth / dstWidth;
  const scaleY = srcHeight / dstHeight;

  for (let dy = 0; dy < dstHeight; dy += 1) {
    const sy0 = dy * scaleY;
    const sy1 = (dy + 1) * scaleY;
    const iy0 = Math.floor(sy0);
    const iy1 = Math.min(srcHeight, Math.ceil(sy1));

    for (let dx = 0; dx < dstWidth; dx += 1) {
      const sx0 = dx * scaleX;
      const sx1 = (dx + 1) * scaleX;
      const ix0 = Math.floor(sx0);
      const ix1 = Math.min(srcWidth, Math.ceil(sx1));

      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      let sumA = 0;
      let totalArea = 0;

      for (let sy = iy0; sy < iy1; sy += 1) {
        const wy = Math.min(sy + 1, sy1) - Math.max(sy, sy0);
        if (wy <= 0) continue;
        const rowBase = sy * srcWidth * 4;
        for (let sx = ix0; sx < ix1; sx += 1) {
          const wx = Math.min(sx + 1, sx1) - Math.max(sx, sx0);
          if (wx <= 0) continue;
          const area = wx * wy;
          const idx = rowBase + sx * 4;
          const a = srcRgba[idx + 3] / 255;
          const pa = area * a;
          sumR += srcRgba[idx] * pa;
          sumG += srcRgba[idx + 1] * pa;
          sumB += srcRgba[idx + 2] * pa;
          sumA += pa;
          totalArea += area;
        }
      }

      const outIdx = (dy * dstWidth + dx) * 4;
      if (sumA > 0 && totalArea > 0) {
        dst[outIdx] = Math.min(255, Math.max(0, Math.round(sumR / sumA)));
        dst[outIdx + 1] = Math.min(255, Math.max(0, Math.round(sumG / sumA)));
        dst[outIdx + 2] = Math.min(255, Math.max(0, Math.round(sumB / sumA)));
        dst[outIdx + 3] = Math.min(255, Math.max(0, Math.round((sumA / totalArea) * 255)));
      }
    }
  }
  return dst;
}

function makePngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodeRgbaToPng(width, height, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // deflate
  ihdr[11] = 0; // adaptive filter
  ihdr[12] = 0; // no interlace

  const stride = width * 4;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0; // filter None
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  const idat = deflateSync(raw, { level: 9 });

  return Buffer.concat([
    PNG_SIGNATURE,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', idat),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

async function generateLinuxIcons(srcBuffer) {
  const { width, height, rgba } = decodePngToRgba(srcBuffer);
  await fs.mkdir(linuxIconsDir, { recursive: true });
  for (const size of LINUX_ICON_SIZES) {
    const resized =
      width === size && height === size ? rgba : resizeRgbaArea(width, height, rgba, size, size);
    const pngBuffer = encodeRgbaToPng(size, size, resized);
    const outPath = path.join(linuxIconsDir, `${size}x${size}.png`);
    await fs.writeFile(outPath, pngBuffer);
    console.log(`[gen:icons] wrote ${outPath} (${pngBuffer.length} bytes)`);
  }
}

async function main() {
  const linuxOnly = process.argv.includes('--linux-only');
  let srcBuffer;
  try {
    srcBuffer = await fs.readFile(srcPng);
  } catch {
    console.error(`[gen:icons] missing source PNG: ${srcPng}`);
    process.exit(1);
  }

  await generateLinuxIcons(srcBuffer);

  if (!linuxOnly) {
    const { default: pngToIco } = await import('png-to-ico');
    // png-to-ico resizes the source into the standard icon sizes internally.
    const icoBuffer = await pngToIco(srcPng);
    await fs.writeFile(outIco, icoBuffer);
    console.log(`[gen:icons] wrote ${outIco} (${icoBuffer.length} bytes)`);
  }
}

main().catch((err) => {
  console.error('[gen:icons] failed:', err);
  process.exit(1);
});
