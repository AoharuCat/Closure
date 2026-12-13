import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deflateRawSync, gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../../../..');
const prepareScriptUrl = pathToFileURL(
  path.join(repoRoot, 'scripts/prepare-local-runtimes.mjs'),
).href;

type ZipEntrySpec = {
  name: string;
  content?: Buffer;
  method?: 0 | 8;
};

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

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildMinimalZip(entries: readonly ZipEntrySpec[]): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const raw = entry.content ?? Buffer.alloc(0);
    const method = entry.method ?? 0;
    const comp = method === 8 ? deflateRawSync(raw) : raw;
    const crc = crc32(raw);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(comp.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    const cdHeader = Buffer.alloc(46);
    cdHeader.writeUInt32LE(0x02014b50, 0);
    cdHeader.writeUInt16LE(20, 4);
    cdHeader.writeUInt16LE(20, 6);
    cdHeader.writeUInt16LE(0, 8);
    cdHeader.writeUInt16LE(method, 10);
    cdHeader.writeUInt32LE(crc, 16);
    cdHeader.writeUInt32LE(comp.length, 20);
    cdHeader.writeUInt32LE(raw.length, 24);
    cdHeader.writeUInt16LE(nameBuf.length, 28);
    cdHeader.writeUInt16LE(0, 30);
    cdHeader.writeUInt16LE(0, 32);
    cdHeader.writeUInt32LE(offset, 42);

    localParts.push(localHeader, nameBuf, comp);
    cdParts.push(cdHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + comp.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

describe('Micro P2-2: prepare-local-runtimes.mjs extractVerifiedZipSafe realExtractRoot & symlink escape guards', () => {
  const tempRoots: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(path.join(tmpdir(), prefix));
    tempRoots.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempRoots.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('extracts valid ZIP entries cleanly when extractDir lies beneath a symlinked / NTFS-junction parent directory', async () => {
    const mod = (await import(prepareScriptUrl)) as {
      extractVerifiedZipSafe: (
        zipPath: string,
        extractDir: string,
      ) => { entryCount: number; totalUncompressed: number };
    };

    const root = makeTempDir('prep-zip-link-');
    const realParent = path.join(root, 'real-parent');
    const linkParent = path.join(root, 'link-parent');
    mkdirSync(realParent, { recursive: true });
    symlinkSync(realParent, linkParent, process.platform === 'win32' ? 'junction' : 'dir');

    const zipPath = path.join(root, 'runtime.zip');
    const exePayload = Buffer.from('MZ-dummy-llama-server-binary-content');
    const licensePayload = Buffer.from('MIT License\nllama.cpp\n');
    writeFileSync(
      zipPath,
      buildMinimalZip([
        { name: 'bin/' },
        { name: 'bin/llama-server.exe', content: exePayload, method: 8 },
        { name: 'LICENSE', content: licensePayload, method: 0 },
      ]),
    );

    const extractViaLink = path.join(linkParent, 'extract-target');
    const result = mod.extractVerifiedZipSafe(zipPath, extractViaLink);
    expect(result.entryCount).toBe(2);
    expect(result.totalUncompressed).toBe(exePayload.length + licensePayload.length);
    expect(
      readFileSync(path.join(realParent, 'extract-target', 'bin', 'llama-server.exe')),
    ).toEqual(exePayload);
    expect(readFileSync(path.join(extractViaLink, 'LICENSE'))).toEqual(licensePayload);
  });

  it('blocks intermediate ancestor symlink / NTFS junction escape inside extractDir and blocks traversal segments', async () => {
    const mod = (await import(prepareScriptUrl)) as {
      extractVerifiedZipSafe: (
        zipPath: string,
        extractDir: string,
      ) => { entryCount: number; totalUncompressed: number };
    };

    const root = makeTempDir('prep-zip-escape-');
    const extractDir = path.join(root, 'extract');
    const outsideDir = path.join(root, 'outside');
    mkdirSync(extractDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    // Plant an intermediate directory symlink/junction escaping outside extractDir
    symlinkSync(
      outsideDir,
      path.join(extractDir, 'bin'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    const escapeZip = path.join(root, 'nested.zip');
    writeFileSync(
      escapeZip,
      buildMinimalZip([{ name: 'bin/pwn.txt', content: Buffer.from('escaped'), method: 0 }]),
    );
    expect(() => mod.extractVerifiedZipSafe(escapeZip, extractDir)).toThrow(/安全阻断/);
    expect(existsSync(path.join(outsideDir, 'pwn.txt'))).toBe(false);

    // Relative traversal segment inside ZIP entry remains blocked
    const zipSlipPath = path.join(root, 'zipslip.zip');
    writeFileSync(
      zipSlipPath,
      buildMinimalZip([{ name: '../outside.txt', content: Buffer.from('bad'), method: 0 }]),
    );
    expect(() => mod.extractVerifiedZipSafe(zipSlipPath, path.join(root, 'fresh-extract'))).toThrow(
      /路径穿越/,
    );
  });

  it('P0-1 regression: extractVerifiedTarSafe accepts 10 KiB (18 trailing zero blocks) GNU tar padding and rejects non-zero trailing bytes', async () => {
    const mod = (await import(prepareScriptUrl)) as {
      extractVerifiedTarSafe: (
        archivePath: string,
        extractDir: string,
      ) => Promise<{
        entryCount: number;
        totalUncompressed: number;
        materializedSymlinks: number;
        format: string;
      }>;
    };

    const writeOctal = (buf: Buffer, offset: number, len: number, val: number) => {
      const s = val.toString(8).padStart(len - 1, '0');
      buf.write(s.slice(-(len - 1)), offset, len - 1, 'ascii');
      buf[offset + len - 1] = 0;
    };

    const payload = Buffer.from('\x7fELF-prepare-gnu-tar-10k');
    const header = Buffer.alloc(512, 0);
    header.write('llama-server', 0, 100, 'utf8');
    writeOctal(header, 100, 8, 0o755);
    writeOctal(header, 108, 8, 0);
    writeOctal(header, 116, 8, 0);
    writeOctal(header, 124, 12, payload.byteLength);
    writeOctal(header, 136, 12, Math.floor(Date.now() / 1000));
    header.fill(0x20, 148, 156);
    header[156] = '0'.charCodeAt(0);
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += header[i]!;
    writeOctal(header, 148, 7, sum);
    header[155] = 0x20;

    const entryBlocks = Buffer.concat([
      header,
      payload,
      Buffer.alloc(512 - (payload.byteLength % 512), 0),
    ]);
    // 10 KiB record = 20 blocks (1 header + 1 data + 18 trailing zero blocks)
    const padded10kTar = Buffer.concat([entryBlocks, Buffer.alloc(18 * 512, 0)]);
    expect(padded10kTar.byteLength).toBe(10 * 1024);

    const root = makeTempDir('prep-tar-10k-');
    const goodTarGz = path.join(root, 'gnu-10k.tar.gz');
    writeFileSync(goodTarGz, gzipSync(padded10kTar));
    const goodOut = path.join(root, 'out-good');
    const res = await mod.extractVerifiedTarSafe(goodTarGz, goodOut);
    expect(res.format).toBe('tar.gz');
    expect(res.entryCount).toBe(1);
    expect(res.totalUncompressed).toBe(payload.byteLength);
    expect(readFileSync(path.join(goodOut, 'llama-server'))).toEqual(payload);

    // Non-zero byte in same chunk after 2nd zero block MUST fail
    const badTar = Buffer.from(padded10kTar);
    badTar[entryBlocks.byteLength + 1024 + 13] = 0xff;
    const badTarGz = path.join(root, 'bad-tail.tar.gz');
    writeFileSync(badTarGz, gzipSync(badTar));
    await expect(mod.extractVerifiedTarSafe(badTarGz, path.join(root, 'out-bad'))).rejects.toThrow(
      /tar-invalid-archive|非零垃圾数据/,
    );
  });
});
