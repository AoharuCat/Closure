import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  copyFileSync,
  createReadStream,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
} from 'node:fs';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { createGunzip } from 'node:zlib';
import { hasMacosSystemJunkSegment } from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { resolveExtractedPosixFileMode } from '../platform/macosPath';
import { ArtifactSecurityError } from './verifiedArtifactDownloader';

export type SupportedArchiveFormat = 'zip' | 'tar.gz' | 'tar.xz';
export type TarCompressionKind = 'gzip' | 'xz';

export interface XzDecompressHandle {
  readonly stream: Readable;
  readonly waitForExit: () => Promise<void>;
  readonly kill: () => void;
}

export type XzDecompressStreamFn = (
  archivePath: string,
  options: { signal?: AbortSignal; timeoutMs: number; xzExecutable: string },
) => Promise<XzDecompressHandle>;

export interface SafeTarExtractOptions {
  readonly compression?: TarCompressionKind;
  readonly maxEntries?: number;
  readonly maxUncompressedBytes?: number;
  readonly maxSingleEntryBytes?: number;
  readonly signal?: AbortSignal;
  readonly platform?: NodeJS.Platform;
  readonly writeFileFn?: typeof atomicWriteFileSync;
  /**
   * When `true`, allows same-directory relative SONAME symlinks matching
   * `/^lib[\w.-]+\.so(?:\.\d+)*$/` (or macOS `/^lib[\w.-]+\.dylib$/`) and
   * materializes them into ordinary regular files (`nlink === 1`, zero symlinks left on disk).
   */
  readonly materializeSameDirSonameSymlinks?: boolean;
  /** Optional `xz` executable override for `.tar.xz` decompression (default `'xz'`). */
  readonly xzExecutable?: string;
  /** Hard timeout in milliseconds for controlled `.tar.xz` decompression (default 120s). */
  readonly xzTimeoutMs?: number;
  /** Test DI seam for deterministic `.tar.xz` stream decompression without requiring OS `xz`. */
  readonly xzDecompressStreamFn?: XzDecompressStreamFn;
}

export interface ExtractVerifiedTarResult {
  readonly extractedFiles: number;
  readonly totalUncompressedBytes: number;
  readonly materializedSymlinks: number;
  readonly format: 'tar.gz' | 'tar.xz';
}

const TAR_BLOCK_BYTES = 512;
const DEFAULT_MAX_TAR_ENTRIES = 2000;
const DEFAULT_MAX_TAR_UNCOMPRESSED_BYTES = 512 * 1024 * 1024;
const DEFAULT_XZ_TIMEOUT_MS = 120_000;
const MAX_PAX_HEADER_BYTES = 1024 * 1024;
const MAX_GNU_LONG_NAME_BYTES = 64 * 1024;
const MAX_SONAME_SYMLINK_HOPS = 8;
const MAX_XZ_STDERR_BYTES = 512;

const LINUX_SONAME_RE = /^lib[\w.-]+\.so(?:\.\d+)*$/;
const MACOS_DYLIB_SONAME_RE = /^lib[\w.-]+\.dylib$/;
const XZ_MAGIC = Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]);

/** Sniffs archive format from leading magic bytes first, falling back to extension. */
export function detectArchiveFormat(
  archivePath: string,
  headerBytes?: Uint8Array,
): SupportedArchiveFormat | null {
  let header = headerBytes;
  if (!header) {
    try {
      const fd = openSync(archivePath, 'r');
      try {
        const buf = Buffer.alloc(16);
        header = buf.subarray(0, readSync(fd, buf, 0, 16, 0));
      } finally {
        closeSync(fd);
      }
    } catch {
      header = undefined;
    }
  }
  if (
    header &&
    header.byteLength >= 4 &&
    header[0] === 0x50 &&
    header[1] === 0x4b &&
    ((header[2] === 0x03 && header[3] === 0x04) ||
      (header[2] === 0x05 && header[3] === 0x06) ||
      (header[2] === 0x07 && header[3] === 0x08))
  ) {
    return 'zip';
  }
  if (header && header.byteLength >= 6 && Buffer.from(header.subarray(0, 6)).equals(XZ_MAGIC))
    return 'tar.xz';
  if (header && header.byteLength >= 2 && header[0] === 0x1f && header[1] === 0x8b) return 'tar.gz';

  const lower = archivePath.toLowerCase();
  if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) return 'tar.gz';
  if (lower.endsWith('.tar.xz') || lower.endsWith('.txz')) return 'tar.xz';
  if (lower.endsWith('.zip')) return 'zip';
  return null;
}

export function isAllowedSameDirSonamePair(linkBasename: string, targetBasename: string): boolean {
  return (
    (LINUX_SONAME_RE.test(linkBasename) && LINUX_SONAME_RE.test(targetBasename)) ||
    (MACOS_DYLIB_SONAME_RE.test(linkBasename) && MACOS_DYLIB_SONAME_RE.test(targetBasename))
  );
}

function isZeroBlock(block: Buffer): boolean {
  for (let i = 0; i < block.length; i += 1) if (block[i] !== 0) return false;
  return true;
}

function readNullTerminatedUtf8(buf: Buffer, start: number, end: number): string {
  const slice = buf.subarray(start, end);
  const nul = slice.indexOf(0);
  return (nul === -1 ? slice : slice.subarray(0, nul)).toString('utf8');
}

function parseTarOctal(buf: Buffer, start: number, end: number, fieldName: string): number {
  const raw = readNullTerminatedUtf8(buf, start, end).trim();
  if (!raw) return 0;
  if (!/^[0-7]+$/.test(raw)) {
    throw new ArtifactSecurityError(
      'tar-invalid-archive',
      `TAR header has invalid octal ${fieldName}: "${raw.slice(0, 24)}"`,
    );
  }
  const value = Number.parseInt(raw, 8);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new ArtifactSecurityError(
      'tar-invalid-archive',
      `TAR header ${fieldName} out of safe range`,
    );
  }
  return value;
}

function parseTarSize(buf: Buffer, start: number, end: number): number {
  const first = buf[start]!;
  if ((first & 0x80) !== 0) {
    if ((first & 0x40) !== 0) {
      throw new ArtifactSecurityError(
        'tar-invalid-archive',
        'TAR header declares negative base-256 entry size',
      );
    }
    let val = BigInt(first & 0x7f);
    for (let i = start + 1; i < end; i += 1) val = (val << 8n) | BigInt(buf[i]!);
    if (val > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new ArtifactSecurityError(
        'tar-bounds-exceeded',
        'TAR entry size exceeds safe integer range',
      );
    }
    return Number(val);
  }
  return parseTarOctal(buf, start, end, 'size');
}

function verifyTarHeaderChecksum(block: Buffer): void {
  const expected = parseTarOctal(block, 148, 156, 'checksum');
  let unsignedSum = 0;
  let signedSum = 0;
  for (let i = 0; i < TAR_BLOCK_BYTES; i += 1) {
    const byte = i >= 148 && i < 156 ? 0x20 : block[i]!;
    unsignedSum += byte;
    signedSum += byte > 127 ? byte - 256 : byte;
  }
  if (expected !== unsignedSum && expected !== signedSum) {
    throw new ArtifactSecurityError(
      'tar-invalid-archive',
      'TAR header checksum verification failed',
    );
  }
}

interface PaxAttributes {
  path?: string;
  linkpath?: string;
  size?: number;
}

function parsePaxRecords(payload: Buffer): PaxAttributes {
  const out: PaxAttributes = {};
  let offset = 0;
  while (offset < payload.length) {
    const spaceIdx = payload.indexOf(0x20, offset);
    if (spaceIdx <= offset)
      throw new ArtifactSecurityError(
        'tar-invalid-archive',
        'Malformed PAX extended header length delimiter',
      );
    const lenStr = payload.subarray(offset, spaceIdx).toString('ascii');
    if (!/^\d+$/.test(lenStr))
      throw new ArtifactSecurityError(
        'tar-invalid-archive',
        'Malformed PAX extended header record length',
      );
    const recordLen = Number.parseInt(lenStr, 10);
    if (
      !Number.isSafeInteger(recordLen) ||
      recordLen <= spaceIdx - offset + 1 ||
      offset + recordLen > payload.length
    ) {
      throw new ArtifactSecurityError(
        'tar-invalid-archive',
        'PAX extended header record length out of bounds',
      );
    }
    if (payload[offset + recordLen - 1] !== 0x0a) {
      throw new ArtifactSecurityError(
        'tar-invalid-archive',
        'PAX extended header record missing trailing newline',
      );
    }
    const kvBuf = payload.subarray(spaceIdx + 1, offset + recordLen - 1);
    const eqIdx = kvBuf.indexOf(0x3d);
    if (eqIdx <= 0)
      throw new ArtifactSecurityError(
        'tar-invalid-archive',
        'PAX extended header record missing key=value pair',
      );
    const key = kvBuf.subarray(0, eqIdx).toString('utf8');
    const value = kvBuf.subarray(eqIdx + 1).toString('utf8');
    if (key === 'path') out.path = value;
    else if (key === 'linkpath') out.linkpath = value;
    else if (key === 'size') {
      if (!/^\d+$/.test(value))
        throw new ArtifactSecurityError(
          'tar-invalid-archive',
          'PAX extended header has invalid size attribute',
        );
      const parsedSize = Number.parseInt(value, 10);
      if (!Number.isSafeInteger(parsedSize) || parsedSize < 0) {
        throw new ArtifactSecurityError(
          'tar-bounds-exceeded',
          'PAX extended header size exceeds safe integer range',
        );
      }
      out.size = parsedSize;
    }
    offset += recordLen;
  }
  return out;
}

function normalizeTarEntryPath(
  rawName: string,
  isDir: boolean,
): { kind: 'root-dir' } | { kind: 'entry'; posixPath: string; segments: string[] } {
  if (!rawName || typeof rawName !== 'string')
    throw new ArtifactSecurityError('tar-unsafe-path', 'TAR archive contains an empty entry path');
  if (rawName.includes('\0') || rawName.includes('\\') || rawName.includes(':')) {
    throw new ArtifactSecurityError(
      'tar-unsafe-path',
      `TAR archive contains unsafe path characters: ${rawName}`,
    );
  }
  if (rawName.startsWith('/'))
    throw new ArtifactSecurityError(
      'tar-unsafe-path',
      `TAR archive contains absolute path: ${rawName}`,
    );

  let trimmed = rawName;
  if (isDir) {
    while (trimmed.endsWith('/')) trimmed = trimmed.slice(0, -1);
  } else if (trimmed.endsWith('/')) {
    throw new ArtifactSecurityError(
      'tar-unsafe-path',
      `TAR non-directory entry ends with slash: ${rawName}`,
    );
  }
  if (trimmed === '.' || trimmed === '') {
    if (isDir) return { kind: 'root-dir' };
    throw new ArtifactSecurityError(
      'tar-unsafe-path',
      `TAR archive contains invalid root entry path: ${rawName}`,
    );
  }
  while (trimmed.startsWith('./')) trimmed = trimmed.slice(2);
  if (trimmed === '.' || trimmed === '') {
    if (isDir) return { kind: 'root-dir' };
    throw new ArtifactSecurityError(
      'tar-unsafe-path',
      `TAR archive contains invalid entry path: ${rawName}`,
    );
  }
  if (trimmed.startsWith('/'))
    throw new ArtifactSecurityError(
      'tar-unsafe-path',
      `TAR archive contains absolute path after prefix: ${rawName}`,
    );
  const segments = trimmed.split('/');
  if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')) {
    throw new ArtifactSecurityError(
      'tar-unsafe-path',
      `TAR archive contains path traversal or invalid segment: ${rawName}`,
    );
  }
  return { kind: 'entry', posixPath: segments.join('/'), segments };
}

function isPathInsideRoot(
  realRoot: string,
  realTarget: string,
  platform: NodeJS.Platform,
): boolean {
  const normRoot = platform === 'win32' ? realRoot.toLowerCase() : realRoot;
  const normTarget = platform === 'win32' ? realTarget.toLowerCase() : realTarget;
  const rel = path.relative(normRoot, normTarget);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function assertNoSymlinkEscapeInDest(
  resolvedDestRoot: string,
  segments: readonly string[],
  platform: NodeJS.Platform,
): string {
  const outPath = path.resolve(resolvedDestRoot, ...segments);
  const relOut = path.relative(resolvedDestRoot, outPath);
  if (!relOut || relOut.startsWith('..') || path.isAbsolute(relOut)) {
    throw new ArtifactSecurityError(
      'tar-unsafe-path',
      `TAR entry escapes destination root: ${segments.join('/')}`,
    );
  }
  let cursor = resolvedDestRoot;
  for (const seg of segments) {
    cursor = path.join(cursor, seg);
    let st;
    try {
      st = lstatSync(cursor);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') break;
      throw err;
    }
    if (st.isSymbolicLink()) {
      throw new ArtifactSecurityError(
        'tar-symlink-blocked',
        `TAR extraction blocked by existing symbolic link at: ${seg}`,
      );
    }
    if (!isPathInsideRoot(resolvedDestRoot, realpathSync(cursor), platform)) {
      throw new ArtifactSecurityError(
        'tar-unsafe-path',
        `TAR extraction target escaped destination root via mount/link: ${seg}`,
      );
    }
  }
  return outPath;
}

interface PendingSonameSymlink {
  readonly posixPath: string;
  readonly segments: readonly string[];
  readonly targetPosix: string;
}

interface ExtractedRegularFileInfo {
  readonly outPath: string;
  readonly size: number;
  readonly resolvedMode: number | undefined;
  readonly memoryContent?: Buffer;
}

function validateAndParseSonameSymlink(
  posixPath: string,
  segments: readonly string[],
  rawLinkTarget: string,
): PendingSonameSymlink {
  if (
    !rawLinkTarget ||
    rawLinkTarget.includes('\0') ||
    rawLinkTarget.includes('\\') ||
    rawLinkTarget.includes(':')
  ) {
    throw new ArtifactSecurityError(
      'tar-symlink-blocked',
      `TAR archive contains disallowed symbolic link target for "${posixPath}"`,
    );
  }
  if (rawLinkTarget.startsWith('/')) {
    throw new ArtifactSecurityError(
      'tar-symlink-blocked',
      `TAR archive contains absolute symbolic link target for "${posixPath}": ${rawLinkTarget}`,
    );
  }
  const cleanedTarget = rawLinkTarget.startsWith('./') ? rawLinkTarget.slice(2) : rawLinkTarget;
  if (
    !cleanedTarget ||
    cleanedTarget === '.' ||
    cleanedTarget === '..' ||
    cleanedTarget.includes('/')
  ) {
    throw new ArtifactSecurityError(
      'tar-symlink-blocked',
      `TAR archive contains cross-directory symbolic link for "${posixPath}": ${rawLinkTarget}`,
    );
  }
  const linkBasename = segments[segments.length - 1]!;
  if (!isAllowedSameDirSonamePair(linkBasename, cleanedTarget)) {
    throw new ArtifactSecurityError(
      'tar-symlink-blocked',
      `TAR archive contains non-SONAME symbolic link "${posixPath}" -> "${rawLinkTarget}"`,
    );
  }
  const dirPosix = segments.length > 1 ? segments.slice(0, -1).join('/') : '';
  return {
    posixPath,
    segments,
    targetPosix: dirPosix ? `${dirPosix}/${cleanedTarget}` : cleanedTarget,
  };
}

class ChunkedByteQueue {
  private chunks: Buffer[] = [];
  private headOffset = 0;
  private totalBytes = 0;
  get length(): number {
    return this.totalBytes;
  }
  push(chunk: Buffer): void {
    if (chunk.length > 0) {
      this.chunks.push(chunk);
      this.totalBytes += chunk.length;
    }
  }
  consume(count: number): Buffer {
    if (count === 0) return Buffer.alloc(0);
    if (count > this.totalBytes)
      throw new Error(
        `ChunkedByteQueue underflow: requested ${count}, available ${this.totalBytes}`,
      );
    const first = this.chunks[0]!;
    if (count <= first.length - this.headOffset) {
      const slice = first.subarray(this.headOffset, this.headOffset + count);
      this.advance(count);
      return slice;
    }
    const out = Buffer.allocUnsafe(count);
    for (let written = 0; written < count; ) {
      const cur = this.chunks[0]!;
      const take = Math.min(cur.length - this.headOffset, count - written);
      cur.copy(out, written, this.headOffset, this.headOffset + take);
      written += take;
      this.advance(take);
    }
    return out;
  }
  discard(count: number): void {
    for (let remaining = count; remaining > 0; ) {
      const take = Math.min(this.chunks[0]!.length - this.headOffset, remaining);
      remaining -= take;
      this.advance(take);
    }
  }
  private advance(n: number): void {
    this.headOffset += n;
    this.totalBytes -= n;
    if (this.headOffset >= this.chunks[0]!.length) {
      this.chunks.shift();
      this.headOffset = 0;
    }
  }
}

async function writeChunkToStream(
  stream: ReturnType<typeof createWriteStream>,
  chunk: Buffer,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) throw signal.reason ?? new Error('TAR extraction aborted');
  if (stream.write(chunk)) return;
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      stream.off('drain', onDrain);
      stream.off('error', onError);
      stream.off('close', onClose);
      signal?.removeEventListener('abort', onAbort);
    };
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onClose = () => {
      cleanup();
      reject(new Error('Write stream closed unexpectedly during TAR extraction'));
    };
    const onAbort = () => {
      cleanup();
      reject(signal?.reason ?? new Error('TAR extraction aborted'));
    };
    stream.once('drain', onDrain);
    stream.once('error', onError);
    stream.once('close', onClose);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function destroyWriteStreamQuietly(
  stream: ReturnType<typeof createWriteStream> | null,
): Promise<void> {
  if (!stream) return;
  await new Promise<void>((resolve) => {
    if (stream.closed) return resolve();
    const timer = setTimeout(resolve, 1000);
    timer.unref?.();
    stream.once('close', () => {
      clearTimeout(timer);
      resolve();
    });
    stream.destroy();
  });
}

interface ActiveEntryWriter {
  readonly kind: 'file-stream' | 'file-memory' | 'metadata' | 'skip';
  remainingData: number;
  remainingPadding: number;
  readonly posixPath?: string;
  readonly outPath?: string;
  readonly tempPartPath?: string;
  readonly resolvedMode?: number;
  readonly expectedSize?: number;
  readonly metaType?: 'x' | 'g' | 'L' | 'K';
  readonly chunks?: Buffer[];
  readonly writeStream?: ReturnType<typeof createWriteStream>;
  streamError?: Error | null;
}

function materializePendingSonameSymlinks(params: {
  pendingSymlinks: ReadonlyMap<string, PendingSonameSymlink>;
  extractedRegularFiles: ReadonlyMap<string, ExtractedRegularFileInfo>;
  resolvedDestRoot: string;
  hostPlatform: NodeJS.Platform;
  maxSingleEntryBytes: number;
  maxUncompressedBytes: number;
  initialUncompressedBytes: number;
  customWriteFileFn?: typeof atomicWriteFileSync;
  signal?: AbortSignal;
}): { materializedSymlinks: number; totalUncompressedBytes: number } {
  const {
    pendingSymlinks,
    extractedRegularFiles,
    resolvedDestRoot,
    hostPlatform,
    maxSingleEntryBytes,
    maxUncompressedBytes,
    customWriteFileFn,
    signal,
  } = params;
  let totalUncompressedBytes = params.initialUncompressedBytes;
  let materializedSymlinks = 0;
  for (const symlink of pendingSymlinks.values()) {
    signal?.throwIfAborted();
    const visited = new Set<string>([symlink.posixPath]);
    let cur = symlink.targetPosix;
    for (let hops = 0; pendingSymlinks.has(cur); ) {
      if (visited.has(cur))
        throw new ArtifactSecurityError(
          'tar-symlink-blocked',
          `TAR archive contains cyclic SONAME symbolic link: "${symlink.posixPath}"`,
        );
      visited.add(cur);
      if (++hops > MAX_SONAME_SYMLINK_HOPS)
        throw new ArtifactSecurityError(
          'tar-symlink-blocked',
          `TAR archive SONAME symbolic link chain exceeds maximum hop depth (${MAX_SONAME_SYMLINK_HOPS}): "${symlink.posixPath}"`,
        );
      cur = pendingSymlinks.get(cur)!.targetPosix;
    }
    const targetInfo = extractedRegularFiles.get(cur);
    if (!targetInfo)
      throw new ArtifactSecurityError(
        'tar-symlink-blocked',
        `TAR archive SONAME symbolic link "${symlink.posixPath}" targets missing or non-regular entry "${cur}"`,
      );
    if (
      targetInfo.size > maxSingleEntryBytes ||
      totalUncompressedBytes + targetInfo.size > maxUncompressedBytes
    ) {
      throw new ArtifactSecurityError(
        'tar-bounds-exceeded',
        `Materializing SONAME symbolic link "${symlink.posixPath}" exceeds uncompressed byte safety limit`,
      );
    }
    totalUncompressedBytes += targetInfo.size;
    const destPath = assertNoSymlinkEscapeInDest(resolvedDestRoot, symlink.segments, hostPlatform);
    const parentDir = path.dirname(destPath);
    if (!existsSync(parentDir)) mkdirSync(parentDir, { recursive: true });
    if (!isPathInsideRoot(resolvedDestRoot, realpathSync(parentDir), hostPlatform)) {
      throw new ArtifactSecurityError(
        'tar-unsafe-path',
        `TAR materialized link parent escaped destination root: ${symlink.posixPath}`,
      );
    }
    if (customWriteFileFn) {
      customWriteFileFn(
        destPath,
        targetInfo.memoryContent!,
        targetInfo.resolvedMode !== undefined ? { mode: targetInfo.resolvedMode } : undefined,
      );
    } else {
      copyFileSync(targetInfo.outPath, destPath);
      if (targetInfo.resolvedMode !== undefined && hostPlatform !== 'win32')
        chmodSync(destPath, targetInfo.resolvedMode);
    }
    materializedSymlinks += 1;
  }
  return { materializedSymlinks, totalUncompressedBytes };
}

async function extractTarFromReadable(
  tarStream: Readable,
  destDir: string,
  options: SafeTarExtractOptions,
  format: 'tar.gz' | 'tar.xz',
): Promise<ExtractVerifiedTarResult> {
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_TAR_ENTRIES;
  const maxUncompressedBytes = options.maxUncompressedBytes ?? DEFAULT_MAX_TAR_UNCOMPRESSED_BYTES;
  const maxSingleEntryBytes = options.maxSingleEntryBytes ?? maxUncompressedBytes;
  const effectivePlatform = options.platform ?? process.platform;
  const hostPlatform = process.platform;
  const customWriteFileFn = options.writeFileFn;
  const materializeSoname = options.materializeSameDirSonameSymlinks === true;

  mkdirSync(destDir, { recursive: true });
  const resolvedDestRoot = realpathSync(destDir);
  const hardRawEntryCap = Math.max(maxEntries * 4, maxEntries + 512);
  const maxStreamBytes = maxUncompressedBytes + Math.max(maxEntries, 16) * 2048 + 4 * 1024 * 1024;
  const paddingFor = (size: number) =>
    size % TAR_BLOCK_BYTES === 0 ? 0 : TAR_BLOCK_BYTES - (size % TAR_BLOCK_BYTES);

  const queue = new ChunkedByteQueue();
  let streamBytesSeen = 0;
  let totalUncompressedBytes = 0;
  let realEntriesSeen = 0;
  let rawHeadersSeen = 0;
  let zeroBlocksSeen = 0;
  let endedByZeroBlocks = false;
  let globalPax: PaxAttributes = {};
  let nextPax: PaxAttributes | null = null;
  let nextGnuLongName: string | null = null;
  let nextGnuLongLink: string | null = null;

  const seenLowerPaths = new Set<string>();
  const extractedRegularFiles = new Map<string, ExtractedRegularFileInfo>();
  const pendingSymlinks = new Map<string, PendingSonameSymlink>();
  let active: ActiveEntryWriter | null = null;

  const abortActive = async () => {
    if (!active) return;
    const toClose = active;
    active = null;
    if (toClose.writeStream) await destroyWriteStreamQuietly(toClose.writeStream);
    if (toClose.tempPartPath) rmSync(toClose.tempPartPath, { force: true });
  };

  const finishActiveEntry = async (entry: ActiveEntryWriter) => {
    if (entry.kind === 'metadata') {
      const payload = Buffer.concat(entry.chunks ?? []);
      if (entry.metaType === 'x') nextPax = parsePaxRecords(payload);
      else if (entry.metaType === 'g') globalPax = { ...globalPax, ...parsePaxRecords(payload) };
      else if (entry.metaType === 'L')
        nextGnuLongName = payload.toString('utf8').replace(/\0+$/, '');
      else if (entry.metaType === 'K')
        nextGnuLongLink = payload.toString('utf8').replace(/\0+$/, '');
      return;
    }
    if (entry.kind === 'file-memory') {
      const content = Buffer.concat(entry.chunks ?? [], entry.expectedSize ?? 0);
      const outPath = entry.outPath!;
      const parentDir = path.dirname(outPath);
      if (!existsSync(parentDir)) mkdirSync(parentDir, { recursive: true });
      customWriteFileFn!(
        outPath,
        content,
        entry.resolvedMode !== undefined ? { mode: entry.resolvedMode } : undefined,
      );
      extractedRegularFiles.set(entry.posixPath!, {
        outPath,
        size: content.byteLength,
        resolvedMode: entry.resolvedMode,
        memoryContent: content,
      });
      return;
    }
    if (entry.kind === 'file-stream') {
      if (entry.streamError) throw entry.streamError;
      await new Promise<void>((resolve, reject) =>
        entry.writeStream!.end((err?: Error | null) => (err ? reject(err) : resolve())),
      );
      if (entry.streamError) throw entry.streamError;
      renameSync(entry.tempPartPath!, entry.outPath!);
      if (entry.resolvedMode !== undefined && hostPlatform !== 'win32')
        chmodSync(entry.outPath!, entry.resolvedMode);
      extractedRegularFiles.set(entry.posixPath!, {
        outPath: entry.outPath!,
        size: entry.expectedSize!,
        resolvedMode: entry.resolvedMode,
      });
    }
  };

  const startNextHeader = (block: Buffer): ActiveEntryWriter | null => {
    if (isZeroBlock(block)) {
      if (++zeroBlocksSeen >= 2) endedByZeroBlocks = true;
      return null;
    }
    if (zeroBlocksSeen > 0) {
      throw new ArtifactSecurityError(
        'tar-invalid-archive',
        'TAR archive contains unexpected data after end-of-archive zero block',
      );
    }
    if (++rawHeadersSeen > hardRawEntryCap) {
      throw new ArtifactSecurityError(
        'tar-bounds-exceeded',
        `TAR archive exceeds maximum entry limit (${maxEntries})`,
      );
    }
    verifyTarHeaderChecksum(block);

    const headerName = readNullTerminatedUtf8(block, 0, 100);
    const mode = parseTarOctal(block, 100, 108, 'mode');
    const headerSize = parseTarSize(block, 124, 136);
    const typeFlagByte = block[156]!;
    const typeFlag = typeFlagByte === 0 ? '0' : String.fromCharCode(typeFlagByte);
    const headerLinkname = readNullTerminatedUtf8(block, 157, 257);
    const magic = readNullTerminatedUtf8(block, 257, 263);
    const prefix = magic.startsWith('ustar') ? readNullTerminatedUtf8(block, 345, 500) : '';

    if (typeFlag === 'x' || typeFlag === 'g' || typeFlag === 'L' || typeFlag === 'K') {
      const metaCap =
        typeFlag === 'x' || typeFlag === 'g' ? MAX_PAX_HEADER_BYTES : MAX_GNU_LONG_NAME_BYTES;
      if (headerSize > metaCap) {
        throw new ArtifactSecurityError(
          'tar-bounds-exceeded',
          `TAR metadata header (${typeFlag}) exceeds ${metaCap} byte limit`,
        );
      }
      return {
        kind: 'metadata',
        remainingData: headerSize,
        remainingPadding: paddingFor(headerSize),
        metaType: typeFlag,
        chunks: [],
      };
    }

    const effectivePax: PaxAttributes = nextPax ? { ...globalPax, ...nextPax } : globalPax;
    const rawName =
      effectivePax.path ?? nextGnuLongName ?? (prefix ? `${prefix}/${headerName}` : headerName);
    const rawLink = effectivePax.linkpath ?? nextGnuLongLink ?? headerLinkname;
    const entrySize = effectivePax.size ?? headerSize;
    nextPax = null;
    nextGnuLongName = null;
    nextGnuLongLink = null;

    if (typeFlag !== '0' && typeFlag !== '5' && typeFlag !== '2') {
      throw new ArtifactSecurityError(
        'tar-unsupported-entry',
        `TAR archive contains unsupported entry type "${typeFlag}" for "${rawName}"`,
      );
    }
    const normalized = normalizeTarEntryPath(rawName, typeFlag === '5');
    if (normalized.kind === 'root-dir') {
      return entrySize > 0
        ? { kind: 'skip', remainingData: entrySize, remainingPadding: paddingFor(entrySize) }
        : null;
    }
    const { posixPath, segments } = normalized;
    if (hasMacosSystemJunkSegment(posixPath)) {
      if (entrySize > maxSingleEntryBytes) {
        throw new ArtifactSecurityError(
          'tar-bounds-exceeded',
          `TAR entry "${posixPath}" exceeds ${maxSingleEntryBytes} byte limit`,
        );
      }
      return entrySize > 0
        ? { kind: 'skip', remainingData: entrySize, remainingPadding: paddingFor(entrySize) }
        : null;
    }
    if (++realEntriesSeen > maxEntries) {
      throw new ArtifactSecurityError(
        'tar-bounds-exceeded',
        `TAR archive contains more than ${maxEntries} entries`,
      );
    }

    if (typeFlag === '2') {
      if (!materializeSoname) {
        throw new ArtifactSecurityError(
          'tar-symlink-blocked',
          `TAR archive contains disallowed symbolic link entry: ${posixPath}`,
        );
      }
      if (entrySize > 0)
        throw new ArtifactSecurityError(
          'tar-invalid-archive',
          `TAR symbolic link entry "${posixPath}" must have zero data size`,
        );
      const lowerKey = posixPath.toLowerCase();
      if (seenLowerPaths.has(lowerKey))
        throw new ArtifactSecurityError(
          'tar-unsafe-path',
          `TAR archive contains duplicate/colliding entry path: ${posixPath}`,
        );
      seenLowerPaths.add(lowerKey);
      pendingSymlinks.set(posixPath, validateAndParseSonameSymlink(posixPath, segments, rawLink));
      return null;
    }

    const outPath = assertNoSymlinkEscapeInDest(resolvedDestRoot, segments, hostPlatform);
    if (typeFlag === '5') {
      if (entrySize > 0)
        throw new ArtifactSecurityError(
          'tar-invalid-archive',
          `TAR directory entry "${posixPath}" must have zero data size`,
        );
      mkdirSync(outPath, { recursive: true });
      if (!isPathInsideRoot(resolvedDestRoot, realpathSync(outPath), hostPlatform)) {
        throw new ArtifactSecurityError(
          'tar-unsafe-path',
          `TAR directory escaped destination root: ${posixPath}`,
        );
      }
      return null;
    }

    const lowerKey = posixPath.toLowerCase();
    if (seenLowerPaths.has(lowerKey))
      throw new ArtifactSecurityError(
        'tar-unsafe-path',
        `TAR archive contains duplicate/colliding file path: ${posixPath}`,
      );
    seenLowerPaths.add(lowerKey);

    if (entrySize > maxSingleEntryBytes) {
      throw new ArtifactSecurityError(
        'tar-bounds-exceeded',
        `TAR entry "${posixPath}" (${entrySize} bytes) exceeds ${maxSingleEntryBytes} byte single-entry limit`,
      );
    }
    if (totalUncompressedBytes + entrySize > maxUncompressedBytes) {
      throw new ArtifactSecurityError(
        'tar-bounds-exceeded',
        `TAR archive total uncompressed size exceeds ${maxUncompressedBytes} byte limit`,
      );
    }
    totalUncompressedBytes += entrySize;

    const resolvedMode = resolveExtractedPosixFileMode(mode, effectivePlatform);
    const parentDir = path.dirname(outPath);
    if (!existsSync(parentDir)) mkdirSync(parentDir, { recursive: true });
    if (!isPathInsideRoot(resolvedDestRoot, realpathSync(parentDir), hostPlatform)) {
      throw new ArtifactSecurityError(
        'tar-unsafe-path',
        `TAR parent directory escaped destination root: ${posixPath}`,
      );
    }
    assertNoSymlinkEscapeInDest(resolvedDestRoot, segments, hostPlatform);

    if (customWriteFileFn) {
      return {
        kind: 'file-memory',
        remainingData: entrySize,
        remainingPadding: paddingFor(entrySize),
        posixPath,
        outPath,
        resolvedMode,
        expectedSize: entrySize,
        chunks: [],
      };
    }
    const tempPartPath = path.join(parentDir, `.tar-entry-${randomUUID()}.part`);
    const ws = createWriteStream(tempPartPath);
    const entryState: ActiveEntryWriter = {
      kind: 'file-stream',
      remainingData: entrySize,
      remainingPadding: paddingFor(entrySize),
      posixPath,
      outPath,
      tempPartPath,
      resolvedMode,
      expectedSize: entrySize,
      writeStream: ws,
      streamError: null,
    };
    ws.on('error', (err) => {
      entryState.streamError = err;
    });
    return entryState;
  };

  try {
    for await (const rawChunk of tarStream) {
      options.signal?.throwIfAborted();
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk as Uint8Array);
      if (chunk.length === 0) continue;
      streamBytesSeen += chunk.length;
      if (streamBytesSeen > maxStreamBytes) {
        throw new ArtifactSecurityError(
          'tar-bounds-exceeded',
          `TAR decompressed stream exceeded ${maxStreamBytes} byte safety limit`,
        );
      }
      if (endedByZeroBlocks) {
        for (let i = 0; i < chunk.length; i += 1) {
          if (chunk[i] !== 0)
            throw new ArtifactSecurityError(
              'tar-invalid-archive',
              'TAR archive contains non-zero trailing data after end-of-archive marker',
            );
        }
        continue;
      }
      queue.push(chunk);

      while (queue.length > 0 && !endedByZeroBlocks) {
        options.signal?.throwIfAborted();
        if (!active) {
          if (queue.length < TAR_BLOCK_BYTES) break;
          active = startNextHeader(queue.consume(TAR_BLOCK_BYTES));
          if (active && active.remainingData === 0 && active.remainingPadding === 0) {
            const finished = active;
            active = null;
            await finishActiveEntry(finished);
          }
          continue;
        }
        if (active.remainingData > 0) {
          const take = Math.min(active.remainingData, queue.length);
          if (active.kind === 'skip') {
            queue.discard(take);
          } else {
            const slice = queue.consume(take);
            if (active.kind === 'metadata' || active.kind === 'file-memory')
              active.chunks!.push(Buffer.from(slice));
            else if (active.kind === 'file-stream') {
              if (active.streamError) throw active.streamError;
              await writeChunkToStream(active.writeStream!, slice, options.signal);
            }
          }
          active.remainingData -= take;
        }
        if (active.remainingData === 0 && active.remainingPadding > 0) {
          const skipPad = Math.min(active.remainingPadding, queue.length);
          queue.discard(skipPad);
          active.remainingPadding -= skipPad;
        }
        if (active.remainingData === 0 && active.remainingPadding === 0) {
          const finished = active;
          active = null;
          await finishActiveEntry(finished);
        }
      }
      if (endedByZeroBlocks && queue.length > 0) {
        const tail = queue.consume(queue.length);
        for (let i = 0; i < tail.length; i += 1) {
          if (tail[i] !== 0) {
            throw new ArtifactSecurityError(
              'tar-invalid-archive',
              'TAR archive contains non-zero trailing data after end-of-archive marker',
            );
          }
        }
      }
    }

    if (active)
      throw new ArtifactSecurityError('tar-invalid-archive', 'TAR archive is truncated mid-entry');
    if (queue.length > 0)
      throw new ArtifactSecurityError('tar-invalid-archive', 'TAR archive is truncated mid-header');
    if (streamBytesSeen === 0)
      throw new ArtifactSecurityError('tar-invalid-archive', 'TAR archive stream is empty');

    const materialized = materializePendingSonameSymlinks({
      pendingSymlinks,
      extractedRegularFiles,
      resolvedDestRoot,
      hostPlatform,
      maxSingleEntryBytes,
      maxUncompressedBytes,
      initialUncompressedBytes: totalUncompressedBytes,
      customWriteFileFn,
      signal: options.signal,
    });
    return {
      extractedFiles: extractedRegularFiles.size + materialized.materializedSymlinks,
      totalUncompressedBytes: materialized.totalUncompressedBytes,
      materializedSymlinks: materialized.materializedSymlinks,
      format,
    };
  } catch (err) {
    await abortActive();
    throw err;
  }
}

function createControlledXzDecompressHandle(
  archivePath: string,
  options: { signal?: AbortSignal; timeoutMs: number; xzExecutable: string },
): Promise<XzDecompressHandle> {
  const { signal, timeoutMs, xzExecutable } = options;
  signal?.throwIfAborted();
  return Promise.resolve().then(() => {
    const child = spawn(xzExecutable, ['-dc', '--', archivePath], {
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderrText = '';
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderrText.length < MAX_XZ_STDERR_BYTES)
        stderrText += chunk.toString('utf8').slice(0, MAX_XZ_STDERR_BYTES - stderrText.length);
    });
    let killedByCaller = false;
    let timedOut = false;
    let spawnError: Error | null = null;
    const kill = () => {
      killedByCaller = true;
      try {
        if (child.exitCode === null && !child.killed) child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
    };
    const timer =
      Number.isFinite(timeoutMs) && timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            kill();
          }, timeoutMs)
        : null;
    timer?.unref?.();
    const onAbort = () => kill();
    signal?.addEventListener('abort', onAbort, { once: true });

    const exitPromise = new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };
      child.once('error', (err: NodeJS.ErrnoException) => {
        cleanup();
        spawnError =
          err.code === 'ENOENT'
            ? new ArtifactSecurityError(
                'tar-xz-unavailable',
                `XZ decompressor executable ("${xzExecutable}") is not available; cannot extract .tar.xz archive`,
                undefined,
                err,
              )
            : new ArtifactSecurityError(
                'tar-xz-decompression-failed',
                `Failed to start XZ decompressor ("${xzExecutable}"): ${err.message}`,
                undefined,
                err,
              );
        child.stdout.destroy(spawnError);
        reject(spawnError);
      });
      child.once('close', (code, exitSignal) => {
        cleanup();
        if (spawnError) return reject(spawnError);
        if (timedOut)
          return reject(
            new ArtifactSecurityError(
              'tar-xz-decompression-failed',
              `XZ decompression timed out after ${timeoutMs}ms`,
            ),
          );
        if (signal?.aborted) return reject(signal.reason ?? new Error('TAR.XZ extraction aborted'));
        if (killedByCaller) return resolve();
        if (code !== 0 || exitSignal !== null) {
          const detail = stderrText.trim() ? `: ${stderrText.trim()}` : '';
          return reject(
            new ArtifactSecurityError(
              'tar-xz-decompression-failed',
              `XZ decompression failed (code=${String(code)}, signal=${String(exitSignal)})${detail}`,
            ),
          );
        }
        resolve();
      });
    });
    exitPromise.catch(() => undefined);
    return { stream: child.stdout, waitForExit: () => exitPromise, kill };
  });
}

/** Safely extracts `.tar.gz` (pure Node gunzip + ustar/PAX parser) or `.tar.xz` (controlled `xz -dc -- <path>`, `shell: false`). */
export async function extractVerifiedTarArchive(
  archivePath: string,
  destDir: string,
  options: SafeTarExtractOptions = {},
): Promise<ExtractVerifiedTarResult> {
  options.signal?.throwIfAborted();
  const detected = detectArchiveFormat(archivePath);
  const compression: TarCompressionKind | null =
    options.compression ?? (detected === 'tar.gz' ? 'gzip' : detected === 'tar.xz' ? 'xz' : null);
  if (compression !== 'gzip' && compression !== 'xz') {
    throw new ArtifactSecurityError(
      'archive-unsupported-format',
      `Unsupported or unrecognized TAR archive format: ${path.basename(archivePath)}`,
    );
  }
  if (compression === 'gzip') {
    const fileStream = createReadStream(archivePath);
    const gunzip = createGunzip();
    let sourceError: Error | null = null;
    fileStream.on('error', (err) => {
      sourceError = err;
      gunzip.destroy(err);
    });
    fileStream.pipe(gunzip);
    try {
      const result = await extractTarFromReadable(gunzip, destDir, options, 'tar.gz');
      if (sourceError) throw sourceError;
      return result;
    } catch (err) {
      fileStream.destroy();
      gunzip.destroy();
      if (err instanceof ArtifactSecurityError || options.signal?.aborted) throw err;
      throw new ArtifactSecurityError(
        'tar-invalid-archive',
        `Failed to decompress/parse .tar.gz archive: ${err instanceof Error ? err.message : String(err)}`,
        undefined,
        err,
      );
    }
  }
  const handle = await (options.xzDecompressStreamFn ?? createControlledXzDecompressHandle)(
    archivePath,
    {
      signal: options.signal,
      timeoutMs: options.xzTimeoutMs ?? DEFAULT_XZ_TIMEOUT_MS,
      xzExecutable: options.xzExecutable ?? 'xz',
    },
  );
  let extractErr: unknown = null;
  let result: ExtractVerifiedTarResult | null = null;
  try {
    result = await extractTarFromReadable(handle.stream, destDir, options, 'tar.xz');
  } catch (err) {
    extractErr = err;
    handle.kill();
    handle.stream.destroy();
  }
  if (extractErr !== null) {
    try {
      await handle.waitForExit();
    } catch (exitErr) {
      if (exitErr instanceof ArtifactSecurityError && exitErr.code === 'tar-xz-unavailable')
        throw exitErr;
      if (
        (!(extractErr instanceof ArtifactSecurityError) ||
          extractErr.code === 'tar-invalid-archive') &&
        exitErr instanceof ArtifactSecurityError
      )
        throw exitErr;
    }
    throw extractErr;
  }
  await handle.waitForExit();
  return result!;
}
