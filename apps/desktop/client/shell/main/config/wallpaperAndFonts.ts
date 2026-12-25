import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
  type Stats,
} from 'node:fs';
import path from 'node:path';
import { app, type IpcMainInvokeEvent } from 'electron';
import type { ImportedFont } from '@closure/shared-contracts';
import { expandLinuxCaseInsensitiveFilters } from '@closure/shell-core/ipc/linuxDialogFilters';
import { getLogger } from '@closure/shell-core/logger';
import { showOpenDialogForEvent } from '../platform/macosDialog';
import {
  IMPORTABLE_FONT_EXTENSIONS,
  importFontFilesToDir,
  listImportedFontsFromDir,
  normalizeWallpaperFileName,
} from '@closure/shell-core/platform/systemFonts';
import {
  MAX_WALLPAPER_FILE_BYTES,
  WALLPAPER_EXTENSIONS,
  decodeWallpaperClosureFileUrl,
  encodeWallpaperClosureFileUrl,
} from '@closure/shell-core/wallpaperUrl';

/* ── Imported fonts ── */

export function getFontsDir(): string {
  return path.join(app.getPath('userData'), 'fonts');
}

/** Enumerate fonts imported into userData/fonts. */
export function listImportedFonts(): ImportedFont[] {
  return listImportedFontsFromDir(getFontsDir());
}

/** Open a sheet-attached file picker, validate/copy chosen font files into userData/fonts. */
export async function importFonts(event?: IpcMainInvokeEvent): Promise<ImportedFont[]> {
  const result = await showOpenDialogForEvent(event, {
    properties: ['openFile', 'multiSelections'],
    filters: expandLinuxCaseInsensitiveFilters([
      { name: 'Fonts', extensions: IMPORTABLE_FONT_EXTENSIONS.map((e) => e.slice(1)) },
    ]),
  });
  if (result.canceled) return listImportedFonts();
  return importFontFilesToDir(result.filePaths, getFontsDir());
}

/* ── App wallpaper ── */

let lastWallpaperVersion = 0;

function nextWallpaperVersion(): number {
  const now = Date.now();
  const next = now > lastWallpaperVersion ? now : lastWallpaperVersion + 1;
  lastWallpaperVersion = next;
  return next;
}

export function getWallpaperDir(): string {
  return path.join(app.getPath('userData'), 'wallpaper');
}

function isRegularNonSymlinkFile(targetPath: string): boolean {
  try {
    const st = lstatSync(targetPath);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

function isStrictlyInsideDir(baseDir: string, candidatePath: string): boolean {
  const rel = path.relative(path.resolve(baseDir), path.resolve(candidatePath));
  return Boolean(
    rel && rel !== '.' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel),
  );
}

function isSameFilePath(a: string, b: string): boolean {
  const normA = path.resolve(a);
  const normB = path.resolve(b);
  if (
    process.platform === 'win32' ? normA.toLowerCase() === normB.toLowerCase() : normA === normB
  ) {
    return true;
  }
  try {
    const realA = realpathSync.native(normA);
    const realB = realpathSync.native(normB);
    return process.platform === 'win32'
      ? realA.toLowerCase() === realB.toLowerCase()
      : realA === realB;
  } catch {
    return false;
  }
}

/**
 * Portable / drive-letter / private-profile move self-healing: rebind a persisted
 * `wallpaperUrl` to the current `getWallpaperDir()` when a regular non-symlink copy
 * with the same safe basename exists locally.
 */
export function rebindWallpaperUrlIfMoved(sanitizedUrl: string | undefined): string | undefined {
  if (!sanitizedUrl) return undefined;
  const decoded = decodeWallpaperClosureFileUrl(sanitizedUrl);
  if (!decoded) return sanitizedUrl;
  let wallpaperDir: string;
  try {
    wallpaperDir = path.resolve(getWallpaperDir());
  } catch {
    return sanitizedUrl;
  }
  const decodedAbs = path.resolve(decoded.filePath);
  if (isStrictlyInsideDir(wallpaperDir, decodedAbs) && isRegularNonSymlinkFile(decodedAbs)) {
    return sanitizedUrl;
  }
  const segments = decoded.filePath.replace(/\\/g, '/').split('/').filter(Boolean);
  const basename = segments[segments.length - 1] ?? '';
  if (
    !basename ||
    basename === '.' ||
    basename === '..' ||
    basename.includes('/') ||
    basename.includes('\\') ||
    basename.includes('\0') ||
    path.basename(basename) !== basename ||
    !WALLPAPER_EXTENSIONS.includes(
      path.extname(basename).toLowerCase() as (typeof WALLPAPER_EXTENSIONS)[number],
    )
  ) {
    return sanitizedUrl;
  }
  const reboundPath = path.join(wallpaperDir, basename);
  if (!isStrictlyInsideDir(wallpaperDir, reboundPath) || !isRegularNonSymlinkFile(reboundPath)) {
    return sanitizedUrl;
  }
  try {
    const realDir = realpathSync.native(wallpaperDir);
    const realFile = realpathSync.native(reboundPath);
    if (!isStrictlyInsideDir(realDir, realFile)) {
      return sanitizedUrl;
    }
  } catch {
    return sanitizedUrl;
  }
  return `${encodeWallpaperClosureFileUrl(reboundPath)}${decoded.querySuffix}`;
}

/**
 * Open a file picker (single image), validate & copy into `userData/wallpaper/<basename>`,
 * and return a cache-busted `closure-file:///` URL.
 */
export async function importWallpaper(event?: IpcMainInvokeEvent): Promise<{ url: string } | null> {
  const result = await showOpenDialogForEvent(event, {
    properties: ['openFile'],
    filters: expandLinuxCaseInsensitiveFilters([
      { name: 'Images', extensions: WALLPAPER_EXTENSIONS.map((e) => e.slice(1)) },
    ]),
  });
  if (result.canceled || !result.filePaths[0]) return null;
  const src = result.filePaths[0];
  const ext = path.extname(src).toLowerCase();
  if (!WALLPAPER_EXTENSIONS.includes(ext as (typeof WALLPAPER_EXTENSIONS)[number])) {
    throw new Error('WALLPAPER_INVALID_FILE: unsupported wallpaper image extension');
  }
  const baseName = path.basename(src);
  if (!baseName || baseName === '.' || baseName === '..' || baseName.includes('\0')) {
    throw new Error('WALLPAPER_INVALID_FILE: invalid wallpaper filename');
  }
  let srcStat: Stats;
  try {
    srcStat = lstatSync(src);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err), code },
      'wallpaper import: failed to inspect source file',
    );
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new Error('WALLPAPER_INVALID_FILE: wallpaper source file does not exist');
    }
    throw new Error('WALLPAPER_IMPORT_FAILED: unable to inspect wallpaper source file');
  }
  if (srcStat.isSymbolicLink() || !srcStat.isFile()) {
    throw new Error('WALLPAPER_INVALID_FILE: wallpaper source must be a regular file');
  }
  if (srcStat.size > MAX_WALLPAPER_FILE_BYTES) {
    throw new Error('WALLPAPER_FILE_TOO_LARGE: wallpaper file exceeds 30 MiB limit');
  }

  const dir = getWallpaperDir();
  const normalizedName = normalizeWallpaperFileName(src);
  const dest = path.join(dir, normalizedName);
  const sameFile = isSameFilePath(src, dest);
  try {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    if (!sameFile) {
      try {
        if (lstatSync(dest).isSymbolicLink()) {
          rmSync(dest, { force: true });
        }
      } catch {
        // dest does not exist yet
      }
      copyFileSync(src, dest);
    }
  } catch (err) {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err) },
      'wallpaper import: failed to copy wallpaper file',
    );
    throw new Error('WALLPAPER_IMPORT_FAILED: failed to copy wallpaper file');
  }

  const foldWallpaperKey = (name: string) =>
    process.platform === 'win32' || process.platform === 'darwin'
      ? name.normalize('NFC').toLowerCase()
      : name;
  const keepKey = foldWallpaperKey(normalizedName);
  try {
    for (const name of readdirSync(dir)) {
      const entryKey = foldWallpaperKey(name);
      if (entryKey === keepKey) continue;
      try {
        rmSync(path.join(dir, name), { recursive: true, force: true });
      } catch (cleanupErr) {
        getLogger().warn(
          {
            err: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
            file: name,
          },
          'wallpaper import: failed to remove stale wallpaper entry (non-fatal)',
        );
      }
    }
  } catch (listErr) {
    getLogger().warn(
      { err: listErr instanceof Error ? listErr.message : String(listErr) },
      'wallpaper import: failed to list wallpaper directory during cleanup (non-fatal)',
    );
  }

  return { url: `${encodeWallpaperClosureFileUrl(dest)}?v=${nextWallpaperVersion()}` };
}

/** Delete every file inside `userData/wallpaper` (the directory itself is kept). */
export function clearWallpaper(): void {
  const dir = getWallpaperDir();
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    try {
      rmSync(path.join(dir, name), { recursive: true, force: true });
    } catch {
      // Skip entries that can't be removed; the rest still clear.
    }
  }
}
