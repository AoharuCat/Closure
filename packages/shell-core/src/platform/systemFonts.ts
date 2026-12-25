/**
 * System font enumeration, imported font OOM/TTC guard, and macOS filename NFC helpers.
 *
 * - Enumerates OS font directories with bounded depth & entry caps (zero hang on huge font libs).
 * - Filters macOS AppleDouble (`._*`) & `.DS_Store` junk via single-source `isMacosSystemJunkName`.
 * - Rejects `.ttc`/`.otc` font collections & oversized files (> 16 MiB) during user font import to
 *   prevent 40-70 MB base64 IPC OOM and broken Chromium `@font-face` rules.
 */

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  type Dirent,
  type Stats,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isMacosSystemJunkName,
  normalizeUnicodePath,
  type ImportedFont,
  type SystemFontEntry,
} from '@closure/shared-contracts';

export const IMPORTABLE_FONT_EXTENSIONS = ['.ttf', '.otf', '.woff', '.woff2'] as const;
export const UNSUPPORTED_COLLECTION_FONT_EXTENSIONS = ['.ttc', '.otc'] as const;
export const SYSTEM_SCAN_FONT_EXTENSIONS = new Set([
  '.ttf',
  '.otf',
  '.ttc',
  '.otc',
  '.woff',
  '.woff2',
  '.dfont',
]);

/** 16 MiB cap prevents 40–70 MB macOS `.ttc` / huge CJK packs from exhausting base64 IPC memory. */
export const MAX_IMPORTED_FONT_BYTES = 16 * 1024 * 1024;
export const DEFAULT_MAX_SYSTEM_FONT_ENTRIES = 512;
export const DEFAULT_MAX_SYSTEM_FONT_FILES_SCANNED = 2_400;
export const DEFAULT_MAX_SYSTEM_FONT_DEPTH = 2;

const IMPORTED_FONT_MIME: Readonly<Record<string, string>> = Object.freeze({
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
});

const MONOSPACE_HINT_RE =
  /\b(?:mono|menlo|monaco|consolas|courier|fira\s*code|jetbrains|cascadia|inconsolata|iosevka|hack|sf\s*mono|andale|lucida\s*console|source\s*code)\b/i;

const CJK_HINT_RE =
  /(?:pingfang|hiragino|songti|heiti|kaiti|yuanti|stsong|stheiti|stkaiti|stfangsong|baoli|hannotate|hanzi|lisu|simsun|simhei|simkai|fangsong|microsoft\s*yahei|yahei|meiryo|yu\s*gothic|yu\s*mincho|malgun|apple\s*sd\s*gothic|applemyungjo|noto\s*(?:sans|serif)\s*(?:sc|tc|hk|jp|kr|cjk)|source\s*han|sarasa|lxgw|[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af])/i;

const STYLE_SUFFIX_RE =
  /[-_\s]+(Regular|Bold|Italic|BoldItalic|Bold\s*Italic|Medium|SemiBold|Semibold|DemiBold|Light|ExtraLight|UltraLight|Thin|Black|Heavy|Book|Oblique|Condensed|Expanded)$/i;

export interface ListSystemFontsDeps {
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly windir?: string;
  readonly fontDirs?: readonly string[];
  readonly maxEntries?: number;
  readonly maxFilesScanned?: number;
  readonly maxDepth?: number;
  readonly existsSync?: (p: string) => boolean;
  readonly readdirSync?: (
    p: string,
    opts: { withFileTypes: true },
  ) => readonly Pick<Dirent, 'name' | 'isDirectory' | 'isFile' | 'isSymbolicLink'>[];
}

export interface FontImportFsDeps {
  readonly existsSync?: (p: string) => boolean;
  readonly statSync?: (p: string) => Pick<Stats, 'isFile' | 'size'>;
  readonly readdirSync?: (p: string) => readonly string[];
  readonly readFileSync?: (p: string) => Buffer;
  readonly mkdirSync?: (p: string, opts: { recursive: true }) => void;
  readonly copyFileSync?: (src: string, dest: string) => void;
  readonly maxBytes?: number;
}

export function resolveDefaultSystemFontDirs(
  platform: NodeJS.Platform = process.platform,
  homeDir: string = os.homedir(),
  windir: string = process.env.WINDIR ?? 'C:\\Windows',
): string[] {
  if (platform === 'darwin') {
    return [
      '/System/Library/Fonts',
      '/Library/Fonts',
      path.posix.join(homeDir.replace(/\\/g, '/'), 'Library', 'Fonts'),
    ];
  }
  if (platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA;
    return [
      path.win32.join(windir, 'Fonts'),
      ...(localAppData ? [path.win32.join(localAppData, 'Microsoft', 'Windows', 'Fonts')] : []),
    ];
  }
  return [
    '/usr/share/fonts',
    '/usr/local/share/fonts',
    path.posix.join(homeDir.replace(/\\/g, '/'), '.local', 'share', 'fonts'),
    path.posix.join(homeDir.replace(/\\/g, '/'), '.fonts'),
  ];
}

function parseFontFileDescriptor(fileName: string): {
  family: string;
  style: string;
  isCollection: boolean;
} {
  const nfcName = normalizeUnicodePath(fileName);
  const ext = path.extname(nfcName).toLowerCase();
  const isCollection = ext === '.ttc' || ext === '.otc';
  const rawStem = nfcName.slice(0, nfcName.length - ext.length).trim();
  const styleMatch = STYLE_SUFFIX_RE.exec(rawStem);
  const family =
    (styleMatch ? rawStem.slice(0, styleMatch.index) : rawStem)
      .replace(/[_]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim() || rawStem;
  const style = isCollection
    ? 'collection'
    : styleMatch?.[1]
      ? styleMatch[1].replace(/\s+/g, ' ').trim()
      : 'Regular';
  return { family, style, isCollection };
}

/**
 * Enumerates installed OS fonts safely across macOS / Windows / Linux with bounded recursion,
 * AppleDouble/junk filtering, deduplication by family, and `.ttc` collection annotation.
 */
export function listSystemFonts(deps?: ListSystemFontsDeps): SystemFontEntry[] {
  const platform = deps?.platform ?? process.platform;
  const homeDir = deps?.homeDir ?? os.homedir();
  const existsFn = deps?.existsSync ?? existsSync;
  const readdirFn =
    deps?.readdirSync ?? ((dir: string, opts: { withFileTypes: true }) => readdirSync(dir, opts));
  const maxEntries = Math.max(
    1,
    Math.min(2048, Math.floor(deps?.maxEntries ?? DEFAULT_MAX_SYSTEM_FONT_ENTRIES)),
  );
  const maxFiles = Math.max(
    10,
    Math.min(10_000, Math.floor(deps?.maxFilesScanned ?? DEFAULT_MAX_SYSTEM_FONT_FILES_SCANNED)),
  );
  const maxDepth = Math.max(
    0,
    Math.min(4, Math.floor(deps?.maxDepth ?? DEFAULT_MAX_SYSTEM_FONT_DEPTH)),
  );
  const pathMod = platform === 'win32' ? path.win32 : path.posix;

  const rootDirs = deps?.fontDirs ?? resolveDefaultSystemFontDirs(platform, homeDir, deps?.windir);
  const byFamilyKey = new Map<
    string,
    { family: string; styles: Set<string>; monospace: boolean; cjk: boolean }
  >();
  let scannedFiles = 0;

  const visitDir = (dir: string, depth: number): void => {
    if (scannedFiles >= maxFiles || byFamilyKey.size >= maxEntries) return;
    if (!existsFn(dir)) return;
    let entries: readonly Pick<Dirent, 'name' | 'isDirectory' | 'isFile' | 'isSymbolicLink'>[];
    try {
      entries = readdirFn(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (scannedFiles >= maxFiles || byFamilyKey.size >= maxEntries) break;
      const name = String(entry.name);
      if (isMacosSystemJunkName(name)) continue;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (depth < maxDepth) {
          visitDir(pathMod.join(dir, name), depth + 1);
        }
        continue;
      }
      if (!entry.isFile()) continue;
      scannedFiles += 1;
      const ext = pathMod.extname(name).toLowerCase();
      if (!SYSTEM_SCAN_FONT_EXTENSIONS.has(ext)) continue;

      const parsed = parseFontFileDescriptor(name);
      if (!parsed.family) continue;
      const key = parsed.family.toLowerCase();
      let bucket = byFamilyKey.get(key);
      if (!bucket) {
        if (byFamilyKey.size >= maxEntries) break;
        bucket = {
          family: parsed.family,
          styles: new Set<string>(),
          monospace: MONOSPACE_HINT_RE.test(parsed.family),
          cjk: CJK_HINT_RE.test(parsed.family),
        };
        byFamilyKey.set(key, bucket);
      }
      bucket.styles.add(parsed.style);
    }
  };

  for (const dir of rootDirs) {
    visitDir(dir, 0);
  }

  return Array.from(byFamilyKey.values())
    .sort((a, b) => a.family.localeCompare(b.family))
    .map((item) => ({
      family: item.family,
      displayName: item.family,
      styles: Array.from(item.styles).sort(),
      monospace: item.monospace,
      cjk: item.cjk,
    }));
}

export type FontImportValidationResult =
  | { readonly ok: true; readonly ext: string; readonly size: number }
  | {
      readonly ok: false;
      readonly code:
        | 'FONT_IMPORT_JUNK_SKIPPED'
        | 'FONT_IMPORT_TTC_UNSUPPORTED'
        | 'FONT_IMPORT_UNSUPPORTED_EXT'
        | 'FONT_IMPORT_TOO_LARGE'
        | 'FONT_IMPORT_UNREADABLE';
      readonly message: string;
    };

/**
 * Validates a user-selected font file before importing into `userData/fonts` or base64 IPC transfer.
 * Explicitly rejects `.ttc`/`.otc` collections and files exceeding `maxBytes` (default 16 MiB).
 */
export function validateImportableFontFile(
  filePath: string,
  deps?: Pick<FontImportFsDeps, 'statSync' | 'maxBytes'>,
): FontImportValidationResult {
  const baseName = path.basename(filePath);
  if (isMacosSystemJunkName(baseName)) {
    return {
      ok: false,
      code: 'FONT_IMPORT_JUNK_SKIPPED',
      message: `Skipped macOS system junk file: ${baseName}`,
    };
  }
  const ext = path.extname(baseName).toLowerCase();
  if ((UNSUPPORTED_COLLECTION_FONT_EXTENSIONS as readonly string[]).includes(ext)) {
    return {
      ok: false,
      code: 'FONT_IMPORT_TTC_UNSUPPORTED',
      message: `FONT_IMPORT_TTC_UNSUPPORTED: 字体集合文件 "${baseName}" (${ext}) 体积过大且不被浏览器 @font-face 支持，请导入单字体文件（.ttf / .otf / .woff / .woff2）。`,
    };
  }
  if (!(IMPORTABLE_FONT_EXTENSIONS as readonly string[]).includes(ext)) {
    return {
      ok: false,
      code: 'FONT_IMPORT_UNSUPPORTED_EXT',
      message: `FONT_IMPORT_UNSUPPORTED_EXT: 不支持的字体格式 "${ext || '(none)'}"。`,
    };
  }
  const maxBytes = deps?.maxBytes ?? MAX_IMPORTED_FONT_BYTES;
  try {
    const st = (deps?.statSync ?? statSync)(filePath);
    if (!st.isFile()) {
      return {
        ok: false,
        code: 'FONT_IMPORT_UNREADABLE',
        message: `Font path is not a regular file: ${baseName}`,
      };
    }
    if (st.size > maxBytes) {
      return {
        ok: false,
        code: 'FONT_IMPORT_TOO_LARGE',
        message: `FONT_IMPORT_TOO_LARGE: 字体文件 "${baseName}" (${Math.round(st.size / (1024 * 1024))} MiB) 超过 ${Math.round(maxBytes / (1024 * 1024))} MiB 导入上限，已拒绝以避免内存溢出。`,
      };
    }
    return { ok: true, ext, size: st.size };
  } catch {
    return {
      ok: false,
      code: 'FONT_IMPORT_UNREADABLE',
      message: `Font file cannot be read: ${baseName}`,
    };
  }
}

/**
 * Enumerates imported fonts from `userData/fonts`, filtering macOS `._*`/`.DS_Store` junk,
 * skipping `.ttc`/`.otc` collections and oversized files, and NFC-normalizing family names.
 */
export function listImportedFontsFromDir(dir: string, deps?: FontImportFsDeps): ImportedFont[] {
  const existsFn = deps?.existsSync ?? existsSync;
  if (!existsFn(dir)) return [];
  const readdirFn = deps?.readdirSync ?? readdirSync;
  const readFileFn = deps?.readFileSync ?? readFileSync;
  const results: ImportedFont[] = [];
  for (const name of readdirFn(dir)) {
    if (isMacosSystemJunkName(name)) continue;
    const fullPath = path.join(dir, name);
    const check = validateImportableFontFile(fullPath, deps);
    if (!check.ok) continue;
    const mime = IMPORTED_FONT_MIME[check.ext];
    if (!mime) continue;
    try {
      const base64 = readFileFn(fullPath).toString('base64');
      const nfcBase = normalizeUnicodePath(name);
      results.push({
        family: nfcBase.slice(0, nfcBase.length - path.extname(nfcBase).length),
        dataUrl: `data:${mime};base64,${base64}`,
      });
    } catch {
      // Skip unreadable entry
    }
  }
  return results.sort((a, b) => a.family.localeCompare(b.family));
}

/**
 * Validates and copies selected font files into `fontsDir`, rejecting `.ttc`/`.otc` and oversized
 * files with an explicit Error so the caller can surface an actionable error message.
 */
export function importFontFilesToDir(
  sourcePaths: readonly string[],
  fontsDir: string,
  deps?: FontImportFsDeps,
): ImportedFont[] {
  const existsFn = deps?.existsSync ?? existsSync;
  const mkdirFn = deps?.mkdirSync ?? mkdirSync;
  const copyFn = deps?.copyFileSync ?? copyFileSync;

  const validSources: Array<{ src: string; destName: string }> = [];
  const rejections: string[] = [];
  for (const src of sourcePaths) {
    const check = validateImportableFontFile(src, deps);
    if (!check.ok) {
      if (check.code === 'FONT_IMPORT_TTC_UNSUPPORTED' || check.code === 'FONT_IMPORT_TOO_LARGE') {
        rejections.push(check.message);
      }
      continue;
    }
    validSources.push({ src, destName: normalizeUnicodePath(path.basename(src)) });
  }

  if (rejections.length > 0 && validSources.length === 0) {
    throw new Error(rejections[0]!);
  }

  if (validSources.length > 0) {
    if (!existsFn(fontsDir)) mkdirFn(fontsDir, { recursive: true });
    for (const item of validSources) {
      try {
        copyFn(item.src, path.join(fontsDir, item.destName));
      } catch {
        // Skip files that cannot be copied; remaining files still import.
      }
    }
  }

  if (rejections.length > 0) {
    throw new Error(rejections[0]!);
  }

  return listImportedFontsFromDir(fontsDir, deps);
}

/** Normalizes a wallpaper filename to NFC so macOS NFD basenames match URL & CSS lookups reliably. */
export function normalizeWallpaperFileName(sourcePath: string): string {
  return normalizeUnicodePath(path.basename(sourcePath));
}
