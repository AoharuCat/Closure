/**
 * Shared project cover path & `orison-file:///` URL resolver.
 *
 * Keeps `project.yaml`'s `cover_image` clean (relative paths stay relative on disk;
 * absolute paths are never written back to `project.yaml`) while ensuring every
 * renderer consumer (`OverviewPage`, `ProjectCard`, `ProjectsPage`) resolves relative
 * paths against `projectPath`, normalizes Windows separators, and percent-encodes
 * non-drive segments once — aligned with `studioMediaUrl.ts` and `orisonFileProtocol.ts`.
 */

const ABSOLUTE_WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/;
const DRIVE_SEGMENT_RE = /^[A-Za-z]:$/;
const EXPLICIT_URL_SCHEME_RE = /^(?:orison-file|closure-file|data|blob|https?):/i;
const INLINE_DATA_URL_RE = /^(?:data|blob):/i;

export function isAbsoluteCoverPath(value: string): boolean {
  return ABSOLUTE_WINDOWS_DRIVE_RE.test(value) || value.startsWith('/') || value.startsWith('\\\\');
}

/**
 * Resolves a project cover path to a concrete filesystem path suitable for `pathExists`
 * checks or protocol URL encoding. Returns `null` when empty, already a non-file URL,
 * traversing above project root (`..`), or relative without a `projectPath`.
 */
export function resolveProjectCoverPath(
  projectPath: string | null | undefined,
  coverImage: string | null | undefined,
): string | null {
  if (typeof coverImage !== 'string') return null;
  const raw = coverImage.trim();
  if (!raw || EXPLICIT_URL_SCHEME_RE.test(raw)) return null;

  if (isAbsoluteCoverPath(raw)) {
    return raw;
  }

  if (typeof projectPath !== 'string' || !projectPath.trim()) {
    return null;
  }

  const normalizedRel = raw
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/^\/+/, '');
  if (!normalizedRel) return null;

  const relSegments = normalizedRel
    .split('/')
    .filter((segment) => segment.length > 0 && segment !== '.');
  if (relSegments.length === 0 || relSegments.some((segment) => segment === '..')) {
    return null;
  }

  const normalizedRoot = projectPath.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normalizedRoot) return null;
  return `${normalizedRoot}/${relSegments.join('/')}`;
}

/**
 * Resolves a project's `coverImage` (relative or absolute) into a valid `orison-file:///`
 * image URL with optional cache-buster query (`?v=<bust>`).
 */
export function resolveProjectCoverUrl(
  projectPath: string | null | undefined,
  coverImage: string | null | undefined,
  bust?: number | string,
): string | null {
  if (typeof coverImage !== 'string') return null;
  const raw = coverImage.trim();
  if (!raw) return null;

  const hasBust = bust !== undefined && bust !== null && String(bust).length > 0;

  if (INLINE_DATA_URL_RE.test(raw)) {
    return raw;
  }
  if (EXPLICIT_URL_SCHEME_RE.test(raw)) {
    if (!hasBust) return raw;
    const sep = raw.includes('?') ? '&' : '?';
    return `${raw}${sep}v=${encodeURIComponent(String(bust))}`;
  }

  const resolvedPath = resolveProjectCoverPath(projectPath, raw);
  if (!resolvedPath) return null;

  const normalized = resolvedPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const encoded = normalized
    .split('/')
    .map((segment, index) =>
      index === 0 && DRIVE_SEGMENT_RE.test(segment) ? segment : encodeURIComponent(segment),
    )
    .join('/');

  const baseUrl = `orison-file:///${encoded}`;
  return hasBust ? `${baseUrl}?v=${encodeURIComponent(String(bust))}` : baseUrl;
}
