import type { RunSnapshot } from '../contracts/run';

/**
 * Shared chapter-chain node artifact reading helpers.
 * Consolidates identical `resolveEpisodeId`, `artifactAsRecord`, and `scalarOf`
 * definitions across `nodes/*.ts`.
 */

/**
 * Extract `episodeId` from a structured `{ episodeId, brief }` `chapter_brief_input` artifact.
 * Returns `undefined` when missing, non-object, or empty.
 */
export function resolveEpisodeId(chapterBriefInput: unknown): string | undefined {
  if (!chapterBriefInput || typeof chapterBriefInput !== 'object') return undefined;
  const obj = chapterBriefInput as Record<string, unknown>;
  if ('episodeId' in obj && typeof obj.episodeId === 'string' && obj.episodeId.length > 0) {
    return obj.episodeId;
  }
  return undefined;
}

/**
 * Safely read an artifact entry as a plain record (rejects null/undefined/primitives/arrays).
 */
export function artifactAsRecord(
  run: RunSnapshot,
  key: string,
): Record<string, unknown> | undefined {
  const raw = run.artifacts[key];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  return raw as Record<string, unknown>;
}

/**
 * Convert a scalar value to string, mapping `null` / `undefined` to `''`.
 */
export function scalarOf(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value);
}
