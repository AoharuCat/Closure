import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';

export const MAX_TARBALL_UNCOMPRESSED_BYTES = 512 * 1024 * 1024;

export class IntegrityError extends Error {
  constructor(message) {
    super(message);
    this.name = 'IntegrityError';
  }
}

function parseOctalField(buf, start, len, label) {
  const raw = buf
    .subarray(start, start + len)
    .toString('utf8')
    .replace(/\0.*$/, '')
    .trim();
  if (!raw) return 0;
  if (!/^[0-7]+$/.test(raw)) {
    throw new IntegrityError(`${label}: invalid octal TAR size field "${raw}"`);
  }
  const value = Number.parseInt(raw, 8);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new IntegrityError(`${label}: out-of-range TAR size "${raw}"`);
  }
  return value;
}

function parseTarString(buf, start, len) {
  const slice = buf.subarray(start, start + len);
  const nul = slice.indexOf(0);
  return (nul >= 0 ? slice.subarray(0, nul) : slice).toString('utf8');
}

function parsePaxRecords(data) {
  const out = {};
  let offset = 0;
  while (offset < data.length) {
    const sp = data.indexOf(0x20, offset);
    if (sp < 0) break;
    const recLen = Number.parseInt(data.subarray(offset, sp).toString('ascii'), 10);
    if (!Number.isSafeInteger(recLen) || recLen <= 0 || offset + recLen > data.length) break;
    const record = data.subarray(sp + 1, offset + recLen - 1).toString('utf8');
    const eq = record.indexOf('=');
    if (eq > 0) out[record.slice(0, eq)] = record.slice(eq + 1);
    offset += recLen;
  }
  return out;
}

function normalizeTarRelativePath(rawName) {
  if (!rawName || typeof rawName !== 'string') return null;
  if (
    path.posix.isAbsolute(rawName) ||
    rawName.includes('\\') ||
    rawName.includes('\0') ||
    rawName.includes(':')
  ) {
    throw new IntegrityError(`Unsafe tar entry path: ${rawName}`);
  }
  const strippedDot = rawName.replace(/^\.\//, '');
  if (strippedDot.split('/').some((seg) => seg === '..')) {
    throw new IntegrityError(`Tar path traversal rejected: ${rawName}`);
  }
  const firstSlash = strippedDot.indexOf('/');
  const name = firstSlash >= 0 ? strippedDot.slice(firstSlash + 1) : strippedDot;
  if (!name || name.endsWith('/')) return null;
  if (path.posix.isAbsolute(name) || name.split('/').some((p) => !p || p === '.' || p === '..')) {
    throw new IntegrityError(`Tar path traversal rejected: ${rawName}`);
  }
  return name;
}

/**
 * Pure Node.js gzip + POSIX/PAX/GNU TAR extractor that materializes ONLY the exact
 * cataloged files for an npm package and verifies every file's byte count + SHA-256.
 */
export function extractVerifiedNpmTarball({
  tgzBuffer,
  packageDestDir,
  expectedFiles,
  pkgLabel,
  maxUncompressedBytes = MAX_TARBALL_UNCOMPRESSED_BYTES,
}) {
  let tarBuf;
  try {
    tarBuf = gunzipSync(tgzBuffer, { maxOutputLength: maxUncompressedBytes });
  } catch (err) {
    throw new IntegrityError(
      `${pkgLabel}: gzip decompression failed or exceeded ${maxUncompressedBytes}B cap: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const expectedMap = new Map(expectedFiles.map((f) => [f.pkgRelPath, f]));
  const matched = new Set();

  let offset = 0;
  let nextPax = null;
  let nextGnuLongName = null;

  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;
    offset += 512;

    const typeflag = String.fromCharCode(header[156] || 48);
    let size = parseOctalField(header, 124, 12, pkgLabel);
    if (nextPax?.size !== undefined) {
      if (!/^\d+$/.test(nextPax.size)) {
        throw new IntegrityError(`${pkgLabel}: invalid PAX size "${nextPax.size}"`);
      }
      const paxSize = Number(nextPax.size);
      if (!Number.isSafeInteger(paxSize) || paxSize < 0) {
        throw new IntegrityError(`${pkgLabel}: out-of-range PAX size "${nextPax.size}"`);
      }
      size = paxSize;
    }

    const dataStart = offset;
    const dataEnd = dataStart + size;
    if (!Number.isSafeInteger(size) || size < 0 || dataEnd > tarBuf.length) {
      throw new IntegrityError(`${pkgLabel}: truncated or invalid tar payload at offset ${offset}`);
    }
    const payload = tarBuf.subarray(dataStart, dataEnd);
    offset = dataStart + Math.ceil(size / 512) * 512;

    if (typeflag === 'x') {
      nextPax = parsePaxRecords(payload);
      continue;
    }
    if (typeflag === 'g') continue;
    if (typeflag === 'L') {
      nextGnuLongName = payload.toString('utf8').replace(/\0.*$/, '');
      continue;
    }

    const prefix = parseTarString(header, 345, 155);
    const baseName = parseTarString(header, 0, 100);
    const rawName =
      nextPax?.path ?? nextGnuLongName ?? (prefix ? `${prefix}/${baseName}` : baseName);
    nextPax = null;
    nextGnuLongName = null;

    if (typeflag === '5') continue;
    if (typeflag === '1' || typeflag === '2') {
      const relLink = normalizeTarRelativePath(rawName);
      if (relLink && expectedMap.has(relLink)) {
        throw new IntegrityError(`${pkgLabel}: refusing symlink/hardlink for ${relLink}`);
      }
      continue;
    }
    if (typeflag !== '0' && typeflag !== '\0') continue;

    const relPath = normalizeTarRelativePath(rawName);
    if (!relPath || !expectedMap.has(relPath)) continue;

    const spec = expectedMap.get(relPath);
    if (payload.length !== spec.size) {
      throw new IntegrityError(
        `${pkgLabel}/${relPath}: size mismatch (expected=${spec.size}, actual=${payload.length})`,
      );
    }
    const actualSha = createHash('sha256').update(payload).digest('hex');
    if (actualSha !== spec.sha256) {
      throw new IntegrityError(
        `${pkgLabel}/${relPath}: SHA-256 mismatch (expected=${spec.sha256}, actual=${actualSha})`,
      );
    }
    const destFile = path.join(packageDestDir, ...relPath.split('/'));
    mkdirSync(path.dirname(destFile), { recursive: true });
    writeFileSync(destFile, payload);
    matched.add(relPath);
  }

  const missing = [...expectedMap.keys()].filter((k) => !matched.has(k));
  if (missing.length > 0) {
    throw new IntegrityError(
      `${pkgLabel}: tarball missing ${missing.length} cataloged file(s): ${missing.slice(0, 5).join(', ')}`,
    );
  }
  return { extractedFiles: matched.size };
}
