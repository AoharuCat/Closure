import type {
  AuthorPulse,
  EmotionCurve,
  EmotionPoint,
  OutlinePhase,
  PlotSignificance,
  SceneNode,
} from '@closure/shared-contracts';

export interface EpisodeOrdinalLike {
  readonly id: string;
  readonly index: number;
  readonly phase_ref?: string;
}

export interface ResolvedTimelineEmotions {
  byNode: Map<string, EmotionPoint>;
  byChapter: Map<number, EmotionPoint>;
}

function isValidChapterIndex(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value < 10_000;
}

function parseOrdinalToZeroBased(rawDigits: string, zeroBased: boolean): number | null {
  const num = Number.parseInt(rawDigits, 10);
  if (!Number.isFinite(num)) return null;
  const idx = zeroBased ? num : num - 1;
  return isValidChapterIndex(idx) ? idx : null;
}

function resolveChapterIndexForPoint(
  refId: string,
  unit: EmotionCurve['unit'],
  episodeById: ReadonlyMap<string, EpisodeOrdinalLike>,
  numericIsZeroBased: boolean,
): number | null {
  const trimmed = refId.trim();
  if (!trimmed) return null;
  const directEp = episodeById.get(trimmed);
  if (directEp && isValidChapterIndex(directEp.index)) return directEp.index;

  const chMatch =
    /^(?:ch|chapter)[-_:\s]*0*(\d+)$/i.exec(trimmed) ?? /^第\s*0*(\d+)\s*章$/.exec(trimmed);
  if (chMatch) return parseOrdinalToZeroBased(chMatch[1]!, false);

  if (unit === 'episode') {
    const epMatch = /^(?:ep|episode)[-_:\s]*0*(\d+)$/i.exec(trimmed);
    if (epMatch) return parseOrdinalToZeroBased(epMatch[1]!, false);
    const shortEpMatch = /^e(\d+)$/i.exec(trimmed);
    if (shortEpMatch) return parseOrdinalToZeroBased(shortEpMatch[1]!, numericIsZeroBased);
  }

  if (/^\d+$/.test(trimmed)) return parseOrdinalToZeroBased(trimmed, numericIsZeroBased);
  return null;
}

function resolvePhaseIdForActPoint(
  refId: string,
  phases: readonly Pick<OutlinePhase, 'id'>[],
): string | null {
  const trimmed = refId.trim();
  if (!trimmed) return null;
  const direct = phases.find((p) => p.id === trimmed);
  if (direct) return direct.id;
  const ordinalMatch =
    /^(?:act|phase|vol|volume)[-_:\s]*0*(\d+)$/i.exec(trimmed) ??
    /^第\s*0*(\d+)\s*[卷幕]$/.exec(trimmed);
  if (ordinalMatch) {
    const idx = Number.parseInt(ordinalMatch[1]!, 10) - 1;
    if (idx >= 0 && idx < phases.length) return phases[idx]!.id;
  }
  return null;
}

/**
 * Full-granularity emotion curve resolver for L0 `desktop-agent` (mirrors UI
 * `EmotionOverlay.resolveEmotionPointsForTimeline` without cross-layer UI import).
 * Supports `scene`, `chapter`, `episode`, and `act` units.
 */
export function resolveEmotionPointsForTimeline(
  curve: EmotionCurve | undefined,
  nodes: readonly SceneNode[] | undefined,
  episodes?: readonly EpisodeOrdinalLike[],
  phases?: readonly Pick<OutlinePhase, 'id'>[],
): ResolvedTimelineEmotions {
  const byNode = new Map<string, EmotionPoint>();
  const byChapter = new Map<number, EmotionPoint>();
  if (!curve || curve.points.length === 0) return { byNode, byChapter };

  const byRefId = new Map<string, EmotionPoint>();
  for (const point of curve.points) byRefId.set(point.refId, point);

  if (curve.unit === 'scene') {
    for (const point of curve.points) byNode.set(point.refId, point);
    return { byNode, byChapter };
  }

  const safeEpisodes = Array.isArray(episodes) ? episodes : [];
  const episodeById = new Map<string, EpisodeOrdinalLike>();
  for (const ep of safeEpisodes) episodeById.set(ep.id, ep);

  const numericIsZeroBased = curve.points.some((p) => /^(?:e)?0$/i.test(p.refId.trim()));
  if (curve.unit === 'act') {
    const safePhases = Array.isArray(phases) ? phases : [];
    for (const point of curve.points) {
      const phaseId = resolvePhaseIdForActPoint(point.refId, safePhases);
      if (!phaseId) continue;
      for (const ep of safeEpisodes) {
        if (ep.phase_ref === phaseId && isValidChapterIndex(ep.index) && !byChapter.has(ep.index)) {
          byChapter.set(ep.index, point);
        }
      }
    }
  } else {
    for (const point of curve.points) {
      const idx = resolveChapterIndexForPoint(
        point.refId,
        curve.unit,
        episodeById,
        numericIsZeroBased,
      );
      if (idx !== null) byChapter.set(idx, point);
    }
  }

  const safeNodes = Array.isArray(nodes) ? nodes : [];
  for (const node of safeNodes) {
    const directNode = byRefId.get(node.id);
    if (directNode) {
      byNode.set(node.id, directNode);
      continue;
    }
    if (node.episodeId) {
      const directEp = byRefId.get(node.episodeId);
      if (directEp) {
        byNode.set(node.id, directEp);
        continue;
      }
      const ep = episodeById.get(node.episodeId);
      if (ep && isValidChapterIndex(ep.index)) {
        const chPt = byChapter.get(ep.index);
        if (chPt) {
          byNode.set(node.id, chPt);
          continue;
        }
      }
    }
    if (Array.isArray(node.presentationSpans)) {
      let spanMatch: EmotionPoint | undefined;
      for (const span of node.presentationSpans) {
        if (span && typeof span === 'object' && typeof span.episodeId === 'string') {
          const hit = byRefId.get(span.episodeId);
          if (hit) {
            spanMatch = hit;
            break;
          }
          const ep = episodeById.get(span.episodeId);
          if (ep && isValidChapterIndex(ep.index)) {
            const chPt = byChapter.get(ep.index);
            if (chPt) {
              spanMatch = chPt;
              break;
            }
          }
        }
      }
      if (spanMatch) {
        byNode.set(node.id, spanMatch);
        continue;
      }
    }
    const rawChapter = node.presentationOrder?.chapter;
    if (typeof rawChapter === 'number' && isValidChapterIndex(rawChapter)) {
      const chPt = byChapter.get(rawChapter);
      if (chPt) byNode.set(node.id, chPt);
    }
  }

  return { byNode, byChapter };
}

export function readAuthorPulseFromEmotionPoint(
  point: EmotionPoint | undefined,
): AuthorPulse | undefined {
  const pulse = (point as { authorPulse?: unknown } | undefined)?.authorPulse;
  return pulse === 'skip' || pulse === 'craft' || pulse === 'fond' || pulse === 'obsessed'
    ? pulse
    : undefined;
}

export function readPlotSignificanceFromEmotionPoint(
  point: EmotionPoint | undefined,
): PlotSignificance | undefined {
  const sig = (point as { plotSignificance?: unknown } | undefined)?.plotSignificance;
  return sig === 'transition' || sig === 'backbone' || sig === 'turning_point' ? sig : undefined;
}
