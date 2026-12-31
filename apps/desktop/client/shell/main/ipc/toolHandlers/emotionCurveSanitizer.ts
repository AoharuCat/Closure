import {
  extractAuthorPulseFromPoint,
  type CurveEpisodeInput,
  type CurvePhaseInput,
  type EmotionPoint,
  type PacingCurve,
} from '@closure/shared-contracts';
import {
  isRestrictedJsonRecord,
  pruneRestrictedJsonValue,
} from '@closure/shell-core/core/restrictedBlockSanitizer';

export const EMOTION_ADULT_PRUNE_OPTS = { stripAuthorOnly: false, stripAdultOnly: true } as const;

export const AUTHORIAL_EMOTION_POINT_FIELDS = [
  'authorPulse',
  'author_pulse',
  'authorImpulseNote',
  'author_impulse_note',
  'dualClimaxInChapterMode',
  'dual_climax_in_chapter_mode',
  'plotSignificance',
  'plot_significance',
  'expandWordBudget',
  'expand_word_budget',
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

/** Defense-in-depth write sanitizer for emotion curve points when `!allowAdult`. */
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

/** Shared episode/phase extractor for mixed-granularity curve resolution. */
export function readCurveEpisodesAndPhases(doc: Record<string, unknown>): {
  episodes: CurveEpisodeInput[];
  episodeById: Map<string, CurveEpisodeInput>;
  phases: CurvePhaseInput[];
} {
  const episodes: CurveEpisodeInput[] = [];
  const episodeById = new Map<string, CurveEpisodeInput>();
  if (Array.isArray(doc.episode_outlines)) {
    for (const raw of doc.episode_outlines) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const rec = raw as Record<string, unknown>;
      const id = typeof rec.id === 'string' ? rec.id.trim() : '';
      const index = typeof rec.index === 'number' && Number.isInteger(rec.index) ? rec.index : -1;
      if (!id || index < 0) continue;
      const phase_ref =
        typeof rec.phase_ref === 'string' && rec.phase_ref.trim()
          ? rec.phase_ref.trim()
          : undefined;
      const ep: CurveEpisodeInput = { id, index, ...(phase_ref ? { phase_ref } : {}) };
      episodes.push(ep);
      episodeById.set(id, ep);
    }
  }
  const outline = (doc.outline_v2 ?? doc.outline) as { phases?: unknown } | undefined;
  const phases: CurvePhaseInput[] = [];
  if (Array.isArray(outline?.phases)) {
    for (const raw of outline.phases) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const id =
        typeof (raw as { id?: unknown }).id === 'string' ? (raw as { id: string }).id.trim() : '';
      if (id) phases.push({ id });
    }
  }
  return { episodes, episodeById, phases };
}

export function resolveActPhaseId(
  refId: string,
  phases: readonly CurvePhaseInput[],
): string | null {
  const trimmed = refId.trim();
  if (!trimmed || phases.length === 0) return null;
  if (phases.some((p) => p.id === trimmed)) return trimmed;
  const m =
    /^(?:act|phase|vol|volume)[-_:\s]*0*(\d+)$/i.exec(trimmed) ??
    /^第\s*0*(\d+)\s*[卷幕]$/.exec(trimmed);
  if (!m) return null;
  const idx = Number.parseInt(m[1]!, 10) - 1;
  return idx >= 0 && idx < phases.length ? phases[idx]!.id : null;
}

/** Preserve legacy snake_case / alias `authorPulse` fields on raw emotion curve points before strict parse. */
export function normalizeLegacyAuthorPulseFields(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const rec = raw as Record<string, unknown>;
  if (!Array.isArray(rec.points)) return raw;
  const points = rec.points.map((pt) => {
    if (!pt || typeof pt !== 'object' || Array.isArray(pt)) return pt;
    const p = pt as Record<string, unknown>;
    const ext = extractAuthorPulseFromPoint(p);
    return {
      ...p,
      ...(p.authorPulse === undefined && ext.isExplicit ? { authorPulse: ext.authorPulse } : {}),
      ...(p.authorImpulseNote === undefined && ext.authorImpulseNote
        ? { authorImpulseNote: ext.authorImpulseNote }
        : {}),
      ...(p.plotSignificance === undefined && ext.plotSignificance
        ? { plotSignificance: ext.plotSignificance }
        : {}),
      ...(p.dualClimaxInChapterMode === undefined && ext.dualClimaxInChapterMode
        ? { dualClimaxInChapterMode: ext.dualClimaxInChapterMode }
        : {}),
      ...(p.expandWordBudget === undefined && typeof ext.expandWordBudget === 'boolean'
        ? { expandWordBudget: ext.expandWordBudget }
        : {}),
    };
  });
  return { ...rec, points };
}
