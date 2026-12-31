import { foldPathForDenyOrKey, isPlainRecord } from '@closure/shared-contracts';
import { readNamespaceEnvironment } from '@closure/shared-contracts/contracts/namespace-env';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, realpathSync, renameSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { resolveClosureDataDir } from '@closure/shell-core/bootstrap/closureUserDirs';

/**
 * Resilience for already-corrupt YAML files on disk.
 *
 * Background: a single unparseable `project.yaml` (legacy corruption from the
 * pre-atomic-write era — a short write left a stale tail behind a valid prefix)
 * used to wedge EVERY save path, because every writer starts with a load and
 * `YAML.parse` threw with no guard. These helpers let explicit recovery entries
 * (never pure-read loaders) set the bad file aside (never silently destroyed)
 * and self-heal.
 */

const MAX_SALVAGE_BYTES = 2 * 1024 * 1024;
const MAX_BINARY_SEARCH_PROBES = 32;
const MAX_TOP_LEVEL_FALLBACK_PROBES = 8;

/**
 * Canonicalize a project or file path using `realpathSync.native` on the nearest
 * existing ancestor so symlinks, junctions, slash styles, and Windows casing
 * produce one stable key even before the leaf directory or file exists.
 */
export function canonicalizeFsPath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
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

/**
 * 隔离根目录：`~/.closure/quarantine/`（旧环境变量 `ORISON_QUARANTINE_ROOT` /
 * `CLOSURE_QUARANTINE_ROOT` 经 `readNamespaceEnvironment` 兼容注入）。
 */
export function quarantineRootDir(): string {
  return (
    readNamespaceEnvironment('QUARANTINE_ROOT') ?? path.join(resolveClosureDataDir(), 'quarantine')
  );
}

/**
 * Per-project quarantine subdirectory name with an 8-char SHA-256 suffix derived
 * from the canonical absolute project path, preventing same-basename projects at
 * different paths (e.g. `D:\Old\MyBook` vs `E:\New\MyBook`) from colliding or
 * cross-locking recovery state.
 */
export function quarantineProjectSubdirName(projectDir: string): string {
  const resolved = path.resolve(projectDir);
  const dirName = path.basename(resolved) || 'project';
  const canonical = canonicalizeFsPath(resolved);
  const hash8 = createHash('sha256').update(canonical).digest('hex').slice(0, 8);
  return `${dirName}-${hash8}`;
}

export function quarantineProjectDir(projectDir: string): string {
  return path.join(quarantineRootDir(), quarantineProjectSubdirName(projectDir));
}

/**
 * Move a corrupt file out of the way into the per-project hashed quarantine
 * directory (`<quarantineRoot>/<dirName>-<hash8>/<file>.corrupt-<timestamp>`).
 *
 * Cross-device fallback uses copy+unlink; if unlink fails after copy succeeds,
 * the duplicate copy is cleaned up best-effort before returning `null` so no
 * orphan backup is left behind while the original file remains in place.
 */
export function backupCorruptFile(filePath: string): string | null {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const resolvedFile = path.resolve(filePath);
  const projectDir = path.dirname(resolvedFile);
  const backupDir = quarantineProjectDir(projectDir);
  const backupPath = path.join(backupDir, `${path.basename(resolvedFile)}.corrupt-${stamp}`);
  try {
    mkdirSync(backupDir, { recursive: true });
    renameSync(resolvedFile, backupPath);
    return backupPath;
  } catch {
    let copied = false;
    try {
      mkdirSync(backupDir, { recursive: true });
      copyFileSync(resolvedFile, backupPath);
      copied = true;
      unlinkSync(resolvedFile);
      return backupPath;
    } catch {
      if (copied) {
        try {
          unlinkSync(backupPath);
        } catch {
          // Best-effort cleanup of partial cross-device copy.
        }
      }
      return null;
    }
  }
}

function tryParseYamlObjectPrefix(lines: string[], end: number): Record<string, unknown> | null {
  if (end <= 0) return null;
  const candidate = lines.slice(0, end).join('\n');
  try {
    const parsed = YAML.parse(candidate);
    if (isPlainRecord(parsed)) {
      return parsed;
    }
  } catch {
    // Prefix still breaks the parser.
  }
  return null;
}

/**
 * Salvage the largest leading slice of a corrupt YAML string that still parses
 * to a non-null plain object.
 *
 * Uses O(N log N) binary search with a byte-size circuit-breaker and bounded
 * probe budget so multi-megabyte corrupt files never freeze the Electron main
 * thread (previously O(N^2) line-by-line parsing).
 */
export function salvageYamlPrefix(raw: string): Record<string, unknown> | null {
  if (!raw || raw.trim().length === 0) return null;

  let bounded = raw;
  if (bounded.length > MAX_SALVAGE_BYTES) {
    const cut = bounded.lastIndexOf('\n', MAX_SALVAGE_BYTES);
    bounded = cut > 0 ? bounded.slice(0, cut) : bounded.slice(0, MAX_SALVAGE_BYTES);
  }

  const lines = bounded.split('\n');
  if (lines.length === 0) return null;

  let lo = 1;
  let hi = lines.length;
  let bestEnd = 0;
  let bestObj: Record<string, unknown> | null = null;
  let probes = 0;

  while (lo <= hi && probes < MAX_BINARY_SEARCH_PROBES) {
    const mid = (lo + hi) >>> 1;
    probes += 1;
    const parsed = tryParseYamlObjectPrefix(lines, mid);
    if (parsed) {
      bestEnd = mid;
      bestObj = parsed;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  // If binary search found nothing (e.g. a malformed mid-file flow construct
  // caused mid probes to fail, or leading comments preceded the first key),
  // probe a small bounded set of top-level key boundaries.
  if (!bestObj) {
    const topLevelBoundaries: number[] = [];
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i];
      if (line.length > 0 && !/^\s/.test(line) && !line.startsWith('#')) {
        topLevelBoundaries.push(i);
      }
    }
    if (topLevelBoundaries.length > 0) {
      let bLo = 0;
      let bHi = topLevelBoundaries.length - 1;
      let bProbes = 0;
      while (bLo <= bHi && bProbes < MAX_TOP_LEVEL_FALLBACK_PROBES) {
        const bMid = (bLo + bHi) >>> 1;
        bProbes += 1;
        const parsed = tryParseYamlObjectPrefix(lines, topLevelBoundaries[bMid]);
        if (parsed) {
          bestEnd = topLevelBoundaries[bMid];
          bestObj = parsed;
          bLo = bMid + 1;
        } else {
          bHi = bMid - 1;
        }
      }
    }
  }

  // If we stopped before a multi-line construct that closes cleanly at the next
  // top-level key boundary, do 1 bounded check for that next boundary.
  if (bestObj && bestEnd < lines.length) {
    for (let i = bestEnd + 1; i < lines.length; i++) {
      const line = lines[i];
      if (line.length > 0 && !/^\s/.test(line) && !line.startsWith('#')) {
        const extended = tryParseYamlObjectPrefix(lines, i);
        if (extended) {
          bestObj = extended;
        }
        break;
      }
    }
  }

  return bestObj;
}
