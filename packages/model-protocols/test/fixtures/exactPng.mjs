// 确定性合成 PNG 生成器（vendored 2026-10-20 依赖现代化 fixture 便携化）。
// 来源：.trellis/tasks/10-11-cli-bridge-core-agy/research/agy135-original-carrier-20261015/png.mjs
// （上游 scope：「Valid deterministic pixel PNGs for synthetic boundary controls. No input transform.」）
// 迁移原因：原 test/claudeCodeCliMedia.test.ts 直接读研究目录里的历史 fixture 文件
// （fixture-history-8383999.png / vision-fixture.png），该路径在正常 checkout/CI 不存在——
// 常开回归的 fixture 必须是可移植、可追踪、可复现的输入。exactPng 按字节长度确定性
// 构造 CRC/像素完全合法的 PNG，8383999 字节输出 sha256 与研究目录历史 receipt
// （fixture-history-8383999.json）pin a2f38970…d80d2e2f 逐位一致（生成器即原件来源）。
import { inflateSync } from 'node:zlib';

const table = Array.from({ length: 256 }, (_, n) => {
  for (let i = 0; i < 8; i++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});
const crc = (bytes) => {
  let n = 0xffffffff;
  for (const byte of bytes) n = table[(n ^ byte) & 255] ^ (n >>> 8);
  return (n ^ 0xffffffff) >>> 0;
};
const chunk = (type, bytes) => {
  const tag = Buffer.from(type),
    length = Buffer.alloc(4),
    check = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  check.writeUInt32BE(crc(Buffer.concat([tag, bytes])));
  return Buffer.concat([length, tag, bytes, check]);
};

function storedZlib(raw) {
  const chunks = [Buffer.from([0x78, 0x01])];
  let a = 1,
    b = 0;
  for (const byte of raw) {
    a = (a + byte) % 65521;
    b = (b + a) % 65521;
  }
  for (let offset = 0; offset < raw.length; offset += 65535) {
    const length = Math.min(65535, raw.length - offset),
      head = Buffer.alloc(5);
    head[0] = offset + length === raw.length ? 1 : 0;
    head.writeUInt16LE(length, 1);
    head.writeUInt16LE(~length & 65535, 3);
    chunks.push(head, raw.subarray(offset, offset + length));
  }
  const adler = Buffer.alloc(4);
  adler.writeUInt32BE(((b << 16) | a) >>> 0);
  return Buffer.concat([...chunks, adler]);
}

export function exactPng(length) {
  for (let blocks = 1; blocks <= 129; blocks++) {
    const rawSize = length - 63 - 5 * blocks;
    if (rawSize <= 0 || Math.ceil(rawSize / 65535) !== blocks) continue;
    for (const channels of [3, 4])
      for (let height = 1; height <= 4096; height++) {
        const rowSize = rawSize / height,
          width = (rowSize - 1) / channels;
        if (!Number.isInteger(width) || width < 1 || width > 4096) continue;
        const raw = Buffer.alloc(rawSize);
        for (let y = 0; y < height; y++)
          for (let x = 1; x < rowSize; x++) raw[y * rowSize + x] = (x * 17 + y * 31) & 255;
        const header = Buffer.alloc(13);
        header.writeUInt32BE(width);
        header.writeUInt32BE(height, 4);
        header[8] = 8;
        header[9] = channels === 3 ? 2 : 6;
        const png = Buffer.concat([
          Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
          chunk('IHDR', header),
          chunk('IDAT', storedZlib(raw)),
          chunk('IEND', Buffer.alloc(0)),
        ]);
        if (png.length !== length) throw new Error('generated-png-length');
        validatePng(png);
        return png;
      }
  }
  throw new Error('no-valid-png-dimensions-for-size');
}

export function validatePng(png) {
  if (!png.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])))
    throw new Error('png-signature');
  let at = 8,
    width,
    height,
    channels;
  const data = [],
    kinds = [];
  while (at < png.length) {
    const n = png.readUInt32BE(at),
      type = png.subarray(at + 4, at + 8).toString(),
      bytes = png.subarray(at + 8, at + 8 + n);
    if (
      at + 12 + n > png.length ||
      png.readUInt32BE(at + 8 + n) !== crc(png.subarray(at + 4, at + 8 + n))
    )
      throw new Error('png-crc');
    kinds.push(type);
    if (type === 'IHDR') {
      width = bytes.readUInt32BE();
      height = bytes.readUInt32BE(4);
      channels = bytes[9] === 2 ? 3 : bytes[9] === 6 ? 4 : 0;
    }
    if (type === 'IDAT') data.push(bytes);
    at += n + 12;
  }
  const raw = inflateSync(Buffer.concat(data));
  if (
    at !== png.length ||
    kinds[0] !== 'IHDR' ||
    kinds.at(-1) !== 'IEND' ||
    !channels ||
    raw.length !== height * (width * channels + 1)
  )
    throw new Error('png-pixel-shape');
  for (let y = 0; y < height; y++)
    if (raw[y * (width * channels + 1)] !== 0) throw new Error('png-filter');
  return {
    width,
    height,
    channels,
    decodedPixelBytes: raw.length,
    validChunksAndPixels: true,
    byteLength: png.length,
  };
}
