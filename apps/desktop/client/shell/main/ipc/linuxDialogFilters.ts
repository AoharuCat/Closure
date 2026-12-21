import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface DialogFileFilter {
  name: string;
  extensions: string[];
}

/**
 * Linux GTK / xdg-desktop-portal file dialogs match filter extensions case-sensitively,
 * hiding uppercase files such as `.JPG`, `.PNG`, `.DOCX`, `.ZIP`, or `.MD`.
 * On Linux, expand each non-wildcard extension to `[lower, UPPER]` (deduplicated) and
 * append an `'All Files' ('*')` fallback filter when no wildcard filter is present.
 * Non-Linux platforms return `filters` unchanged.
 */
export function expandLinuxCaseInsensitiveFilters(
  filters: readonly DialogFileFilter[],
  platform: NodeJS.Platform = process.platform,
): DialogFileFilter[] {
  if (platform !== 'linux') return filters as DialogFileFilter[];
  let hasWildcard = false;
  const expanded: DialogFileFilter[] = filters.map((filter) => {
    const seen = new Set<string>();
    const nextExts: string[] = [];
    for (const rawExt of filter.extensions) {
      const trimmed = rawExt.trim().replace(/^\.+/, '');
      if (!trimmed) continue;
      if (trimmed === '*') {
        hasWildcard = true;
        if (!seen.has('*')) {
          seen.add('*');
          nextExts.push('*');
        }
        continue;
      }
      const lower = trimmed.toLowerCase();
      const upper = trimmed.toUpperCase();
      if (!seen.has(lower)) {
        seen.add(lower);
        nextExts.push(lower);
      }
      if (!seen.has(upper)) {
        seen.add(upper);
        nextExts.push(upper);
      }
    }
    return { name: filter.name, extensions: nextExts };
  });
  if (!hasWildcard && expanded.length > 0) {
    expanded.push({ name: 'All Files', extensions: ['*'] });
  }
  return expanded;
}

/**
 * Linux GTK Save Dialogs do not auto-append the active filter extension when users type
 * a bare filename, causing `assertExternalSaveDialogPath` to reject the destination.
 * On Linux, append `.${defaultExt}` ONLY when `filePath` has no explicit extension
 * (`path.extname(filePath) === ''`); never rewrite an explicit extension (e.g. `.exe` or
 * `.png`) so downstream `assertExternalSaveDialogPath` extension whitelists cannot be
 * bypassed. Non-Linux platforms return `filePath` unchanged.
 */
export function ensureSaveDialogExtension(
  filePath: string,
  defaultExt: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== 'linux') return filePath;
  const cleanExt = defaultExt.trim().replace(/^\.+/, '');
  if (!cleanExt || !filePath.trim()) return filePath;
  if (path.extname(filePath) !== '') return filePath;
  return `${filePath}.${cleanExt}`;
}

/**
 * Linux GTK Open Dialogs hide dotfiles/dot-directories (such as `~/.config`) by default.
 * When `~/.config/gcloud` exists on Linux, return it as `defaultPath` for Vertex ADC
 * credential selection so users can pick `application_default_credentials.json` directly.
 */
export function resolveLinuxGcloudDefaultPath(
  platform: NodeJS.Platform = process.platform,
  homedir: string = os.homedir(),
  existsSyncFn: (targetPath: string) => boolean = existsSync,
): string | undefined {
  if (platform !== 'linux') return undefined;
  const trimmedHome = homedir.trim();
  if (!trimmedHome) return undefined;
  const gcloudDir = path.join(trimmedHome, '.config', 'gcloud');
  try {
    return existsSyncFn(gcloudDir) ? gcloudDir : undefined;
  } catch {
    return undefined;
  }
}
