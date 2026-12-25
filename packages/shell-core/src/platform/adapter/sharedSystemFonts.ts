/**
 * Async cross-platform system font enumeration — ZERO Electron imports, ZERO sync fs.
 *
 * Bounded recursion + AppleDouble/junk filtering + `.ttc`/`.otc` collection annotation.
 */

import type { Dirent } from 'node:fs';
import { readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  isMacosSystemJunkName,
  normalizeUnicodePath,
  type SystemFontEntry,
} from '@closure/shared-contracts';

const SYSTEM_SCAN_FONT_EXTENSIONS = new Set([
  '.ttf',
  '.otf',
  '.ttc',
  '.otc',
  '.woff',
  '.woff2',
  '.dfont',
]);

const DEFAULT_MAX_ENTRIES = 512;
const DEFAULT_MAX_FILES_SCANNED = 2_400;
const DEFAULT_MAX_DEPTH = 2;

const MONOSPACE_HINT_RE =
  /\b(?:mono|menlo|monaco|consolas|courier|fira\s*code|jetbrains|cascadia|inconsolata|iosevka|hack|sf\s*mono|andale|lucida\s*console|source\s*code)\b/i;

const CJK_HINT_RE =
  /(?:pingfang|hiragino|songti|heiti|kaiti|yuanti|stsong|stheiti|stkaiti|stfangsong|baoli|hannotate|hanzi|lisu|simsun|simhei|simkai|fangsong|microsoft\s*yahei|yahei|meiryo|yu\s*gothic|yu\s*mincho|malgun|apple\s*sd\s*gothic|applemyungjo|noto\s*(?:sans|serif)\s*(?:sc|tc|hk|jp|kr|cjk)|source\s*han|sarasa|lxgw|[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af])/i;

const STYLE_SUFFIX_RE =
  /[-_\s]+(Regular|Bold|Italic|BoldItalic|Bold\s*Italic|Medium|SemiBold|Semibold|DemiBold|Light|ExtraLight|UltraLight|Thin|Black|Heavy|Book|Oblique|Condensed|Expanded)$/i;

export interface ListSystemFontsAsyncDeps {
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly windir?: string;
  readonly localAppData?: string;
  readonly fontDirs?: readonly string[];
  readonly maxEntries?: number;
  readonly maxFilesScanned?: number;
  readonly maxDepth?: number;
  readonly readdirFn?: (
    dir: string,
    opts: { withFileTypes: true },
  ) => Promise<readonly Pick<Dirent, 'name' | 'isDirectory' | 'isFile' | 'isSymbolicLink'>[]>;
}

export function resolveSystemFontDirsForPlatform(
  platform: NodeJS.Platform,
  homeDir: string = os.homedir(),
  windir: string = process.env.WINDIR ?? 'C:\\Windows',
  localAppData: string | undefined = process.env.LOCALAPPDATA,
): string[] {
  if (platform === 'darwin') {
    return [
      '/System/Library/Fonts',
      '/Library/Fonts',
      path.posix.join(homeDir.replace(/\\/g, '/'), 'Library', 'Fonts'),
    ];
  }
  if (platform === 'win32') {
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
  return { family, style };
}

export async function listSystemFontsAsync(
  deps: ListSystemFontsAsyncDeps = {},
): Promise<readonly SystemFontEntry[]> {
  const platform = deps.platform ?? process.platform;
  const homeDir = deps.homeDir ?? os.homedir();
  const readdirFn =
    deps.readdirFn ?? ((dir: string, opts: { withFileTypes: true }) => readdir(dir, opts));
  const maxEntries = Math.max(
    1,
    Math.min(2048, Math.floor(deps.maxEntries ?? DEFAULT_MAX_ENTRIES)),
  );
  const maxFiles = Math.max(
    10,
    Math.min(10_000, Math.floor(deps.maxFilesScanned ?? DEFAULT_MAX_FILES_SCANNED)),
  );
  const maxDepth = Math.max(0, Math.min(4, Math.floor(deps.maxDepth ?? DEFAULT_MAX_DEPTH)));
  const pathMod = platform === 'win32' ? path.win32 : path.posix;

  const rootDirs =
    deps.fontDirs ??
    resolveSystemFontDirsForPlatform(platform, homeDir, deps.windir, deps.localAppData);

  const byFamilyKey = new Map<
    string,
    { family: string; styles: Set<string>; monospace: boolean; cjk: boolean }
  >();
  let scannedFiles = 0;

  const visitDir = async (dir: string, depth: number): Promise<void> => {
    if (scannedFiles >= maxFiles || byFamilyKey.size >= maxEntries) return;
    let entries: readonly Pick<Dirent, 'name' | 'isDirectory' | 'isFile' | 'isSymbolicLink'>[];
    try {
      entries = await readdirFn(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (scannedFiles >= maxFiles || byFamilyKey.size >= maxEntries) break;
      const name = String(entry.name);
      if (isMacosSystemJunkName(name) || entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (depth < maxDepth) {
          await visitDir(pathMod.join(dir, name), depth + 1);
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
    await visitDir(dir, 0);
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
