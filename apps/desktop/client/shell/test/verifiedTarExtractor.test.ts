import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import JSZip from 'jszip';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ArtifactSecurityError,
  detectArchiveFormat,
  extractVerifiedArchive,
  extractVerifiedTarArchive,
} from '@closure/shell-core/tools/verifiedArtifactDownloader';
import {
  OFFICIAL_LLAMA_RUNTIME_MATRIX,
  OFFICIAL_LLAMA_RUNTIME_WIN32_X64,
  downloadLlamaRuntime,
  resolveOfficialLlamaRuntimeArtifact,
  resolveOfficialLlamaRuntimeSpec,
} from '@closure/pi-runtime-host/model/localLlama/llamaRuntimeDownloader';
import {
  LocalLlamaError,
  localLlamaCatalogSchema,
} from '@closure/shell-core/model/localLlama/catalog';
import {
  FFMPEG_LINUX_ARM64_TAR_XZ_URLS,
  FFMPEG_LINUX_X64_TAR_XZ_URLS,
  _resetManagedToolsStateForTest,
  _setManagedToolsDepsForTest,
  _setManagedToolsRootForTest,
  getManagedToolsStatus,
  runManagedToolAction,
} from '@closure/media-research/research/managedTools';
import { rmBestEffort } from './rmBestEffort';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../../../..');
const prepareScriptUrl = pathToFileURL(
  path.join(repoRoot, 'scripts/prepare-local-runtimes.mjs'),
).href;

interface TarEntryInput {
  readonly name: string;
  readonly type?: '0' | '1' | '2' | '3' | '4' | '5' | '6' | 'x' | 'L' | 'K';
  readonly mode?: number;
  readonly content?: Buffer;
  readonly linkname?: string;
  readonly prefix?: string;
  readonly corruptChecksum?: boolean;
}

function writeOctal(buf: Buffer, offset: number, length: number, value: number): void {
  const str = value.toString(8).padStart(length - 1, '0');
  buf.write(str.slice(-(length - 1)), offset, length - 1, 'ascii');
  buf[offset + length - 1] = 0;
}

function buildTarHeader(entry: TarEntryInput): Buffer {
  const header = Buffer.alloc(512, 0);
  const contentLen = entry.content?.byteLength ?? 0;
  header.write(entry.name.slice(0, 100), 0, 100, 'utf8');
  writeOctal(header, 100, 8, entry.mode ?? (entry.type === '5' ? 0o755 : 0o644));
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, contentLen);
  writeOctal(header, 136, 12, Math.floor(Date.now() / 1000));
  header.fill(0x20, 148, 156);
  header[156] = (entry.type ?? '0').charCodeAt(0);
  if (entry.linkname) {
    header.write(entry.linkname.slice(0, 100), 157, 100, 'utf8');
  }
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  if (entry.prefix) {
    header.write(entry.prefix.slice(0, 155), 345, 155, 'utf8');
  }

  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += header[i]!;
  if (entry.corruptChecksum) sum += 1;
  writeOctal(header, 148, 7, sum);
  header[155] = 0x20;
  return header;
}

function buildPaxRecord(key: string, value: string): Buffer {
  const body = ` ${key}=${value}\n`;
  const bodyBytes = Buffer.byteLength(body, 'utf8');
  let len = bodyBytes + 1;
  while (Buffer.byteLength(String(len), 'ascii') + bodyBytes !== len) {
    len = Buffer.byteLength(String(len), 'ascii') + bodyBytes;
  }
  return Buffer.from(`${len}${body}`, 'utf8');
}

function buildTarBuffer(entries: readonly TarEntryInput[]): Buffer {
  const parts: Buffer[] = [];
  for (const entry of entries) {
    parts.push(buildTarHeader(entry));
    if (entry.content && entry.content.byteLength > 0) {
      parts.push(entry.content);
      const rem = entry.content.byteLength % 512;
      if (rem !== 0) parts.push(Buffer.alloc(512 - rem, 0));
    }
  }
  parts.push(Buffer.alloc(1024, 0));
  return Buffer.concat(parts);
}

function assertZeroSymlinksAndNlinkOne(rootDir: string): string[] {
  const files: string[] = [];
  const walk = (dir: string, prefix = '') => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const st = lstatSync(full);
      expect(st.isSymbolicLink()).toBe(false);
      if (st.isDirectory()) {
        walk(full, rel);
      } else {
        expect(st.isFile()).toBe(true);
        expect(st.nlink).toBe(1);
        files.push(rel);
      }
    }
  };
  walk(rootDir);
  return files.sort();
}

function sha256Hex(data: Buffer | Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

describe('verifiedTarExtractor, extractVerifiedArchive, OFFICIAL_LLAMA_RUNTIME_MATRIX & Linux BtbN ffmpeg .tar.xz', () => {
  const tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    vi.restoreAllMocks();
    _resetManagedToolsStateForTest();
    _setManagedToolsDepsForTest(null);
    _setManagedToolsRootForTest(null);
    while (tempDirs.length > 0) {
      rmBestEffort(tempDirs.pop()!);
    }
  });

  it('extracts .tar.gz purely in Node (ustar + PAX), strips setuid/setgid/sticky modes, and filters macOS junk', async () => {
    const root = makeTempDir('closure-targz-ok-');
    const archivePath = path.join(root, 'payload.tar.gz');
    const destDir = path.join(root, 'out');
    const longRelPath = `deep/${'segment_'.repeat(16)}long-file.txt`;

    const paxPayload = Buffer.concat([buildPaxRecord('path', longRelPath)]);
    const tarBuf = buildTarBuffer([
      { name: './', type: '5' },
      { name: './bin/', type: '5' },
      {
        name: './bin/llama-server',
        type: '0',
        mode: 0o4755,
        content: Buffer.from('\x7fELF-llama-server'),
      },
      { name: './bin/helper', type: '0', mode: 0o2711, content: Buffer.from('\x7fELF-helper') },
      { name: './README.txt', type: '0', mode: 0o1644, content: Buffer.from('hello-tar') },
      { name: './.DS_Store', type: '0', mode: 0o644, content: Buffer.from('junk-ds') },
      { name: './__MACOSX/._README.txt', type: '0', mode: 0o644, content: Buffer.from('junk-ad') },
      { name: 'PaxHeaders/long', type: 'x', content: paxPayload },
      {
        name: 'truncated-placeholder',
        type: '0',
        mode: 0o644,
        content: Buffer.from('pax-long-content'),
      },
    ]);
    writeFileSync(archivePath, gzipSync(tarBuf));

    expect(detectArchiveFormat(archivePath)).toBe('tar.gz');

    const recordedModes = new Map<string, number | undefined>();
    const res = await extractVerifiedArchive(archivePath, destDir, {
      platform: 'linux',
      writeFileFn: (outPath, data, opts) => {
        const mode = typeof opts === 'object' && opts !== null ? opts.mode : undefined;
        recordedModes.set(path.relative(destDir, outPath).replace(/\\/g, '/'), mode);
        mkdirSync(path.dirname(outPath), { recursive: true });
        writeFileSync(outPath, data);
      },
    });

    expect(res.format).toBe('tar.gz');
    expect(res.extractedFiles).toBe(4);
    expect(res.materializedSymlinks).toBe(0);
    expect(recordedModes.get('bin/llama-server')).toBe(0o755);
    expect(recordedModes.get('bin/helper')).toBe(0o755);
    expect(recordedModes.get('README.txt')).toBeUndefined();
    expect(recordedModes.get(longRelPath)).toBeUndefined();
    expect(existsSync(path.join(destDir, '.DS_Store'))).toBe(false);
    expect(existsSync(path.join(destDir, '__MACOSX'))).toBe(false);
    expect(readFileSync(path.join(destDir, longRelPath), 'utf8')).toBe('pax-long-content');
  });

  it('enforces maxEntries, maxSingleEntryBytes, maxUncompressedBytes, path traversal, special nodes, hard links, and default symlink block', async () => {
    const root = makeTempDir('closure-tar-sec-');

    const writeTarGz = (name: string, entries: readonly TarEntryInput[]): string => {
      const p = path.join(root, name);
      writeFileSync(p, gzipSync(buildTarBuffer(entries)));
      return p;
    };

    // Absolute path
    await expect(
      extractVerifiedTarArchive(
        writeTarGz('abs.tar.gz', [{ name: '/etc/passwd', content: Buffer.from('x') }]),
        path.join(root, 'out-abs'),
      ),
    ).rejects.toMatchObject({ name: 'ArtifactSecurityError', code: 'tar-unsafe-path' });

    // Path traversal (..)
    await expect(
      extractVerifiedTarArchive(
        writeTarGz('trav.tar.gz', [{ name: 'bin/../../escape.so', content: Buffer.from('x') }]),
        path.join(root, 'out-trav'),
      ),
    ).rejects.toMatchObject({ name: 'ArtifactSecurityError', code: 'tar-unsafe-path' });

    // Hard link ('1'), char device ('3'), block device ('4'), FIFO ('6')
    for (const badType of ['1', '3', '4', '6'] as const) {
      await expect(
        extractVerifiedTarArchive(
          writeTarGz(`bad-${badType}.tar.gz`, [
            { name: 'node', type: badType, linkname: 'target' },
          ]),
          path.join(root, `out-bad-${badType}`),
        ),
      ).rejects.toMatchObject({ name: 'ArtifactSecurityError', code: 'tar-unsupported-entry' });
    }

    // Corrupt header checksum
    await expect(
      extractVerifiedTarArchive(
        writeTarGz('bad-sum.tar.gz', [
          { name: 'ok.txt', content: Buffer.from('x'), corruptChecksum: true },
        ]),
        path.join(root, 'out-sum'),
      ),
    ).rejects.toMatchObject({ name: 'ArtifactSecurityError', code: 'tar-invalid-archive' });

    // Default mode rejects even valid SONAME symlinks
    await expect(
      extractVerifiedTarArchive(
        writeTarGz('sym-default.tar.gz', [
          { name: 'libllama.so.0.1', content: Buffer.from('ELF') },
          { name: 'libllama.so', type: '2', linkname: 'libllama.so.0.1' },
        ]),
        path.join(root, 'out-sym-default'),
      ),
    ).rejects.toMatchObject({ name: 'ArtifactSecurityError', code: 'tar-symlink-blocked' });

    // Bounds: maxEntries
    await expect(
      extractVerifiedTarArchive(
        writeTarGz('entries.tar.gz', [
          { name: 'a.txt', content: Buffer.from('a') },
          { name: 'b.txt', content: Buffer.from('b') },
          { name: 'c.txt', content: Buffer.from('c') },
        ]),
        path.join(root, 'out-entries'),
        { maxEntries: 2 },
      ),
    ).rejects.toMatchObject({ name: 'ArtifactSecurityError', code: 'tar-bounds-exceeded' });

    // Bounds: maxSingleEntryBytes
    await expect(
      extractVerifiedTarArchive(
        writeTarGz('single.tar.gz', [{ name: 'big.bin', content: Buffer.alloc(1024, 0x41) }]),
        path.join(root, 'out-single'),
        { maxSingleEntryBytes: 512 },
      ),
    ).rejects.toMatchObject({ name: 'ArtifactSecurityError', code: 'tar-bounds-exceeded' });

    // Bounds: maxUncompressedBytes
    await expect(
      extractVerifiedTarArchive(
        writeTarGz('total.tar.gz', [
          { name: 'a.bin', content: Buffer.alloc(600, 0x41) },
          { name: 'b.bin', content: Buffer.alloc(600, 0x42) },
        ]),
        path.join(root, 'out-total'),
        { maxUncompressedBytes: 1000 },
      ),
    ).rejects.toMatchObject({ name: 'ArtifactSecurityError', code: 'tar-bounds-exceeded' });
  });

  it('materializes same-dir .so/.dylib SONAME symlink chains as nlink===1 regular files while rejecting cross-dir, non-SONAME, cyclic, and dangling symlinks', async () => {
    const root = makeTempDir('closure-tar-soname-');
    const writeTarGz = (name: string, entries: readonly TarEntryInput[]): string => {
      const p = path.join(root, name);
      writeFileSync(p, gzipSync(buildTarBuffer(entries)));
      return p;
    };

    // Valid Linux multi-hop SONAME chain (ordered link-before-target too!) + macOS dylib chain
    const libPayload = Buffer.from('\x7fELF-real-libllama-payload');
    const dylibPayload = Buffer.from('MACHO-real-libggml-payload');
    const validPath = writeTarGz('soname-valid.tar.gz', [
      { name: 'lib/libllama.so', type: '2', linkname: 'libllama.so.0' },
      { name: 'lib/libllama.so.0', type: '2', linkname: './libllama.so.0.1' },
      { name: 'lib/libllama.so.0.1', type: '0', mode: 0o755, content: libPayload },
      { name: 'mac/libggml.dylib', type: '2', linkname: 'libggml.0.dylib' },
      { name: 'mac/libggml.0.dylib', type: '0', mode: 0o755, content: dylibPayload },
    ]);

    const outValid = path.join(root, 'out-valid');
    const res = await extractVerifiedArchive(validPath, outValid, {
      materializeSameDirSonameSymlinks: true,
    });
    expect(res.extractedFiles).toBe(5);
    expect(res.materializedSymlinks).toBe(3);

    const diskFiles = assertZeroSymlinksAndNlinkOne(outValid);
    expect(diskFiles).toEqual([
      'lib/libllama.so',
      'lib/libllama.so.0',
      'lib/libllama.so.0.1',
      'mac/libggml.0.dylib',
      'mac/libggml.dylib',
    ]);
    expect(readFileSync(path.join(outValid, 'lib', 'libllama.so'))).toEqual(libPayload);
    expect(readFileSync(path.join(outValid, 'lib', 'libllama.so.0'))).toEqual(libPayload);
    expect(readFileSync(path.join(outValid, 'mac', 'libggml.dylib'))).toEqual(dylibPayload);

    // Reject cross-directory symlink
    await expect(
      extractVerifiedTarArchive(
        writeTarGz('cross-dir.tar.gz', [
          { name: 'libllama.so.0', content: libPayload },
          { name: 'sub/libllama.so', type: '2', linkname: '../libllama.so.0' },
        ]),
        path.join(root, 'out-cross'),
        { materializeSameDirSonameSymlinks: true },
      ),
    ).rejects.toMatchObject({ code: 'tar-symlink-blocked' });

    // Reject non-SONAME symlink
    await expect(
      extractVerifiedTarArchive(
        writeTarGz('non-soname.tar.gz', [
          { name: 'llama-server', content: Buffer.from('bin') },
          { name: 'evil-link', type: '2', linkname: 'llama-server' },
        ]),
        path.join(root, 'out-non-soname'),
        { materializeSameDirSonameSymlinks: true },
      ),
    ).rejects.toMatchObject({ code: 'tar-symlink-blocked' });

    // Reject self-cycle and mutual cycle
    await expect(
      extractVerifiedTarArchive(
        writeTarGz('self-loop.tar.gz', [{ name: 'liba.so', type: '2', linkname: 'liba.so' }]),
        path.join(root, 'out-self-loop'),
        { materializeSameDirSonameSymlinks: true },
      ),
    ).rejects.toMatchObject({ code: 'tar-symlink-blocked' });

    await expect(
      extractVerifiedTarArchive(
        writeTarGz('mutual-loop.tar.gz', [
          { name: 'liba.so', type: '2', linkname: 'libb.so' },
          { name: 'libb.so', type: '2', linkname: 'liba.so' },
        ]),
        path.join(root, 'out-mutual-loop'),
        { materializeSameDirSonameSymlinks: true },
      ),
    ).rejects.toMatchObject({ code: 'tar-symlink-blocked' });

    // Reject dangling SONAME symlink
    await expect(
      extractVerifiedTarArchive(
        writeTarGz('dangling.tar.gz', [
          { name: 'libllama.so', type: '2', linkname: 'libllama.so.99' },
        ]),
        path.join(root, 'out-dangling'),
        { materializeSameDirSonameSymlinks: true },
      ),
    ).rejects.toMatchObject({ code: 'tar-symlink-blocked' });

    // Enforce cumulative byte limit across materialized copies (prevents symlink amplification bomb)
    await expect(
      extractVerifiedTarArchive(
        writeTarGz('amp.tar.gz', [
          { name: 'libbig.so.0.1', content: Buffer.alloc(600, 0x55) },
          { name: 'libbig.so.0', type: '2', linkname: 'libbig.so.0.1' },
          { name: 'libbig.so', type: '2', linkname: 'libbig.so.0' },
        ]),
        path.join(root, 'out-amp'),
        { materializeSameDirSonameSymlinks: true, maxUncompressedBytes: 1500 },
      ),
    ).rejects.toMatchObject({ code: 'tar-bounds-exceeded' });
  });

  it('sniffs .tar.xz magic, returns tar-xz-unavailable when xz is missing, and extracts .tar.xz streams cleanly via controlled xz pipe', async () => {
    const root = makeTempDir('closure-tarxz-');
    const xzArchivePath = path.join(root, 'ffmpeg-linux.tar.xz');
    // Write valid XZ magic header so format sniffer selects 'tar.xz'
    writeFileSync(xzArchivePath, Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00, 0x00, 0x01]));
    expect(detectArchiveFormat(xzArchivePath)).toBe('tar.xz');

    const unknownPath = path.join(root, 'mystery.bin');
    writeFileSync(unknownPath, Buffer.from('not-an-archive'));
    expect(detectArchiveFormat(unknownPath)).toBeNull();
    await expect(
      extractVerifiedArchive(unknownPath, path.join(root, 'out-unk')),
    ).rejects.toMatchObject({
      code: 'archive-unsupported-format',
    });

    // Missing xz executable -> clear tar-xz-unavailable error code
    await expect(
      extractVerifiedArchive(xzArchivePath, path.join(root, 'out-no-xz'), {
        xzExecutable: 'definitely-missing-xz-binary-closure-test',
      }),
    ).rejects.toMatchObject({
      name: 'ArtifactSecurityError',
      code: 'tar-xz-unavailable',
    });

    // Controlled .tar.xz extraction via xzDecompressStreamFn DI seam
    const tarStreamPayload = buildTarBuffer([
      {
        name: 'ffmpeg-master-latest-linux64-gpl/bin/ffmpeg',
        type: '0',
        mode: 0o755,
        content: Buffer.from('\x7fELF-ffmpeg'),
      },
      {
        name: 'ffmpeg-master-latest-linux64-gpl/bin/ffprobe',
        type: '0',
        mode: 0o755,
        content: Buffer.from('\x7fELF-ffprobe'),
      },
    ]);
    const outXz = path.join(root, 'out-xz-ok');
    const killSpy = vi.fn();
    const res = await extractVerifiedArchive(xzArchivePath, outXz, {
      xzDecompressStreamFn: async () => ({
        stream: Readable.from([tarStreamPayload.subarray(0, 700), tarStreamPayload.subarray(700)]),
        waitForExit: async () => {},
        kill: killSpy,
      }),
    });
    expect(res.format).toBe('tar.xz');
    expect(res.extractedFiles).toBe(2);
    expect(killSpy).not.toHaveBeenCalled();
    expect(
      readFileSync(
        path.join(outXz, 'ffmpeg-master-latest-linux64-gpl', 'bin', 'ffmpeg'),
      ).toString(),
    ).toBe('\x7fELF-ffmpeg');

    // Non-zero exit from xz surfaces tar-xz-decompression-failed
    await expect(
      extractVerifiedArchive(xzArchivePath, path.join(root, 'out-xz-fail'), {
        xzDecompressStreamFn: async () => ({
          stream: Readable.from([tarStreamPayload]),
          waitForExit: async () => {
            throw new ArtifactSecurityError('tar-xz-decompression-failed', 'xz exit 1');
          },
          kill: vi.fn(),
        }),
      }),
    ).rejects.toMatchObject({ code: 'tar-xz-decompression-failed' });
  });

  it('exposes honest multi-platform OFFICIAL_LLAMA_RUNTIME_MATRIX (win32-x64 calibrated untouched; non-win32 Fail-Closed) and completes full Linux .tar.gz + SONAME chain downloadLlamaRuntime flow', async () => {
    // 1. Verify win32-x64 calibration is 100% preserved
    expect(OFFICIAL_LLAMA_RUNTIME_MATRIX['win32-x64-cpu']).toMatchObject({
      checksumCalibrated: true,
      expectedBytes: OFFICIAL_LLAMA_RUNTIME_WIN32_X64.expectedBytes,
      expectedSha256: OFFICIAL_LLAMA_RUNTIME_WIN32_X64.expectedSha256,
      assetName: 'llama-b12676-bin-win-cpu-x64.zip',
      archiveFormat: 'zip',
      gpuLayers: 0,
    });
    expect(resolveOfficialLlamaRuntimeArtifact('win32', 'x64')).toBe(
      OFFICIAL_LLAMA_RUNTIME_WIN32_X64,
    );

    // 2. Verify all non-calibrated targets explicitly report checksumCalibrated: false and Fail-Closed
    for (const key of [
      'linux-x64-cpu',
      'linux-x64-vulkan',
      'linux-arm64-cpu',
      'darwin-arm64-metal',
      'darwin-x64-cpu',
    ] as const) {
      const entry = OFFICIAL_LLAMA_RUNTIME_MATRIX[key];
      expect(entry.checksumCalibrated).toBe(false);
      expect(entry.expectedSha256).toBeNull();
      expect(entry.expectedBytes).toBeNull();
    }
    expect(resolveOfficialLlamaRuntimeSpec('linux', 'x64', 'vulkan').gpuLayers).toBe(99);
    expect(resolveOfficialLlamaRuntimeSpec('linux', 'x64', 'cpu').gpuLayers).toBe(0);
    expect(resolveOfficialLlamaRuntimeSpec('linux', 'arm64').target).toEqual({
      platform: 'linux',
      arch: 'arm64',
      backend: 'cpu',
    });

    expect(() => resolveOfficialLlamaRuntimeArtifact('linux', 'x64')).toThrow(LocalLlamaError);
    expect(() => resolveOfficialLlamaRuntimeArtifact('linux', 'x64')).toThrow(
      /runtime-checksum-uncalibrated/,
    );
    expect(() => resolveOfficialLlamaRuntimeArtifact('linux', 'x64', 'vulkan')).toThrow(
      /runtime-checksum-uncalibrated/,
    );
    expect(() => resolveOfficialLlamaRuntimeArtifact('linux', 'arm64')).toThrow(
      /runtime-checksum-uncalibrated/,
    );
    expect(() => resolveOfficialLlamaRuntimeArtifact('darwin', 'arm64')).toThrow(
      /macos-runtime-checksum-uncalibrated/,
    );
    expect(() => resolveOfficialLlamaRuntimeArtifact('darwin', 'x64')).toThrow(
      /macos-runtime-checksum-uncalibrated/,
    );

    // 3. Full end-to-end downloadLlamaRuntime with a real .tar.gz containing libllama.so -> libllama.so.0 -> libllama.so.0.1
    const root = makeTempDir('closure-llama-targz-e2e-');
    const baseDir = path.join(root, 'local-llama');
    const serverBytes = Buffer.from('\x7fELF-linux-vulkan-llama-server');
    const libBytes = Buffer.from('\x7fELF-libllama-shared-object-0.1');
    const licenseBytes = Buffer.from('MIT License\nllama.cpp\n');
    const tarGzBytes = gzipSync(
      buildTarBuffer([
        { name: 'llama-server', type: '0', mode: 0o755, content: serverBytes },
        { name: 'libllama.so.0.1', type: '0', mode: 0o755, content: libBytes },
        { name: 'libllama.so.0', type: '2', linkname: 'libllama.so.0.1' },
        { name: 'libllama.so', type: '2', linkname: 'libllama.so.0' },
        { name: 'LICENSE', type: '0', mode: 0o644, content: licenseBytes },
      ]),
    );

    const injectedLinuxArtifact = {
      tag: 'b12676',
      buildId: 'ggml-org/llama.cpp@b12676',
      assetName: 'llama-b12676-bin-ubuntu-vulkan-x64.tar.gz',
      url: 'https://github.com/ggml-org/llama.cpp/releases/download/b12676/llama-b12676-bin-ubuntu-vulkan-x64.tar.gz',
      expectedBytes: tarGzBytes.byteLength,
      expectedSha256: sha256Hex(tarGzBytes),
      target: { platform: 'linux' as const, arch: 'x64' as const, backend: 'vulkan' as const },
      executableName: 'llama-server',
    };

    const result = await downloadLlamaRuntime({
      baseDir,
      artifact: injectedLinuxArtifact,
      guard: async () => {},
      fetchFn: async () =>
        new Response(tarGzBytes, {
          status: 200,
          headers: { 'content-length': String(tarGzBytes.byteLength) },
        }),
    });

    expect(result.catalog.target).toEqual({ platform: 'linux', arch: 'x64', backend: 'vulkan' });
    expect(result.catalog.gpuLayers).toBe(99);
    expect(localLlamaCatalogSchema.safeParse(result.catalog).success).toBe(true);
    expect(result.catalog.runtimeFiles.map((f) => f.path)).toEqual([
      'LICENSE',
      'libllama.so',
      'libllama.so.0',
      'libllama.so.0.1',
      'llama-server',
    ]);

    // Zero symlinks left on disk and every file has nlink === 1
    const diskFiles = assertZeroSymlinksAndNlinkOne(result.runtimeRoot);
    expect(diskFiles).toEqual([
      'LICENSE',
      'libllama.so',
      'libllama.so.0',
      'libllama.so.0.1',
      'llama-server',
    ]);
    expect(readFileSync(path.join(result.runtimeRoot, 'libllama.so'))).toEqual(libBytes);
    expect(readFileSync(path.join(result.runtimeRoot, 'libllama.so.0'))).toEqual(libBytes);
  });

  it('wires Linux BtbN ffmpeg .tar.xz (x64/arm64) in managedTools with official checksums.sha256 verification and extractVerifiedArchive', async () => {
    expect(FFMPEG_LINUX_X64_TAR_XZ_URLS).toEqual([
      'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-linux64-gpl.tar.xz',
    ]);
    expect(FFMPEG_LINUX_ARM64_TAR_XZ_URLS).toEqual([
      'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-linuxarm64-gpl.tar.xz',
    ]);

    const root = makeTempDir('closure-linux-ffmpeg-xz-');
    _setManagedToolsRootForTest(root);
    _resetManagedToolsStateForTest();

    const fakeXzArchiveBytes = Buffer.concat([
      Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]),
      Buffer.from('synthetic-btbn-linux64-ffmpeg-xz-payload'),
    ]);
    const fakeXzSha = sha256Hex(fakeXzArchiveBytes);
    const innerTar = buildTarBuffer([
      {
        name: 'ffmpeg-master-latest-linux64-gpl/bin/ffmpeg',
        type: '0',
        mode: 0o755,
        content: Buffer.from('\x7fELF-btbn-ffmpeg'),
      },
      {
        name: 'ffmpeg-master-latest-linux64-gpl/bin/ffprobe',
        type: '0',
        mode: 0o755,
        content: Buffer.from('\x7fELF-btbn-ffprobe'),
      },
    ]);

    const requestedUrls: string[] = [];
    _setManagedToolsDepsForTest({
      platform: 'linux',
      arch: 'x64',
      homedir: path.join(root, 'home'),
      env: { PATH: '' },
      systemFallbackDirs: [],
      githubMirrorPrefixes: [''],
      verifyExecFn: async (exe) => `${path.basename(exe)} ok`,
      archiveExtractOptions: {
        xzDecompressStreamFn: async (archivePath) => {
          expect(archivePath.endsWith('.tar.xz')).toBe(true);
          return {
            stream: Readable.from([innerTar]),
            waitForExit: async () => {},
            kill: () => {},
          };
        },
      },
      fetchFn: async (url) => {
        requestedUrls.push(url);
        if (
          url === 'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/checksums.sha256'
        ) {
          return new Response(`${fakeXzSha}  ffmpeg-master-latest-linux64-gpl.tar.xz\n`, {
            status: 200,
          });
        }
        if (
          url ===
          'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-linux64-gpl.tar.xz'
        ) {
          return new Response(fakeXzArchiveBytes, {
            status: 200,
            headers: { 'content-length': String(fakeXzArchiveBytes.byteLength) },
          });
        }
        return new Response('not found', { status: 404 });
      },
    });

    const before = await getManagedToolsStatus({ force: true });
    expect(before.tools.ffmpeg.canDownload).toBe(true);

    const after = await runManagedToolAction({ action: 'download', toolId: 'ffmpeg' });
    expect(after.tools.ffmpeg.state).toBe('ready');
    expect(after.tools.ffmpeg.source).toBe('managed');
    expect(after.tools.ffmpeg.executablePath).toMatch(/ffmpeg$/);
    expect(after.tools.ffmpeg.auxExecutablePath).toMatch(/ffprobe$/);
    expect(requestedUrls).toEqual([
      'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/checksums.sha256',
      'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-linux64-gpl.tar.xz',
    ]);
    expect(readFileSync(after.tools.ffmpeg.executablePath!, 'utf8')).toBe('\x7fELF-btbn-ffmpeg');
  });

  it('prepare-local-runtimes.mjs exposes OFFICIAL_LLAMA_RUNTIME_MATRIX, --backend CLI option, and safe .tar.gz SONAME extraction', async () => {
    const prepMod = (await import(prepareScriptUrl)) as {
      OFFICIAL_LLAMA_RUNTIME_MATRIX: Record<
        string,
        {
          checksumCalibrated: boolean;
          expectedSha256: string | null;
          expectedBytes: number | null;
          archiveFormat: string;
        }
      >;
      resolveLlamaTargetSpec: (
        platform: string,
        arch: string,
        backend?: string | null,
      ) => {
        verifiedRemote: boolean;
        backend: string | null;
        artifact: { assetName: string; checksumCalibrated: boolean } | null;
      };
      parseCli: (argv: string[]) => { platform: string; arch: string; backend: string | null };
      extractVerifiedArchiveSafe: (
        archivePath: string,
        extractDir: string,
      ) => Promise<{
        entryCount: number;
        totalUncompressed: number;
        materializedSymlinks: number;
        format: string;
      }>;
    };

    expect(prepMod.OFFICIAL_LLAMA_RUNTIME_MATRIX['win32-x64-cpu'].checksumCalibrated).toBe(true);
    expect(prepMod.OFFICIAL_LLAMA_RUNTIME_MATRIX['linux-x64-cpu'].checksumCalibrated).toBe(false);
    expect(prepMod.OFFICIAL_LLAMA_RUNTIME_MATRIX['linux-x64-vulkan'].checksumCalibrated).toBe(
      false,
    );
    expect(prepMod.OFFICIAL_LLAMA_RUNTIME_MATRIX['linux-arm64-cpu'].checksumCalibrated).toBe(false);
    expect(prepMod.OFFICIAL_LLAMA_RUNTIME_MATRIX['darwin-arm64-metal'].checksumCalibrated).toBe(
      false,
    );
    expect(prepMod.OFFICIAL_LLAMA_RUNTIME_MATRIX['darwin-x64-cpu'].checksumCalibrated).toBe(false);

    const vulkanSpec = prepMod.resolveLlamaTargetSpec('linux', 'x64', 'vulkan');
    expect(vulkanSpec.verifiedRemote).toBe(false);
    expect(vulkanSpec.backend).toBe('vulkan');
    expect(vulkanSpec.artifact?.assetName).toBe('llama-b12676-bin-ubuntu-vulkan-x64.tar.gz');

    const cli = prepMod.parseCli([
      '--dry-run',
      '--platform',
      'linux',
      '--arch',
      'x64',
      '--backend',
      'vulkan',
    ]);
    expect(cli.platform).toBe('linux');
    expect(cli.arch).toBe('x64');
    expect(cli.backend).toBe('vulkan');

    // Safe .tar.gz extraction with SONAME chain materialization
    const root = makeTempDir('closure-prep-targz-');
    const tarGzPath = path.join(root, 'linux-runtime.tar.gz');
    const extractDir = path.join(root, 'out');
    const libBytes = Buffer.from('\x7fELF-prep-libllama');
    writeFileSync(
      tarGzPath,
      gzipSync(
        buildTarBuffer([
          {
            name: 'llama-server',
            type: '0',
            mode: 0o755,
            content: Buffer.from('\x7fELF-prep-server'),
          },
          { name: 'libllama.so.0.1', type: '0', mode: 0o755, content: libBytes },
          { name: 'libllama.so.0', type: '2', linkname: 'libllama.so.0.1' },
          { name: 'libllama.so', type: '2', linkname: 'libllama.so.0' },
        ]),
      ),
    );

    const extracted = await prepMod.extractVerifiedArchiveSafe(tarGzPath, extractDir);
    expect(extracted.format).toBe('tar.gz');
    expect(extracted.entryCount).toBe(4);
    expect(extracted.materializedSymlinks).toBe(2);
    expect(assertZeroSymlinksAndNlinkOne(extractDir)).toEqual([
      'libllama.so',
      'libllama.so.0',
      'libllama.so.0.1',
      'llama-server',
    ]);
    expect(readFileSync(path.join(extractDir, 'libllama.so'))).toEqual(libBytes);

    // ZIP dispatch via extractVerifiedArchive keeps JSZip compatibility intact
    const zipPath = path.join(root, 'compat.zip');
    const zip = new JSZip();
    zip.file('ok.txt', Buffer.from('zip-ok'));
    writeFileSync(zipPath, await zip.generateAsync({ type: 'nodebuffer' }));
    const zipOut = path.join(root, 'out-zip');
    const zipRes = await extractVerifiedArchive(zipPath, zipOut);
    expect(zipRes.format).toBe('zip');
    expect(zipRes.extractedFiles).toBe(1);
    expect(readFileSync(path.join(zipOut, 'ok.txt'), 'utf8')).toBe('zip-ok');
  });

  it('P0-1 regression: accepts real GNU tar / bsdtar 10 KiB (18 trailing zero blocks) padding in same & split chunks and rejects non-zero trailing bytes', async () => {
    const root = makeTempDir('closure-tar-10k-pad-');
    const payload = Buffer.from('\x7fELF-gnu-tar-10k-padded-binary');
    // 1 header block (512B) + 1 data block (512B) + 18 zero blocks (9,216B) = 10,240B (10 KiB record blocking)
    const entryOnly = Buffer.concat([
      buildTarHeader({ name: 'bin/llama-server', type: '0', mode: 0o755, content: payload }),
      payload,
      Buffer.alloc(512 - (payload.byteLength % 512), 0),
    ]);
    const padded10kTar = Buffer.concat([entryOnly, Buffer.alloc(18 * 512, 0)]);
    expect(padded10kTar.byteLength).toBe(10 * 1024);

    // 1. Real .tar.gz where gunzip emits the entire 10 KiB record (including all 18 zero blocks) in a single chunk
    const paddedGzPath = path.join(root, 'gnu-10k-padded.tar.gz');
    writeFileSync(paddedGzPath, gzipSync(padded10kTar));
    const out10k = path.join(root, 'out-10k');
    const res10k = await extractVerifiedTarArchive(paddedGzPath, out10k);
    expect(res10k.extractedFiles).toBe(1);
    expect(res10k.totalUncompressedBytes).toBe(payload.byteLength);
    expect(readFileSync(path.join(out10k, 'bin', 'llama-server'))).toEqual(payload);

    // 2. Non-zero trailing byte inside the SAME chunk after the 2nd zero block MUST fail with tar-invalid-archive
    const badSameChunkTar = Buffer.from(padded10kTar);
    badSameChunkTar[entryOnly.byteLength + 1024 + 7] = 0x42;
    const badSameChunkGz = path.join(root, 'bad-same-chunk-tail.tar.gz');
    writeFileSync(badSameChunkGz, gzipSync(badSameChunkTar));
    await expect(
      extractVerifiedTarArchive(badSameChunkGz, path.join(root, 'out-bad-same')),
    ).rejects.toMatchObject({
      name: 'ArtifactSecurityError',
      code: 'tar-invalid-archive',
    });

    // 3. Multi-chunk .tar.xz stream: valid 18 zero blocks split across chunks PASS, non-zero tail chunk FAIL
    const xzStubPath = path.join(root, 'gnu-10k-padded.tar.xz');
    writeFileSync(xzStubPath, Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00, 0x00, 0x01]));
    const outXzSplit = path.join(root, 'out-xz-split');
    const resXz = await extractVerifiedTarArchive(xzStubPath, outXzSplit, {
      xzDecompressStreamFn: async () => ({
        stream: Readable.from([padded10kTar.subarray(0, 3072), padded10kTar.subarray(3072)]),
        waitForExit: async () => {},
        kill: () => {},
      }),
    });
    expect(resXz.extractedFiles).toBe(1);
    expect(readFileSync(path.join(outXzSplit, 'bin', 'llama-server'))).toEqual(payload);

    await expect(
      extractVerifiedTarArchive(xzStubPath, path.join(root, 'out-xz-bad-tail'), {
        xzDecompressStreamFn: async () => ({
          stream: Readable.from([padded10kTar.subarray(0, 4096), Buffer.from([0, 0, 0x01, 0])]),
          waitForExit: async () => {},
          kill: () => {},
        }),
      }),
    ).rejects.toMatchObject({
      name: 'ArtifactSecurityError',
      code: 'tar-invalid-archive',
    });
  });
});
