import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { isMacosSystemJunkName } from '@closure/shared-contracts';
import type { FileEntry } from '@closure/shell-core/ipc/projectIpcHelpers';

const MAX_ENTRIES_PER_DIR = 500;
const DIR_SCAN_CONCURRENCY = 8;

/**
 * Non-blocking async equivalent of `readDirectoryRecursive` using `fs.promises.readdir`.
 * Preserves identical entry sorting (directories first, then localeCompare), hidden/junk/backup
 * filtering, MAX_ENTRIES_PER_DIR cap, relative POSIX paths, and graceful error handling.
 */
export async function readDirectoryRecursiveAsync(
  dirPath: string,
  basePath: string,
  maxDepth: number,
  depth = 0,
): Promise<FileEntry[]> {
  if (depth >= maxDepth) return [];
  try {
    const entries = await readdir(dirPath, { withFileTypes: true });
    const sorted = entries.slice().sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

    const filtered: Array<{
      name: string;
      fullPath: string;
      relativePath: string;
      isDir: boolean;
    }> = [];
    for (const entry of sorted) {
      if (filtered.length >= MAX_ENTRIES_PER_DIR) break;
      if (entry.isSymbolicLink()) continue;
      if (
        entry.name.startsWith('.') ||
        entry.name === 'node_modules' ||
        isMacosSystemJunkName(entry.name) ||
        /\.pre-nwm-[^/\\]+$/i.test(entry.name)
      ) {
        continue;
      }
      const fullPath = path.join(dirPath, entry.name);
      const relativePath = '/' + path.relative(basePath, fullPath).replace(/\\/g, '/');
      filtered.push({
        name: entry.name,
        fullPath,
        relativePath,
        isDir: entry.isDirectory(),
      });
    }

    const result: FileEntry[] = new Array(filtered.length);
    const dirIndices: number[] = [];
    for (let i = 0; i < filtered.length; i += 1) {
      const item = filtered[i]!;
      if (item.isDir) {
        dirIndices.push(i);
      } else {
        result[i] = { name: item.name, path: item.relativePath, isDir: false };
      }
    }

    if (dirIndices.length > 0) {
      let cursor = 0;
      const worker = async (): Promise<void> => {
        while (cursor < dirIndices.length) {
          const i = dirIndices[cursor++]!;
          const item = filtered[i]!;
          const children = await readDirectoryRecursiveAsync(
            item.fullPath,
            basePath,
            maxDepth,
            depth + 1,
          );
          result[i] = {
            name: item.name,
            path: item.relativePath,
            isDir: true,
            children,
          };
        }
      };
      const workers = Array.from(
        { length: Math.min(DIR_SCAN_CONCURRENCY, dirIndices.length) },
        () => worker(),
      );
      await Promise.all(workers);
    }

    return result;
  } catch {
    return [];
  }
}
