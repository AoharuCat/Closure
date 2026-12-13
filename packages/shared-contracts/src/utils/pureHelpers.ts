/**
 * Cross-package pure utility helpers (M-P1-46 single source of truth).
 *
 * Strictly platform-neutral (zero Node.js built-ins) so renderer, shell, agent,
 * and workspace packages can all safely import from `@closure/shared-contracts`.
 */

const FORBIDDEN_PROTO_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

/**
 * Returns true when `key` is a JavaScript prototype-chain property name that
 * must be blocked to prevent prototype pollution.
 */
export function isForbiddenProtoKey(key: string): boolean {
  return FORBIDDEN_PROTO_KEYS.has(key);
}

/**
 * Returns true when a JSON Pointer path contains any forbidden prototype-chain
 * segment (`__proto__`, `constructor`, `prototype`) after RFC 6902 unescaping.
 */
export function hasForbiddenJsonPointerSegment(path: string): boolean {
  if (path === '') return false;
  const rawSegments = path.startsWith('/') ? path.split('/').slice(1) : path.split('/');
  return rawSegments.some((tok) => {
    const decoded = tok.replace(/~1/g, '/').replace(/~0/g, '~');
    return FORBIDDEN_PROTO_KEYS.has(decoded);
  });
}

/**
 * Type guard for non-null, non-array plain record objects.
 */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Narrow an unknown value to a plain record, or `undefined` when it is not one.
 */
export function asPlainRecord(value: unknown): Record<string, unknown> | undefined {
  return isPlainRecord(value) ? value : undefined;
}

/**
 * Narrow an unknown value to a plain record, falling back to a fresh empty `{}`.
 */
export function toPlainRecord(value: unknown): Record<string, unknown> {
  return isPlainRecord(value) ? value : {};
}

/**
 * Convert Windows backslashes to POSIX forward slashes without mutating casing
 * or trailing slashes.
 */
export function toPosixPath(input: string): string {
  return input.replace(/\\/g, '/');
}

export interface NormalizeComparePathOptions {
  /** Convert `\\` to `/` (default `true`). */
  posix?: boolean;
  /** Lowercase the key for case-insensitive comparison such as Windows paths (default `true`). */
  caseInsensitive?: boolean;
  /** Strip trailing slashes except root `/` or drive root `c:/` (default `true`). */
  trimTrailingSlash?: boolean;
}

/**
 * Normalize a filesystem or workspace path into a deterministic comparison key.
 *
 * Explicit options avoid silent semantic drift between POSIX-normalized keys
 * and OS-native or case-sensitive keys.
 */
export function normalizeComparePath(
  input: string,
  options: NormalizeComparePathOptions = {},
): string {
  const { posix = true, caseInsensitive = true, trimTrailingSlash = true } = options;

  let out = input.trim();
  if (!out) return '';

  if (posix) {
    const slashNormalized = out.replace(/\\/g, '/');
    // Only treat exactly two leading slashes followed by a non-slash character as UNC (`//server/...`).
    // POSIX `///foo` or bare `//` / `///` collapse to `/foo` or `/`.
    const isUnc = /^\/\/[^/]/.test(slashNormalized);
    out = slashNormalized.replace(/\/+/g, '/');
    if (isUnc) {
      out = '/' + out;
    }
    if (trimTrailingSlash) {
      // Keep POSIX root `/` and Windows drive root `c:/` intact.
      if (/^[A-Za-z]:\/+$/.test(out)) {
        out = `${out.slice(0, 2)}/`;
      } else if (/^\/+$/.test(out)) {
        out = '/';
      } else {
        out = out.replace(/\/+$/, '');
      }
    }
  } else if (trimTrailingSlash) {
    // Keep drive root (`C:\` or `C:/`) and bare root separators intact even with repeated trailing slashes.
    if (/^[A-Za-z]:[\\/]+$/.test(out)) {
      out = `${out.slice(0, 2)}${out[2]}`;
    } else if (/^[\\/]+$/.test(out)) {
      out = out[0]!;
    } else {
      out = out.replace(/[\\/]+$/, '');
    }
  }

  return caseInsensitive ? out.toLowerCase() : out;
}

/**
 * Parse a JSON string without throwing on malformed input.
 * Returns `fallback` (default `null`) when `text` is empty or invalid JSON.
 */
export function safeJsonParse<T = unknown>(text: string): T | null;
export function safeJsonParse<T>(text: string, fallback: T): T;
export function safeJsonParse<T = unknown>(text: string, fallback?: T): T | null {
  if (typeof text !== 'string' || text.length === 0) {
    return fallback !== undefined ? fallback : null;
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback !== undefined ? fallback : null;
  }
}

let sharedCrc32Table: Uint32Array | null = null;

function getCrc32Table(): Uint32Array {
  if (sharedCrc32Table) return sharedCrc32Table;
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  sharedCrc32Table = table;
  return table;
}

/**
 * IEEE 802.3 CRC32 (PNG / ZIP standard polynomial 0xEDB88320), returning an unsigned 32-bit integer.
 */
export function crc32(bytes: Uint8Array): number {
  const table = getCrc32Table();
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = table[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Strip matching outer single or double quotes from a trimmed YAML scalar string.
 */
export function stripYamlQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}
