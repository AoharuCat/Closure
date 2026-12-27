/**
 * Bounded disk & frontmatter readers supporting `ratingTrackPolicy.ts`.
 * Split out so every `core/` module stays well under 450 lines.
 */
import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  type BigIntStats,
} from 'node:fs';
import path from 'node:path';
import * as yaml from 'yaml';
import { hasExplicitR18Tag } from '@closure/shared-contracts';
import { getExecutionPolicyPorts } from './executionPolicyPorts';
import { hasRestrictedFrontmatterDocument } from './restrictedBlockSanitizer';
import { canonicalizeExistingRealpath } from './showcaseSandboxPolicy';
import { readProjectDocumentRecordSyncViaPort } from './projectDocumentReaderPort';
import {
  captureAbsentFileSnapshot,
  captureFileStatFromFd,
  getCachedChapterOverridesRecord,
  getCachedWritingRulesBookProfile,
  type TrackedTargetSnapshot,
} from './chapterTrackCache';
import {
  storeCachedChapterFrontmatter,
  tryGetCachedChapterFrontmatter,
  type ChapterFrontmatterPassMemo,
} from './chapterFrontmatterCache';

export function asPlainRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export const ADULT_TRACK_MARKERS = new Set([
  'adult_only',
  'dual_adult',
  'dual_track_adult',
  'adult_native_r18',
  'r18',
  'adult',
  'nsfw',
  '18+',
  'internal_unlocked',
]);

const FRONTMATTER_HEAD_BYTES = 16_384;

export const isTruthyFlag = (v: unknown): boolean =>
  v === true || (typeof v === 'string' && v.trim().toLowerCase() === 'true');

export const pickTrimmedStr = (...vals: unknown[]): string | undefined => {
  for (const v of vals) if (typeof v === 'string' && v.trim()) return v.trim();
  return undefined;
};

const isInsideProjectDir = (base: string, target: string): boolean => {
  const rel = path.relative(base, target);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
};

export function isAdultRatingValue(val: unknown): boolean {
  if (typeof val === 'string')
    return ADULT_TRACK_MARKERS.has(val.trim().toLowerCase()) || hasExplicitR18Tag(undefined, val);
  const rec = asPlainRecord(val);
  if (!rec) return false;
  const sex = typeof rec.sex === 'string' ? rec.sex.trim().toLowerCase() : '';
  return isTruthyFlag(rec.r18) || sex === 's3' || sex === 's4' || isAdultRatingValue(rec.rating);
}

export function hasExplicitAdultRecordSignal(rec: Record<string, unknown>): boolean {
  if (
    isTruthyFlag(rec.adult_only) ||
    isTruthyFlag(rec.adultOnly) ||
    isTruthyFlag(rec.r18) ||
    isTruthyFlag(rec.explicitAdult) ||
    isTruthyFlag(rec.explicit_adult)
  )
    return true;
  if (pickTrimmedStr(rec.rating_scope, rec.ratingScope)?.toLowerCase() === 'adult_only')
    return true;
  const track = pickTrimmedStr(rec.track, rec.rating_track, rec.ratingTrack)?.toLowerCase();
  return (
    Boolean(track && ADULT_TRACK_MARKERS.has(track)) ||
    isAdultRatingValue(rec.content_rating) ||
    isAdultRatingValue(rec.contentRating)
  );
}

export function readFrontmatterInfo(
  projectDir: string,
  relFile: string,
  onSnapshot?: (snapshot: TrackedTargetSnapshot | null) => void,
  passMemo?: ChapterFrontmatterPassMemo,
): { fm: Record<string, unknown>; rawAdult: boolean } {
  const resolvedBase = path.resolve(projectDir);
  const filePath = path.resolve(resolvedBase, relFile);
  if (!isInsideProjectDir(resolvedBase, filePath)) {
    onSnapshot?.(null);
    return { fm: {}, rawAdult: false };
  }
  let preLinkStat: BigIntStats;
  try {
    // sync-fs-allow: moved-security-guard
    preLinkStat = lstatSync(filePath, { bigint: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    onSnapshot?.(
      code === 'ENOENT' || code === 'ENOTDIR' ? captureAbsentFileSnapshot(filePath) : null,
    );
    return { fm: {}, rawAdult: false };
  }
  const realBase = passMemo ? passMemo.realBase : canonicalizeExistingRealpath(resolvedBase);
  const cached = tryGetCachedChapterFrontmatter(
    resolvedBase,
    filePath,
    realBase,
    preLinkStat,
    passMemo,
  );
  if (cached) {
    onSnapshot?.(cached.snapshot);
    return cached.value as { fm: Record<string, unknown>; rawAdult: boolean };
  }
  let fd: number | undefined;
  try {
    const realTarget = canonicalizeExistingRealpath(filePath);
    if (!isInsideProjectDir(realBase, realTarget)) {
      onSnapshot?.(null);
      return { fm: {}, rawAdult: false };
    }
    // sync-fs-allow: moved-security-guard
    fd = openSync(realTarget, 'r');
    // sync-fs-allow: moved-security-guard
    const fdBefore = fstatSync(fd, { bigint: true });
    const buf = Buffer.allocUnsafe(FRONTMATTER_HEAD_BYTES);
    // sync-fs-allow: moved-security-guard
    const n = readSync(fd, buf, 0, FRONTMATTER_HEAD_BYTES, 0);
    // sync-fs-allow: moved-security-guard
    const fdAfter = fstatSync(fd, { bigint: true });
    const snapshot = captureFileStatFromFd(filePath, preLinkStat, fdBefore, fdAfter);
    onSnapshot?.(snapshot);
    if (n <= 0) {
      const empty = { fm: {}, rawAdult: false };
      storeCachedChapterFrontmatter(resolvedBase, filePath, realBase, snapshot, empty, passMemo);
      return empty;
    }
    const raw = buf.subarray(0, n).toString('utf-8');
    if (!raw.startsWith('---') && !raw.startsWith('\uFEFF---')) {
      const plain = { fm: {}, rawAdult: false };
      storeCachedChapterFrontmatter(resolvedBase, filePath, realBase, snapshot, plain, passMemo);
      return plain;
    }
    const rawAdult = hasRestrictedFrontmatterDocument(raw, {
      stripAuthorOnly: false,
      stripAdultOnly: true,
    });
    const match = raw.match(/^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
    let fm: Record<string, unknown> = {};
    if (match) {
      try {
        fm = asPlainRecord(yaml.parse(match[1] ?? '')) ?? {};
      } catch {
        /* fallback to rawAdult */
      }
    }
    const parsed = { fm, rawAdult };
    storeCachedChapterFrontmatter(resolvedBase, filePath, realBase, snapshot, parsed, passMemo);
    return parsed;
  } catch {
    onSnapshot?.(null);
    return { fm: {}, rawAdult: false };
  } finally {
    if (fd !== undefined) {
      try {
        // sync-fs-allow: moved-security-guard
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

export function readProjectYamlRecord(projectDir: string): Record<string, unknown> | undefined {
  const reader = getExecutionPolicyPorts().readCachedRawProjectYamlWithSha;
  if (typeof reader === 'function') {
    const cached = reader(projectDir, { populateOnMiss: true });
    if (cached) return cached.doc;
  }
  return readProjectDocumentRecordSyncViaPort(path.resolve(projectDir)) ?? undefined;
}

export function readWritingRulesBookProfile(projectDir: string): string | undefined {
  if (!projectDir || !projectDir.trim()) return undefined;
  return getCachedWritingRulesBookProfile(projectDir, () => {
    const candidates = [
      path.resolve(projectDir, 'settings', 'writing-rules.json'),
      path.resolve(projectDir, '.closure', 'writing-rules.json'),
      path.resolve(projectDir, '.orison', 'writing-rules.json'),
    ];
    for (const rulesPath of candidates) {
      // sync-fs-allow: moved-security-guard
      if (!existsSync(rulesPath)) continue;
      try {
        // sync-fs-allow: moved-security-guard
        const parsed = asPlainRecord(JSON.parse(readFileSync(rulesPath, 'utf-8')));
        const profile = parsed?.bookDistributionProfile;
        if (typeof profile === 'string' && profile.trim().length > 0) {
          return profile.trim();
        }
      } catch {
        /* try next candidate */
      }
    }
    return undefined;
  });
}

export function readChapterOverridesRecord(
  projectDir: string,
): Record<string, Record<string, unknown>> {
  if (!projectDir || !projectDir.trim()) return {};
  return getCachedChapterOverridesRecord(projectDir, () => {
    const candidates = [
      path.resolve(projectDir, 'settings', 'chapter-rule-overrides.json'),
      path.resolve(projectDir, '.closure', 'chapter-rule-overrides.json'),
      path.resolve(projectDir, '.orison', 'chapter-rule-overrides.json'),
    ];
    for (const overridesPath of candidates) {
      // sync-fs-allow: moved-security-guard
      if (!existsSync(overridesPath)) continue;
      try {
        // sync-fs-allow: moved-security-guard
        const parsed = asPlainRecord(JSON.parse(readFileSync(overridesPath, 'utf-8')));
        if (!parsed) continue;
        const container = asPlainRecord(parsed.overrides) ?? parsed;
        const out: Record<string, Record<string, unknown>> = {};
        for (const [key, val] of Object.entries(container)) {
          const rec = asPlainRecord(val);
          if (rec) out[key] = rec;
        }
        return out;
      } catch {
        // try next candidate
      }
    }
    return {};
  }) as Record<string, Record<string, unknown>>;
}

export function extractDistributionFromOverride(overrideRec: Record<string, unknown> | undefined): {
  distributionMode?: string;
  canonMemoryPolicy?: string;
} {
  if (!overrideRec) return {};
  const dist = asPlainRecord(overrideRec.distributionPolicy) ?? overrideRec;
  const distributionMode = pickTrimmedStr(dist.distributionMode, dist.distribution_mode);
  const canonMemoryPolicy = pickTrimmedStr(dist.canonMemoryPolicy, dist.canon_memory_policy);
  return {
    ...(distributionMode ? { distributionMode } : {}),
    ...(canonMemoryPolicy ? { canonMemoryPolicy } : {}),
  };
}

export function chapterRelFileForRecord(
  chId: string,
  ch: Record<string, unknown>,
  explicitRelFile?: string,
): string {
  if (explicitRelFile) return explicitRelFile;
  const firstSec = asPlainRecord((Array.isArray(ch.sections) ? ch.sections : [])[0]);
  return pickTrimmedStr(firstSec?.content_file, firstSec?.contentFile) ?? `chapters/${chId}.md`;
}

export function chapterContentFileStem(ch: Record<string, unknown>): string | undefined {
  const firstSec = asPlainRecord((Array.isArray(ch.sections) ? ch.sections : [])[0]);
  const rel = pickTrimmedStr(firstSec?.content_file, firstSec?.contentFile);
  return rel ? path.posix.basename(rel.replace(/\\/g, '/')).replace(/\.md$/i, '') : undefined;
}
