/**
 * App wallpaper URL helpers — pure, zero Electron dependencies.
 *
 * Shared between `configIpc.ts` (import/read/write/portable rebinding) and
 * `windowMaterialRuntime.ts` (suspending transparent window materials when a
 * valid wallpaper is active) without introducing circular imports.
 */

export const WALLPAPER_EXTENSIONS = [
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.bmp',
  '.avif',
] as const;

/** Hard size limit for imported wallpaper images (30 MiB). */
export const MAX_WALLPAPER_FILE_BYTES = 30 * 1024 * 1024;

const SAFE_WALLPAPER_BASE_RE = /^(?:closure|orison)-file:\/\/\/(?!\/)(.+)$/;
// eslint-disable-next-line no-control-regex
const UNSAFE_WALLPAPER_URL_CHARS_RE = /["'\\()\s#\u0000-\u001f\u007f\u2028\u2029]/;
const SAFE_WALLPAPER_QUERY_RE = /^\?v=\d+$/;

/**
 * Validate a persisted/in-memory wallpaper URL.
 * Accepts `closure-file:///` or legacy `orison-file:///` URLs with an optional
 * cache-busting query string `?v=<digits>`, rejecting CSS/URL breakout chars,
 * control chars, host authorities, empty paths, and unexpected query strings.
 */
export function sanitizeWallpaperUrl(raw: unknown): string | undefined {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed || UNSAFE_WALLPAPER_URL_CHARS_RE.test(trimmed)) return undefined;
  const queryIdx = trimmed.indexOf('?');
  const base = queryIdx === -1 ? trimmed : trimmed.slice(0, queryIdx);
  const query = queryIdx === -1 ? '' : trimmed.slice(queryIdx);
  if (query && !SAFE_WALLPAPER_QUERY_RE.test(query)) return undefined;
  return SAFE_WALLPAPER_BASE_RE.test(base) ? trimmed : undefined;
}

/**
 * Encode an absolute local filesystem path (Windows drive, POSIX, or Windows UNC
 * `\\server\share\...`) into a CSS-safe `closure-file:///` URL.
 *
 * Windows UNC paths are encoded with a leading `%2F` (`closure-file:///%2Fserver/share/...`)
 * so they satisfy the triple-slash `(?!\/)` allowlist and keep `URL.host === ''`, while
 * `decodeURIComponent(parsed.pathname)` cleanly restores `//server/share/...` for `path.resolve`.
 */
export function encodeWallpaperClosureFileUrl(dest: string): string {
  const normalized = dest.replace(/\\/g, '/');
  const isUnc = /^\/\/[^/]+/.test(normalized);
  const stripped = normalized.replace(/^\/+/, '');
  const encodedPath = stripped
    .split('/')
    .map((segment, idx) =>
      !isUnc && idx === 0 && /^[A-Za-z]:$/.test(segment)
        ? segment
        : encodeURIComponent(segment).replace(
            /[()']/g,
            (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
          ),
    )
    .join('/');
  return isUnc ? `closure-file:///%2F${encodedPath}` : `closure-file:///${encodedPath}`;
}

/**
 * Decode a sanitized `closure-file:///` or `orison-file:///` wallpaper URL back
 * to its local path string and optional `?v=<digits>` query suffix.
 */
export function decodeWallpaperClosureFileUrl(
  url: string,
): { filePath: string; querySuffix: string } | null {
  const safe = sanitizeWallpaperUrl(url);
  if (!safe) return null;
  try {
    const parsed = new URL(safe);
    if (
      !['closure-file:', 'orison-file:'].includes(parsed.protocol) ||
      parsed.host ||
      parsed.username ||
      parsed.password
    ) {
      return null;
    }
    const filePath = decodeURIComponent(parsed.pathname).replace(/^\/([A-Za-z]:)/, '$1');
    if (!filePath || filePath.includes('\0')) return null;
    const querySuffix = SAFE_WALLPAPER_QUERY_RE.test(parsed.search) ? parsed.search : '';
    return { filePath, querySuffix };
  } catch {
    return null;
  }
}
