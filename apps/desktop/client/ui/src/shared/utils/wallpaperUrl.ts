const SAFE_WALLPAPER_URL_SCHEME_RE = /^(?:closure|orison)-file:\/\/\/(?!\/)/;
// Reject CSS breakout chars, whitespace, and control/line-separator chars.
// eslint-disable-next-line no-control-regex
const UNSAFE_WALLPAPER_URL_CHARS_RE = /["'\\()\s#\u0000-\u001f\u007f\u2028\u2029]/;
const SAFE_WALLPAPER_QUERY_RE = /^v=\d+$/;

/**
 * Validate a wallpaper URL before applying `data-wallpaper="on"` or CSS `url("...")`.
 * Accepts only `closure-file:///` or legacy `orison-file:///` URLs with an optional
 * cache-busting query string `?v=<digits>`, rejecting foreign protocols, whitespace,
 * CSS breakout characters, fragments, and control characters.
 */
export function sanitizeWallpaperUrl(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (UNSAFE_WALLPAPER_URL_CHARS_RE.test(trimmed)) return '';

  const queryIndex = trimmed.indexOf('?');
  const basePart = queryIndex === -1 ? trimmed : trimmed.slice(0, queryIndex);
  if (!SAFE_WALLPAPER_URL_SCHEME_RE.test(basePart)) return '';
  if (basePart.replace(SAFE_WALLPAPER_URL_SCHEME_RE, '').length === 0) return '';

  if (queryIndex !== -1) {
    const queryPart = trimmed.slice(queryIndex + 1);
    if (!SAFE_WALLPAPER_QUERY_RE.test(queryPart)) return '';
  }
  return trimmed;
}

/**
 * Map shell `config:import-wallpaper` stable error code prefixes to 10-locale i18n keys.
 */
export function mapWallpaperImportErrorKey(error: unknown): string {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  if (message.includes('WALLPAPER_FILE_TOO_LARGE')) return 'settings.backgroundErrorTooLarge';
  if (message.includes('WALLPAPER_INVALID_FILE')) return 'settings.backgroundErrorInvalidFile';
  return 'settings.backgroundErrorImportFailed';
}
