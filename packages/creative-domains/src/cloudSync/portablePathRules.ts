import { lstatSync } from 'node:fs';
import {
  hasMacosSystemJunkSegment,
  isMacosSystemJunkName,
  normalizeRelativePosixPath,
  normalizeUnicodePath,
} from '@closure/shared-contracts';
import {
  CLOUD_SYNC_HINDSIGHT_JSONL_REL_PATH,
  CLOUD_SYNC_VISUAL_MANIFEST_REL_PATH,
  CloudSyncError,
} from './types';

const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
const WINDOWS_ILLEGAL_CHARS_RE = /[<>:"|?*]/;

function hasIllegalWindowsSegmentChar(segment: string): boolean {
  if (WINDOWS_ILLEGAL_CHARS_RE.test(segment)) return true;
  for (let i = 0; i < segment.length; i += 1) {
    if (segment.charCodeAt(i) <= 0x1f) return true;
  }
  return false;
}
const WINDOWS_DRIVE_RE = /^[a-zA-Z]:/;
const EXCLUDED_SUFFIX_PATTERNS = ['.tmp', '.bak', '~'] as const;
const EXCLUDED_EXACT_NAMES: ReadonlySet<string> = new Set([
  'thumbs.db',
  'desktop.ini',
  '.env',
  '.closure-identity-migration.json',
]);

export interface PortableFilterOptions {
  readonly includeSwipes: boolean;
  readonly includeHindsight: boolean;
}

export type PortablePathValidation =
  | { readonly ok: true; readonly normalized: string }
  | { readonly ok: false; readonly reason: string };

export function normalizePortablePath(rawRelPath: string): string {
  return normalizeRelativePosixPath(normalizeUnicodePath(rawRelPath));
}

export function validatePortablePathSafety(rawRelPath: string): PortablePathValidation {
  if (!rawRelPath || !rawRelPath.trim()) {
    return { ok: false, reason: 'empty-path' };
  }
  const nfc = normalizeUnicodePath(rawRelPath).replace(/\\/g, '/');
  if (nfc.startsWith('/') || WINDOWS_DRIVE_RE.test(nfc)) {
    return { ok: false, reason: 'absolute-path' };
  }
  const normalized = normalizePortablePath(nfc);
  if (!normalized || normalized === '.' || normalized === '/') {
    return { ok: false, reason: 'empty-path' };
  }
  if (hasMacosSystemJunkSegment(normalized)) {
    return { ok: false, reason: 'macos-junk' };
  }
  const segments = normalized.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      return { ok: false, reason: 'path-traversal' };
    }
    if (hasIllegalWindowsSegmentChar(seg)) {
      return { ok: false, reason: 'illegal-character' };
    }
    if (WINDOWS_RESERVED_NAME_RE.test(seg)) {
      return { ok: false, reason: 'windows-reserved-name' };
    }
    if (seg.endsWith('.') || seg.endsWith(' ')) {
      return { ok: false, reason: 'trailing-dot-or-space' };
    }
    if (isMacosSystemJunkName(seg)) {
      return { ok: false, reason: 'macos-junk' };
    }
  }
  return { ok: true, normalized };
}

export function assertPortablePathSafe(rawRelPath: string): string {
  const result = validatePortablePathSafety(rawRelPath);
  if (!result.ok) {
    throw new CloudSyncError(
      'path-unsafe',
      `Unsafe portable sync path "${rawRelPath}": ${result.reason}`,
    );
  }
  return result.normalized;
}

export function assertNoSymlinkPath(absPath: string): void {
  try {
    const stat = lstatSync(absPath);
    if (stat.isSymbolicLink()) {
      throw new CloudSyncError('path-unsafe', `Refusing symlink during cloud sync: ${absPath}`);
    }
  } catch (err) {
    if (err instanceof CloudSyncError) throw err;
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
}

export function detectCaseCollisions(
  paths: readonly string[],
): Array<{ readonly folded: string; readonly variants: string[] }> {
  const groups = new Map<string, string[]>();
  for (const p of paths) {
    const norm = normalizePortablePath(p);
    const folded = norm.toLowerCase();
    let list = groups.get(folded);
    if (!list) {
      list = [];
      groups.set(folded, list);
    }
    if (!list.includes(norm)) list.push(norm);
  }
  const collisions: Array<{ readonly folded: string; readonly variants: string[] }> = [];
  for (const [folded, variants] of groups.entries()) {
    if (variants.length > 1) {
      collisions.push({ folded, variants: variants.sort() });
    }
  }
  return collisions.sort((a, b) => a.folded.localeCompare(b.folded));
}

export function isPortableSidecarPath(rawRelPath: string, opts: PortableFilterOptions): boolean {
  const norm = normalizePortablePath(rawRelPath).toLowerCase();
  if (norm === CLOUD_SYNC_VISUAL_MANIFEST_REL_PATH.toLowerCase()) return true;
  if (opts.includeHindsight && norm === CLOUD_SYNC_HINDSIGHT_JSONL_REL_PATH.toLowerCase()) {
    return true;
  }
  if (
    opts.includeSwipes &&
    norm.startsWith('.closure/chapter-swipes/') &&
    norm.endsWith('.json') &&
    norm.split('/').length === 3
  ) {
    return true;
  }
  return false;
}

export function isExcludedProjectPath(rawRelPath: string): boolean {
  const norm = normalizePortablePath(rawRelPath);
  if (hasMacosSystemJunkSegment(norm)) return true;
  const lower = norm.toLowerCase();
  const segments = lower.split('/');
  const top = segments[0] ?? '';
  const leaf = segments[segments.length - 1] ?? '';

  if (top === '.git' || top === '.orison' || top === '.closure') return true;
  if (top.startsWith('.closure-migration-')) return true;
  if (lower === 'materials/.derived' || lower.startsWith('materials/.derived/')) return true;
  if (EXCLUDED_EXACT_NAMES.has(leaf)) return true;
  if (leaf.startsWith('.env.')) return true;
  if (EXCLUDED_SUFFIX_PATTERNS.some((suffix) => leaf.endsWith(suffix))) return true;
  if (leaf.includes('.corrupt-') || leaf.includes('.pre-nwm-')) return true;
  return false;
}

export function isPortableProjectFile(rawRelPath: string, opts: PortableFilterOptions): boolean {
  const check = validatePortablePathSafety(rawRelPath);
  if (!check.ok) return false;
  if (isPortableSidecarPath(check.normalized, opts)) return true;
  if (isExcludedProjectPath(check.normalized)) return false;
  return true;
}
