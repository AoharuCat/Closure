import type { ChapterDerivationStateEntry } from '@closure/storage-engine/db/chapterDerivationState';

/** Parses SQLite UTC (`YYYY-MM-DD HH:MM:SS`), ISO timestamps, or safe non-negative epoch ms. */
export function parseSqliteOrIsoTimestampMs(raw: unknown): number {
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) return raw;
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const trimmed = raw.trim();
    const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(trimmed)
      ? `${trimmed.replace(' ', 'T')}Z`
      : trimmed;
    const parsed = Date.parse(normalized);
    if (Number.isFinite(parsed) && parsed >= 0) return Math.floor(parsed);
  }
  return 0;
}

/** Returns the newest conservative mention timestamp in ms, or `undefined` if none exist. */
export function maxConservativeMentionTimestampMs(
  rows: ReadonlyArray<{ readonly source?: unknown; readonly updatedAt?: unknown }>,
): number | undefined {
  let latest: number | undefined;
  for (const row of rows) {
    if (row.source !== 'conservative') continue;
    const ts = parseSqliteOrIsoTimestampMs(row.updatedAt);
    if (latest === undefined || ts > latest) latest = ts;
  }
  return latest;
}

/**
 * Single-source clean-sync reconciliation predicate shared by chapter badge
 * (`listStaleChaptersForProject`) and source-update catalog (`sourceUpdateProducer`):
 * conservative mention rows are reconciled only when `chapter_derivation_state` holds an
 * explicit `cleared` watermark (`stale === false`) at or after the latest conservative timestamp.
 */
export function isMentionReconciledByCleanSync(
  derivationState:
    | Pick<ChapterDerivationStateEntry, 'stale' | 'reason' | 'updatedAtMs'>
    | undefined,
  conservativeMentionTs: number | undefined,
): boolean {
  if (conservativeMentionTs === undefined || derivationState === undefined) return false;
  return (
    derivationState.stale === false &&
    derivationState.reason === 'cleared' &&
    derivationState.updatedAtMs >= conservativeMentionTs
  );
}

/**
 * Mirrors `sourceObserver.ts` chapter-summary basis evidence check: `basis_json` must carry a
 * non-empty `sourceRefs` array containing at least one `chapter-file` or `world-generation` ref.
 */
export function hasChapterEvidenceBasisJson(basisJson: string | null | undefined): boolean {
  if (typeof basisJson !== 'string' || basisJson.trim().length === 0) return false;
  try {
    const parsed = JSON.parse(basisJson) as { sourceRefs?: unknown };
    if (!Array.isArray(parsed?.sourceRefs) || parsed.sourceRefs.length === 0) return false;
    return parsed.sourceRefs.some((candidate) => {
      if (!candidate || typeof candidate !== 'object') return false;
      const domain = (candidate as { domain?: unknown }).domain;
      return domain === 'chapter-file' || domain === 'world-generation';
    });
  } catch {
    return false;
  }
}
