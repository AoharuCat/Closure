import { existsSync, lstatSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

export interface ListEvalYamlFilesOptions {
  /** Subdirectory recursion cap (0 = top-level only; default Infinity = unlimited). */
  maxDepth?: number;
  /** Follow symlinks via statSync instead of skipping them via lstatSync (default false). */
  followSymlinks?: boolean;
  onReadDirError?: (dir: string, err: unknown) => void;
}

/**
 * Enumerate `*.yaml` / `*.yml` files under `rootDir` (deterministic full-path sort).
 * Missing or unreadable directories return `[]` (never throws — "no eval set" is graceful).
 */
export function listEvalYamlFiles(
  rootDir: string,
  options: ListEvalYamlFilesOptions = {},
): string[] {
  const maxDepth = options.maxDepth ?? Infinity;
  const statFn = options.followSymlinks ? statSync : lstatSync;

  function walk(dir: string, depth: number): string[] {
    if (!existsSync(dir)) return [];
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch (err) {
      options.onReadDirError?.(dir, err);
      return [];
    }
    const out: string[] = [];
    for (const entry of entries) {
      const full = path.join(dir, entry);
      let isDir = false;
      let isFile = false;
      try {
        const st = statFn(full);
        isDir = st.isDirectory();
        isFile = st.isFile();
      } catch {
        continue;
      }
      if (isDir) {
        if (depth < maxDepth) out.push(...walk(full, depth + 1));
      } else if (isFile && /\.ya?ml$/i.test(entry)) {
        out.push(full);
      }
    }
    return out;
  }

  return walk(rootDir, 0).sort();
}
