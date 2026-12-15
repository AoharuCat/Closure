// Self-contained pure-JS Sharp-compatible test fallback (Node built-in `node:zlib` only).
// Used by `syntheticSharpResources.ts` and `imageProducerFixtures.ts` ONLY when the optional
// workspace `sharp` native addon is not installed (e.g. clean public CI checkouts without
// staged local-embedding runtimes). Supports real PNG IHDR/PLTE/tRNS/eXIf/IDAT/IEND decoding
// & encoding, EXIF orientation (1-8), raw buffers, `{ create }`, resize (fill/contain +
// nearest/linear), extract, flatten, greyscale, ensureAlpha/removeAlpha, limitInputPixels,
// and synthetic JPEG round-tripping for EXIF tests.
export const SYNTHETIC_SHARP_CJS_SOURCE = `'use strict';
const { deflateSync, inflateSync } = require('node:zlib');

const PNG_MAGIC = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const SYNTH_JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0x43, 0x4c, 0x4a, 0x50]); // FF D8 FF E1 "CLJP"

function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i];
    for (let b = 0; b < 8; b++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, body) {
  const t = Buffer.from(type, 'ascii');
  const out = Buffer.alloc(body.length + 12);
  out.writeUInt32BE(body.length, 0);
  t.copy(out, 4);
  body.copy(out, 8);
  out.writeUInt32BE(crc32(Buffer.concat([t, body])), body.length + 8);
  return out;
}

function buildExifOrientationPayload(orientation) {
  // Minimal little-endian TIFF header + 1 IFD entry (tag 0x0112 Orientation, SHORT, count 1, value)
  const buf = Buffer.alloc(26);
  buf.write('II', 0, 'ascii');
  buf.writeUInt16LE(42, 2);
  buf.writeUInt32LE(8, 4);
  buf.writeUInt16LE(1, 8);
  buf.writeUInt16LE(0x0112, 10);
  buf.writeUInt16LE(3, 12);
  buf.writeUInt32LE(1, 14);
  buf.writeUInt16LE(orientation, 18);
  buf.writeUInt32LE(0, 22);
  return buf;
}

function parseExifOrientation(payload) {
  if (!payload || payload.length < 22) return undefined;
  let off = 0;
  if (payload.subarray(0, 6).toString('ascii') === 'Exif\\0\\0') off = 6;
  const endian = payload.subarray(off, off + 2).toString('ascii');
  if (endian !== 'II' && endian !== 'MM') return undefined;
  const le = endian === 'II';
  const u16 = (p) => (le ? payload.readUInt16LE(p) : payload.readUInt16BE(p));
  const u32 = (p) => (le ? payload.readUInt32LE(p) : payload.readUInt32BE(p));
  const ifdOff = off + u32(off + 4);
  if (ifdOff + 2 > payload.length) return undefined;
  const count = u16(ifdOff);
  for (let i = 0; i < count; i++) {
    const entry = ifdOff + 2 + i * 12;
    if (entry + 12 > payload.length) break;
    if (u16(entry) === 0x0112) return u16(entry + 8);
  }
  return undefined;
}

function encodePng(data, width, height, channels, orientation) {
  const colorType = channels === 1 ? 0 : channels === 2 ? 4 : channels === 3 ? 2 : 6;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = colorType;
  const stride = width * channels;
  const rawScanlines = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    rawScanlines[rowStart] = 0;
    data.copy(rawScanlines, rowStart + 1, y * stride, (y + 1) * stride);
  }
  const chunks = [PNG_MAGIC, pngChunk('IHDR', ihdr)];
  if (orientation && orientation >= 1 && orientation <= 8) {
    chunks.push(pngChunk('eXIf', buildExifOrientationPayload(orientation)));
  }
  chunks.push(pngChunk('IDAT', deflateSync(rawScanlines)));
  chunks.push(pngChunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(chunks);
}

function encodeSynthJpeg(data, width, height, channels, orientation) {
  const header = Buffer.alloc(18);
  SYNTH_JPEG_MAGIC.copy(header, 0);
  header.writeUInt32BE(width, 8);
  header.writeUInt32BE(height, 12);
  header[16] = channels;
  header[17] = orientation || 1;
  return Buffer.concat([header, deflateSync(data)]);
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

function parseColor(bg) {
  if (!bg) return [0, 0, 0, 255];
  if (typeof bg === 'object') {
    const a = bg.alpha !== undefined ? (bg.alpha <= 1 ? Math.round(bg.alpha * 255) : bg.alpha) : 255;
    return [bg.r ?? 0, bg.g ?? 0, bg.b ?? 0, a];
  }
  const clean = String(bg).replace(/^#/, '');
  if (clean.length === 8) {
    return [
      parseInt(clean.slice(0, 2), 16) || 0,
      parseInt(clean.slice(2, 4), 16) || 0,
      parseInt(clean.slice(4, 6), 16) || 0,
      parseInt(clean.slice(6, 8), 16) || 0,
    ];
  }
  if (clean.length === 6) {
    return [
      parseInt(clean.slice(0, 2), 16) || 0,
      parseInt(clean.slice(2, 4), 16) || 0,
      parseInt(clean.slice(4, 6), 16) || 0,
      255,
    ];
  }
  return [0, 0, 0, 255];
}

function decodeHeader(buf) {
  if (buf.length >= 18 && buf.subarray(0, 8).equals(SYNTH_JPEG_MAGIC)) {
    return {
      format: 'jpeg',
      width: buf.readUInt32BE(8),
      height: buf.readUInt32BE(12),
      channels: buf[16],
      orientation: buf[17] || 1,
    };
  }
  if (buf.length >= 8 && buf.subarray(0, 8).equals(PNG_MAGIC)) {
    let off = 8;
    let width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0;
    let orientation;
    let palette = null, trns = null;
    const idat = [];
    while (off + 12 <= buf.length) {
      const len = buf.readUInt32BE(off);
      if (off + 12 + len > buf.length) throw new Error('Corrupt PNG chunk');
      const type = buf.toString('ascii', off + 4, off + 8);
      const body = buf.subarray(off + 8, off + 8 + len);
      if (type === 'IHDR') {
        width = body.readUInt32BE(0);
        height = body.readUInt32BE(4);
        bitDepth = body[8];
        colorType = body[9];
        interlace = body[12];
      } else if (type === 'eXIf') {
        orientation = parseExifOrientation(body);
      } else if (type === 'PLTE') {
        palette = body;
      } else if (type === 'tRNS') {
        trns = body;
      } else if (type === 'IDAT') {
        idat.push(body);
      } else if (type === 'IEND') {
        break;
      }
      off += 12 + len;
    }
    if (width <= 0 || height <= 0 || bitDepth !== 8 || interlace !== 0) {
      throw new Error('Unsupported PNG header');
    }
    const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 4 ? 2 : 4;
    return { format: 'png', width, height, channels, colorType, orientation, palette, trns, idat };
  }
  if (buf.length >= 4) {
    const head = buf.subarray(0, Math.min(buf.length, 512)).toString('utf8').trimStart();
    if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) {
      const text = buf.toString('utf8');
      const wMatch = text.match(/<svg\\b[^>]*\\bwidth=["'](\\d+(?:\\.\\d+)?)/i);
      const hMatch = text.match(/<svg\\b[^>]*\\bheight=["'](\\d+(?:\\.\\d+)?)/i);
      const width = wMatch ? Math.round(Number(wMatch[1])) : 0;
      const height = hMatch ? Math.round(Number(hMatch[1])) : 0;
      if (width > 0 && height > 0) {
        return { format: 'svg', width, height, channels: 4, orientation: undefined, svgText: text };
      }
    }
  }
  throw new Error('Input buffer contains unsupported image format');
}

function decodePixels(buf, limitInputPixels) {
  const h = decodeHeader(buf);
  if (limitInputPixels && h.width * h.height > limitInputPixels) {
    throw new Error('Input image exceeds pixel limit');
  }
  if (h.format === 'jpeg') {
    return {
      format: 'jpeg',
      width: h.width,
      height: h.height,
      channels: h.channels,
      orientation: h.orientation,
      data: inflateSync(buf.subarray(18)),
    };
  }
  if (h.format === 'svg') {
    // Strictly never fetch or read external <image href="..."> references.
    const fillMatch = h.svgText.match(/<rect\\b[^>]*\\bfill=["'](#[0-9a-fA-F]{6,8})["']/i);
    const data = Buffer.alloc(h.width * h.height * 4);
    if (fillMatch) {
      const [r, g, b, a] = parseColor(fillMatch[1]);
      for (let i = 0; i < h.width * h.height; i++) {
        data[i * 4] = r; data[i * 4 + 1] = g; data[i * 4 + 2] = b; data[i * 4 + 3] = a;
      }
    }
    return { format: 'svg', width: h.width, height: h.height, channels: 4, orientation: undefined, data };
  }
  const bpp = h.colorType === 0 ? 1 : h.colorType === 2 ? 3 : h.colorType === 3 ? 1 : h.colorType === 4 ? 2 : 4;
  const stride = h.width * bpp;
  const inflated = inflateSync(Buffer.concat(h.idat));
  const unfiltered = Buffer.alloc(stride * h.height);
  for (let y = 0; y < h.height; y++) {
    const filter = inflated[y * (stride + 1)];
    const srcRow = y * (stride + 1) + 1;
    const dstRow = y * stride;
    const prevRow = (y - 1) * stride;
    for (let i = 0; i < stride; i++) {
      const x = inflated[srcRow + i];
      const a = i >= bpp ? unfiltered[dstRow + i - bpp] : 0;
      const b = y > 0 ? unfiltered[prevRow + i] : 0;
      const c = y > 0 && i >= bpp ? unfiltered[prevRow + i - bpp] : 0;
      let val = x;
      if (filter === 1) val = (x + a) & 0xff;
      else if (filter === 2) val = (x + b) & 0xff;
      else if (filter === 3) val = (x + ((a + b) >>> 1)) & 0xff;
      else if (filter === 4) val = (x + paeth(a, b, c)) & 0xff;
      unfiltered[dstRow + i] = val;
    }
  }
  if (h.colorType === 0 || h.colorType === 2 || h.colorType === 4 || h.colorType === 6) {
    return {
      format: 'png',
      width: h.width,
      height: h.height,
      channels: h.channels,
      orientation: h.orientation,
      data: unfiltered,
    };
  }
  const rgba = Buffer.alloc(h.width * h.height * 4);
  for (let p = 0; p < h.width * h.height; p++) {
    const idx = unfiltered[p];
    rgba[p * 4] = h.palette ? (h.palette[idx * 3] ?? 0) : 0;
    rgba[p * 4 + 1] = h.palette ? (h.palette[idx * 3 + 1] ?? 0) : 0;
    rgba[p * 4 + 2] = h.palette ? (h.palette[idx * 3 + 2] ?? 0) : 0;
    rgba[p * 4 + 3] = h.trns && idx < h.trns.length ? h.trns[idx] : 255;
  }
  return { format: 'png', width: h.width, height: h.height, channels: 4, orientation: h.orientation, data: rgba };
}

function applyOrientation(s) {
  const o = s.orientation;
  if (!o || o === 1) return { ...s, orientation: undefined };
  const swap = o >= 5 && o <= 8;
  const dw = swap ? s.height : s.width;
  const dh = swap ? s.width : s.height;
  const ch = s.channels;
  const out = Buffer.alloc(dw * dh * ch);
  for (let y = 0; y < s.height; y++) {
    for (let x = 0; x < s.width; x++) {
      let dx = x, dy = y;
      if (o === 2) { dx = s.width - 1 - x; }
      else if (o === 3) { dx = s.width - 1 - x; dy = s.height - 1 - y; }
      else if (o === 4) { dy = s.height - 1 - y; }
      else if (o === 5) { dx = y; dy = x; }
      else if (o === 6) { dx = s.height - 1 - y; dy = x; }
      else if (o === 7) { dx = s.height - 1 - y; dy = s.width - 1 - x; }
      else if (o === 8) { dx = y; dy = s.width - 1 - x; }
      const si = (y * s.width + x) * ch;
      const di = (dy * dw + dx) * ch;
      for (let c = 0; c < ch; c++) out[di + c] = s.data[si + c];
    }
  }
  return { ...s, data: out, width: dw, height: dh, orientation: undefined };
}

function resizeRaw(src, sw, sh, ch, dw, dh, kernel) {
  if (sw === dw && sh === dh) return Buffer.from(src);
  const out = Buffer.alloc(dw * dh * ch);
  if (kernel === 'nearest') {
    for (let y = 0; y < dh; y++) {
      const sy = Math.min(sh - 1, Math.floor(((y + 0.5) * sh) / dh));
      for (let x = 0; x < dw; x++) {
        const sx = Math.min(sw - 1, Math.floor(((x + 0.5) * sw) / dw));
        const si = (sy * sw + sx) * ch;
        const di = (y * dw + x) * ch;
        for (let c = 0; c < ch; c++) out[di + c] = src[si + c];
      }
    }
    return out;
  }
  for (let y = 0; y < dh; y++) {
    const gy = ((y + 0.5) * sh) / dh - 0.5;
    const y0 = Math.max(0, Math.min(sh - 1, Math.floor(gy)));
    const y1 = Math.max(0, Math.min(sh - 1, y0 + 1));
    const wy = Math.max(0, Math.min(1, gy - y0));
    for (let x = 0; x < dw; x++) {
      const gx = ((x + 0.5) * sw) / dw - 0.5;
      const x0 = Math.max(0, Math.min(sw - 1, Math.floor(gx)));
      const x1 = Math.max(0, Math.min(sw - 1, x0 + 1));
      const wx = Math.max(0, Math.min(1, gx - x0));
      const di = (y * dw + x) * ch;
      const i00 = (y0 * sw + x0) * ch;
      const i10 = (y0 * sw + x1) * ch;
      const i01 = (y1 * sw + x0) * ch;
      const i11 = (y1 * sw + x1) * ch;
      for (let c = 0; c < ch; c++) {
        const top = src[i00 + c] * (1 - wx) + src[i10 + c] * wx;
        const bot = src[i01 + c] * (1 - wx) + src[i11 + c] * wx;
        out[di + c] = Math.round(top * (1 - wy) + bot * wy);
      }
    }
  }
  return out;
}

function syntheticSharp(input, options) {
  const steps = [];
  let outFormat = 'png';
  let outOrientation;
  const limitInputPixels = options && typeof options.limitInputPixels === 'number' ? options.limitInputPixels : undefined;

  function loadInitial() {
    if (input && typeof input === 'object' && !Buffer.isBuffer(input) && !(input instanceof Uint8Array) && input.create) {
      const { width, height, channels, background } = input.create;
      const [r, g, b, a] = parseColor(background);
      const data = Buffer.alloc(width * height * channels);
      for (let i = 0; i < width * height; i++) {
        if (channels === 1) data[i] = r;
        else if (channels === 2) { data[i * 2] = r; data[i * 2 + 1] = a; }
        else if (channels === 3) { data[i * 3] = r; data[i * 3 + 1] = g; data[i * 3 + 2] = b; }
        else { data[i * 4] = r; data[i * 4 + 1] = g; data[i * 4 + 2] = b; data[i * 4 + 3] = a; }
      }
      return { format: 'raw', width, height, channels, orientation: undefined, data };
    }
    const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
    if (options && options.raw) {
      return {
        format: 'raw',
        width: options.raw.width,
        height: options.raw.height,
        channels: options.raw.channels,
        orientation: undefined,
        data: Buffer.from(buf),
      };
    }
    return decodePixels(buf, limitInputPixels);
  }

  function runAll() {
    let cur = loadInitial();
    for (const step of steps) cur = step(cur);
    return cur;
  }

  const pipeline = {
    rotate() {
      steps.push(applyOrientation);
      return pipeline;
    },
    autoOrient() {
      steps.push(applyOrientation);
      return pipeline;
    },
    withMetadata(meta) {
      if (meta && typeof meta.orientation === 'number') outOrientation = meta.orientation;
      return pipeline;
    },
    toColourspace() {
      return pipeline;
    },
    ensureAlpha() {
      steps.push((s) => {
        if (s.channels === 4) return s;
        const n = s.width * s.height;
        const out = Buffer.alloc(n * 4);
        for (let i = 0; i < n; i++) {
          if (s.channels === 3) {
            out[i * 4] = s.data[i * 3]; out[i * 4 + 1] = s.data[i * 3 + 1]; out[i * 4 + 2] = s.data[i * 3 + 2]; out[i * 4 + 3] = 255;
          } else if (s.channels === 2) {
            const g = s.data[i * 2]; out[i * 4] = g; out[i * 4 + 1] = g; out[i * 4 + 2] = g; out[i * 4 + 3] = s.data[i * 2 + 1];
          } else {
            const g = s.data[i]; out[i * 4] = g; out[i * 4 + 1] = g; out[i * 4 + 2] = g; out[i * 4 + 3] = 255;
          }
        }
        return { ...s, data: out, channels: 4 };
      });
      return pipeline;
    },
    removeAlpha() {
      steps.push((s) => {
        if (s.channels === 3 || s.channels === 1) return s;
        const n = s.width * s.height;
        if (s.channels === 2) {
          const out = Buffer.alloc(n);
          for (let i = 0; i < n; i++) out[i] = s.data[i * 2];
          return { ...s, data: out, channels: 1 };
        }
        const out = Buffer.alloc(n * 3);
        for (let i = 0; i < n; i++) {
          out[i * 3] = s.data[i * 4]; out[i * 3 + 1] = s.data[i * 4 + 1]; out[i * 3 + 2] = s.data[i * 4 + 2];
        }
        return { ...s, data: out, channels: 3 };
      });
      return pipeline;
    },
    flatten(opts) {
      const [br, bg, bb] = parseColor(opts && opts.background);
      steps.push((s) => {
        const n = s.width * s.height;
        const out = Buffer.alloc(n * 3);
        for (let i = 0; i < n; i++) {
          let r = 0, g = 0, b = 0, a = 255;
          if (s.channels === 4) { r = s.data[i * 4]; g = s.data[i * 4 + 1]; b = s.data[i * 4 + 2]; a = s.data[i * 4 + 3]; }
          else if (s.channels === 3) { r = s.data[i * 3]; g = s.data[i * 3 + 1]; b = s.data[i * 3 + 2]; }
          else if (s.channels === 2) { r = g = b = s.data[i * 2]; a = s.data[i * 2 + 1]; }
          else { r = g = b = s.data[i]; }
          const alpha = a / 255;
          out[i * 3] = Math.round(r * alpha + br * (1 - alpha));
          out[i * 3 + 1] = Math.round(g * alpha + bg * (1 - alpha));
          out[i * 3 + 2] = Math.round(b * alpha + bb * (1 - alpha));
        }
        return { ...s, data: out, channels: 3 };
      });
      return pipeline;
    },
    greyscale() {
      steps.push((s) => {
        const n = s.width * s.height;
        const out = Buffer.alloc(n);
        for (let i = 0; i < n; i++) {
          if (s.channels === 1) out[i] = s.data[i];
          else if (s.channels === 2) out[i] = s.data[i * 2];
          else {
            const o = i * s.channels;
            out[i] = Math.round(0.2126 * s.data[o] + 0.7152 * s.data[o + 1] + 0.0722 * s.data[o + 2]);
          }
        }
        return { ...s, data: out, channels: 1 };
      });
      return pipeline;
    },
    extract({ left, top, width, height }) {
      steps.push((s) => {
        const out = Buffer.alloc(width * height * s.channels);
        for (let y = 0; y < height; y++) {
          const srcRow = ((top + y) * s.width + left) * s.channels;
          const dstRow = y * width * s.channels;
          s.data.copy(out, dstRow, srcRow, srcRow + width * s.channels);
        }
        return { ...s, data: out, width, height };
      });
      return pipeline;
    },
    resize(width, height, opts) {
      const fit = (opts && opts.fit) || 'fill';
      const kernel = (opts && opts.kernel) || 'linear';
      const [br, bg, bb, ba] = parseColor(opts && opts.background);
      steps.push((s) => {
        if (fit === 'contain') {
          const scale = Math.min(width / s.width, height / s.height);
          const rw = Math.max(1, Math.round(s.width * scale));
          const rh = Math.max(1, Math.round(s.height * scale));
          const scaled = resizeRaw(s.data, s.width, s.height, s.channels, rw, rh, kernel);
          const out = Buffer.alloc(width * height * s.channels);
          for (let i = 0; i < width * height; i++) {
            const di = i * s.channels;
            if (s.channels === 1) out[di] = br;
            else if (s.channels === 2) { out[di] = br; out[di + 1] = ba; }
            else if (s.channels === 3) { out[di] = br; out[di + 1] = bg; out[di + 2] = bb; }
            else { out[di] = br; out[di + 1] = bg; out[di + 2] = bb; out[di + 3] = ba; }
          }
          const ox = Math.floor((width - rw) / 2);
          const oy = Math.floor((height - rh) / 2);
          for (let y = 0; y < rh; y++) {
            const sr = y * rw * s.channels;
            const dr = ((oy + y) * width + ox) * s.channels;
            scaled.copy(out, dr, sr, sr + rw * s.channels);
          }
          return { ...s, data: out, width, height };
        }
        return { ...s, data: resizeRaw(s.data, s.width, s.height, s.channels, width, height, kernel), width, height };
      });
      return pipeline;
    },
    png() { outFormat = 'png'; return pipeline; },
    jpeg() { outFormat = 'jpeg'; return pipeline; },
    raw() { outFormat = 'raw'; return pipeline; },
    async metadata() {
      if (input && typeof input === 'object' && !Buffer.isBuffer(input) && !(input instanceof Uint8Array) && input.create) {
        return { format: 'raw', width: input.create.width, height: input.create.height, channels: input.create.channels };
      }
      if (options && options.raw) {
        return { format: 'raw', width: options.raw.width, height: options.raw.height, channels: options.raw.channels };
      }
      const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
      const h = decodeHeader(buf);
      return { format: h.format, width: h.width, height: h.height, channels: h.channels, orientation: h.orientation };
    },
    async toBuffer(opts) {
      const res = runAll();
      let data;
      if (outFormat === 'raw') data = res.data;
      else if (outFormat === 'jpeg') data = encodeSynthJpeg(res.data, res.width, res.height, res.channels, outOrientation);
      else data = encodePng(res.data, res.width, res.height, res.channels, outOrientation);
      if (opts && opts.resolveWithObject) {
        return { data, info: { width: res.width, height: res.height, channels: res.channels, format: outFormat, size: data.length } };
      }
      return data;
    },
    destroy() {},
  };
  return pipeline;
}
syntheticSharp.versions = { sharp: '0.35.4' };
module.exports = syntheticSharp;
`;
