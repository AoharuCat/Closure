import { normalizeUnicodePath } from './pathNormalization';

/**
 * Pure macOS Finder / filesystem junk filtering primitives (zero `fs` / Electron deps).
 *
 * Shared across shell, agent, and UI layers to prevent Finder metadata and
 * AppleDouble resource forks from polluting project file trees, imports,
 * indexers, or local Git history.
 */

export const MACOS_SYSTEM_JUNK_EXACT_NAMES: ReadonlySet<string> = new Set([
  '.ds_store',
  '__macosx',
  '.spotlight-v100',
  '.trashes',
  '.fseventsd',
  '.temporaryitems',
  '.appledouble',
  '.apdisk',
  'icon\r',
]);

export const MACOS_GITIGNORE_JUNK_ENTRIES: readonly string[] = Object.freeze([
  '.DS_Store',
  '._*',
  '__MACOSX/',
  '.Spotlight-V100',
  '.Trashes',
  '.fseventsd',
  '.TemporaryItems',
  '.AppleDouble',
]);

/**
 * Returns true if the final path segment (after NFC normalization) is a known
 * macOS system junk name (case-insensitive) or an AppleDouble sidecar file (`._*`
 * with length > 2). Safely ignores `.` and `..`.
 */
export function isMacosSystemJunkName(name: string): boolean {
  if (!name) return false;
  const nfc = normalizeUnicodePath(name);
  const trimmedSlashes = nfc.replace(/[\\/]+$/, '');
  if (!trimmedSlashes) return false;
  const lastSlashIdx = Math.max(trimmedSlashes.lastIndexOf('/'), trimmedSlashes.lastIndexOf('\\'));
  const leaf = lastSlashIdx >= 0 ? trimmedSlashes.slice(lastSlashIdx + 1) : trimmedSlashes;
  if (!leaf || leaf === '.' || leaf === '..') return false;
  const lower = leaf.toLowerCase();
  if (MACOS_SYSTEM_JUNK_EXACT_NAMES.has(lower)) return true;
  if (leaf.startsWith('._') && leaf.length > 2) return true;
  return false;
}

/**
 * Returns true if any `/` or `\` separated segment in a relative or absolute
 * path matches `isMacosSystemJunkName`.
 */
export function hasMacosSystemJunkSegment(relOrAbsPath: string): boolean {
  if (!relOrAbsPath) return false;
  const nfc = normalizeUnicodePath(relOrAbsPath);
  const segments = nfc.split(/[\\/]+/);
  for (const seg of segments) {
    if (!seg) continue;
    if (isMacosSystemJunkName(seg)) return true;
  }
  return false;
}
