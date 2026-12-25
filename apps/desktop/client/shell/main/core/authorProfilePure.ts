/**
 * Pure author-profile path and markdown sanitization helpers.
 * Extracted from `ipc/toolHandlers/authorProfileHandlers.ts` so `runtime/` and
 * `fs/authorProfileStore.ts` share a single zero-upward-dep source.
 */
import path from 'node:path';
import { resolveClosureConfigDir } from '../bootstrap/closureUserDirs';

let authorProfilePathOverride: string | null = null;

/** Test override for the author-profile file path. */
export function _setAuthorProfilePathForTest(filePath: string | null): void {
  authorProfilePathOverride = filePath;
}

/** 作者档案文件：`<configDir>/author_profile.md`. */
export function getAuthorProfilePath(): string {
  return authorProfilePathOverride ?? path.join(resolveClosureConfigDir(), 'author_profile.md');
}

/**
 * Escapes leading `#` characters on each line so embedded headings cannot spoof
 * `## ` entry separators. Idempotent.
 */
export function sanitizeProfileNoteLines(note: string): string {
  return note
    .split('\n')
    .map((line) =>
      line.replace(
        /^(\s*)(#+)/,
        (_m, ws: string, hashes: string) =>
          ws +
          hashes
            .split('')
            .map((h) => `\\${h}`)
            .join(''),
      ),
    )
    .join('\n');
}
