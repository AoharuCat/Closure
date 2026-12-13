import path from 'node:path';
import { realpathSync } from 'node:fs';
import { foldPathForDenyOrKey } from '@closure/shared-contracts';

/**
 * Canonical project writer key: resolves `realpathSync.native` on the nearest existing
 * ancestor so symlinks, junctions, slash spellings, Windows casing, and not-yet-created
 * project directories map to the exact same key.
 */
export function projectWriteKey(projectDir: string): string {
  const resolved = path.resolve(projectDir);
  let probe = resolved;
  const tail: string[] = [];
  while (true) {
    try {
      const real = realpathSync.native(probe);
      const combined = tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
      return foldPathForDenyOrKey(combined);
    } catch {
      const parent = path.dirname(probe);
      if (parent === probe) {
        return foldPathForDenyOrKey(resolved);
      }
      tail.push(path.basename(probe));
      probe = parent;
    }
  }
}
