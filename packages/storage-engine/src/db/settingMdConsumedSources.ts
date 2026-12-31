import { lstatSync, readdirSync, realpathSync, type BigIntStats } from 'node:fs';
import path from 'node:path';
import { foldPathForDenyOrKey, type PiNativeSettingSource } from '@closure/shared-contracts';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import { BYTE_LIMIT, readNativeConsumedFile } from '../fs/nativeConsumedFiles';
import {
  deepFreezeValue,
  isWithinRacyWriteGuard,
  sameBigIntFileStat,
} from '../fs/nativeProjectDocumentCache';
import { deriveSettingId, parseSettingMd } from './settingMd';

const SETTING_SOURCE_CACHE_MAX = 256;

interface SettingSourceCacheEntry {
  readonly dirDev: bigint;
  readonly dirIno: bigint;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly settingId: string;
  readonly byteLength: number;
  readonly source: PiNativeSettingSource['source'];
}

const settingSourceFileCache = new Map<string, SettingSourceCacheEntry>();

export function invalidateNativeSettingSourcesCache(): void {
  settingSourceFileCache.clear();
}

function tryCacheKey(directory: string, name: string): string | null {
  try {
    // sync-fs-allow: moved-stat-cache
    const physicalDir = realpathSync.native(directory);
    return foldPathForDenyOrKey(path.join(physicalDir, name));
  } catch {
    return null;
  }
}

/** Complete bounded settings inventory; absence is factual only for this exact original capture. */
export function captureNativeSettingSources(projectPath: string): readonly PiNativeSettingSource[] {
  const result: PiNativeSettingSource[] = [];
  const ids = new Set<string>();
  let total = 0;
  const visit = (directory: string, depth: number) => {
    assertWithinProject(projectPath, directory);
    if (depth > 16) throw new Error('native-setting-source-depth-unsupported');
    let dirStat: BigIntStats;
    try {
      // sync-fs-allow: moved-security-guard
      dirStat = lstatSync(directory, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' && depth === 0) return;
      throw error;
    }
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink())
      throw new Error('native-setting-source-directory-unsupported');
    // sync-fs-allow: moved-security-guard
    for (const name of readdirSync(directory).sort()) {
      const filePath = path.join(directory, name);
      assertWithinProject(projectPath, filePath);
      // sync-fs-allow: moved-security-guard
      const child = lstatSync(filePath, { bigint: true });
      if (child.isSymbolicLink()) throw new Error('native-setting-source-link-unsupported');
      if (child.isDirectory()) {
        visit(filePath, depth + 1);
        continue;
      }
      if (!name.toLowerCase().endsWith('.md')) continue;
      if (result.length >= 4096) throw new Error('native-setting-source-window-unsupported');
      const relativePath = path.relative(projectPath, filePath).replace(/\\/g, '/');
      const canUseCache =
        child.isFile() &&
        child.nlink === 1n &&
        child.ino !== 0n &&
        dirStat.ino !== 0n &&
        child.size <= BigInt(BYTE_LIMIT) &&
        !isWithinRacyWriteGuard(child.mtimeNs) &&
        !isWithinRacyWriteGuard(child.ctimeNs);
      const cacheKey = canUseCache ? tryCacheKey(directory, name) : null;
      const cached = cacheKey ? settingSourceFileCache.get(cacheKey) : undefined;
      if (
        cached &&
        cached.dirDev === dirStat.dev &&
        cached.dirIno === dirStat.ino &&
        sameBigIntFileStat(child, cached)
      ) {
        settingSourceFileCache.delete(cacheKey!);
        settingSourceFileCache.set(cacheKey!, cached);
        total += cached.byteLength;
        if (total > 64 * 1024 * 1024) throw new Error('native-setting-source-window-unsupported');
        if (!cached.settingId || ids.has(cached.settingId))
          throw new Error('native-setting-source-identity-ambiguous');
        ids.add(cached.settingId);
        result.push(
          Object.freeze({
            settingId: cached.settingId,
            relativePath,
            source: cached.source,
          }),
        );
        continue;
      }
      if (cacheKey) settingSourceFileCache.delete(cacheKey);

      const read = readNativeConsumedFile(filePath, projectPath);
      if (read.bytes === null) throw new Error('native-setting-source-disappeared');
      total += read.bytes.length;
      if (total > 64 * 1024 * 1024) throw new Error('native-setting-source-window-unsupported');
      const settingId = deriveSettingId(
        name,
        parseSettingMd(read.bytes.toString('utf8')).frontmatter,
      );
      if (!settingId || ids.has(settingId))
        throw new Error('native-setting-source-identity-ambiguous');
      ids.add(settingId);
      const frozenSource = deepFreezeValue(read.source);
      const fp = read.source.fingerprint;
      if (cacheKey && fp) {
        try {
          // sync-fs-allow: moved-stat-cache
          const postStat = lstatSync(filePath, { bigint: true });
          if (
            !postStat.isSymbolicLink() &&
            postStat.isFile() &&
            postStat.nlink === 1n &&
            postStat.ino !== 0n &&
            !isWithinRacyWriteGuard(postStat.mtimeNs) &&
            !isWithinRacyWriteGuard(postStat.ctimeNs) &&
            sameBigIntFileStat(postStat, {
              dev: BigInt(fp.dev),
              ino: BigInt(fp.ino),
              size: BigInt(fp.size),
              mtimeNs: BigInt(fp.mtimeNs),
              ctimeNs: BigInt(fp.ctimeNs),
            })
          ) {
            if (settingSourceFileCache.size >= SETTING_SOURCE_CACHE_MAX) {
              const oldest = settingSourceFileCache.keys().next().value;
              if (oldest !== undefined) settingSourceFileCache.delete(oldest);
            }
            settingSourceFileCache.set(cacheKey, {
              dirDev: dirStat.dev,
              dirIno: dirStat.ino,
              dev: postStat.dev,
              ino: postStat.ino,
              size: postStat.size,
              mtimeNs: postStat.mtimeNs,
              ctimeNs: postStat.ctimeNs,
              settingId,
              byteLength: read.bytes.length,
              source: frozenSource,
            });
          }
        } catch {
          // Best-effort cache population; never affect read correctness.
        }
      }
      result.push(Object.freeze({ settingId, relativePath, source: frozenSource }));
    }
  };
  visit(path.join(projectPath, 'settings'), 0);
  return Object.freeze(result);
}
