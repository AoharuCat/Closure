import type { EmotionPoint, PacingCurve } from '@closure/shared-contracts';
import {
  isRestrictedJsonRecord,
  pruneRestrictedJsonValue,
} from '@closure/shell-core/core/restrictedBlockSanitizer';

export const EMOTION_ADULT_PRUNE_OPTS = { stripAuthorOnly: false, stripAdultOnly: true } as const;

export const AUTHORIAL_EMOTION_POINT_FIELDS = [
  'authorPulse',
  'authorImpulseNote',
  'dualClimaxInChapterMode',
  'plotSignificance',
  'expandWordBudget',
] as const;

/** Strips author god-view extension fields from an emotion curve point. */
export function stripAuthorialEmotionPointFields<T extends Record<string, unknown>>(point: T): T {
  const next: Record<string, unknown> = { ...point };
  for (const field of AUTHORIAL_EMOTION_POINT_FIELDS) {
    delete next[field];
  }
  return next as T;
}

/**
 * Sanitizes emotion curve points for read callers:
 * - `!allowAdult`: filters restricted points/characters and prunes restricted text blocks.
 * - `povKind && povKind !== 'author'`: strips author god-view fields to prevent spoiler leakage.
 */
export function sanitizeEmotionCurvePointsForRead(
  points: readonly EmotionPoint[],
  opts: {
    allowAdult: boolean;
    povKind?: string;
    adultSceneIds?: ReadonlySet<string>;
    adultEpisodeIds?: ReadonlySet<string>;
    adultCardIds?: ReadonlySet<string>;
  },
): EmotionPoint[] {
  let out = [...points];
  if (!opts.allowAdult) {
    out = out
      .filter(
        (p) =>
          !opts.adultSceneIds?.has(p.refId) &&
          !opts.adultEpisodeIds?.has(p.refId) &&
          !isRestrictedJsonRecord(
            p as unknown as Record<string, unknown>,
            EMOTION_ADULT_PRUNE_OPTS,
          ),
      )
      .map((p) => {
        const nextChars = Array.isArray(p.characters)
          ? p.characters.filter(
              (c) =>
                !opts.adultCardIds?.has(c.characterId) &&
                !isRestrictedJsonRecord(
                  c as unknown as Record<string, unknown>,
                  EMOTION_ADULT_PRUNE_OPTS,
                ),
            )
          : p.characters;
        return pruneRestrictedJsonValue({ ...p, characters: nextChars }, EMOTION_ADULT_PRUNE_OPTS);
      });
  }
  if (opts.povKind !== undefined && opts.povKind !== 'author') {
    out = out.map(
      (p) =>
        stripAuthorialEmotionPointFields(p as unknown as Record<string, unknown>) as EmotionPoint,
    );
  }
  return out;
}

/**
 * Defense-in-depth write sanitizer for emotion curve points when `!allowAdult`.
 * Runs `pruneRestrictedJsonValue` across the point (covering `authorPulse`,
 * `authorImpulseNote`, `dualClimaxInChapterMode`, `plotSignificance`, `expandWordBudget`).
 */
export function sanitizeEmotionCurvePointForWrite(
  point: EmotionPoint,
  allowAdult: boolean,
): EmotionPoint {
  if (allowAdult) return point;
  const pruned = pruneRestrictedJsonValue(point, EMOTION_ADULT_PRUNE_OPTS);
  if (typeof pruned.authorImpulseNote === 'string' && pruned.authorImpulseNote.length === 0) {
    const { authorImpulseNote: _dropped, ...rest } = pruned;
    return rest;
  }
  return pruned;
}

/** Strips adult-scoped points and risk entries from a pacing curve when `!allowAdult`. */
export function sanitizePacingCurveForRead(
  curve: PacingCurve,
  adultEpisodeIds: ReadonlySet<string>,
  adultSceneIds: ReadonlySet<string>,
): PacingCurve {
  const filteredPoints = curve.points.filter(
    (pt) =>
      !adultEpisodeIds.has(pt.refId) &&
      !adultSceneIds.has(pt.refId) &&
      !isRestrictedJsonRecord(pt as unknown as Record<string, unknown>, EMOTION_ADULT_PRUNE_OPTS),
  );
  const adultRefTokenRe =
    adultEpisodeIds.size > 0 || adultSceneIds.size > 0
      ? new RegExp(
          `(?:^|[^A-Za-z0-9_-])(?:${[...adultEpisodeIds, ...adultSceneIds].map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?=$|[^A-Za-z0-9_-])`,
        )
      : null;
  const filteredRisks = Array.isArray(curve.risks)
    ? curve.risks.filter((r) => {
        if (typeof r === 'string') return !(adultRefTokenRe && adultRefTokenRe.test(r));
        const rec = r as unknown as Record<string, unknown>;
        if (isRestrictedJsonRecord(rec, EMOTION_ADULT_PRUNE_OPTS)) return false;
        const refs = [
          ...(typeof rec.refId === 'string' ? [rec.refId] : []),
          ...(Array.isArray(rec.refIds)
            ? rec.refIds.filter((v): v is string => typeof v === 'string')
            : []),
        ];
        return !refs.some((id) => adultEpisodeIds.has(id) || adultSceneIds.has(id));
      })
    : curve.risks;
  return pruneRestrictedJsonValue(
    { ...curve, points: filteredPoints, risks: filteredRisks },
    EMOTION_ADULT_PRUNE_OPTS,
  );
}
