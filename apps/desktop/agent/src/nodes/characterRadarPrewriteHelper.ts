import {
  collectAllStoryUnits,
  deriveCharacterPipelineRadar,
  formatCharacterPipelineRadarReminders,
  type ArcRegistry,
  type AssetCard,
  type CharacterPresenceRecord,
  type EpisodeOutline,
  type GrowthCurve,
  type RelationshipGraph,
} from '@closure/shared-contracts';
import { formatCompactPromptKv } from '../utils/compactPromptKv';

export function buildCharacterRadarRemindersFromRows(params: {
  rows: ReadonlyArray<Record<string, unknown>>;
  episodeOutlines: readonly EpisodeOutline[];
  targetOrdinal: number;
  assetCards: readonly AssetCard[];
  growthCurves?: readonly GrowthCurve[];
  arcRegistry?: Pick<ArcRegistry, 'beats'> | null;
  relationshipGraph?: RelationshipGraph | null;
}): { reminders: string[]; mentionRows: CharacterPresenceRecord[] } {
  const {
    rows,
    episodeOutlines,
    targetOrdinal,
    assetCards,
    growthCurves,
    arcRegistry,
    relationshipGraph,
  } = params;
  const hasRadarSource =
    rows.length > 0 ||
    Boolean(growthCurves?.length) ||
    Boolean(arcRegistry?.beats?.length) ||
    Boolean(relationshipGraph?.edges?.length);
  if (!hasRadarSource) return { reminders: [], mentionRows: [] };

  const ordByEp = new Map<string, number>();
  for (const ep of [...episodeOutlines].sort((a, b) => a.index - b.index)) {
    ordByEp.set(ep.id, ep.index);
  }
  const mentionRows: CharacterPresenceRecord[] = [];
  for (const r of rows) {
    const cardId =
      typeof r.cardId === 'string'
        ? r.cardId
        : typeof r.characterId === 'string'
          ? r.characterId
          : '';
    const epId = typeof r.episodeId === 'string' ? r.episodeId : '';
    const ord = ordByEp.get(epId);
    if (!cardId || ord === undefined || ord >= targetOrdinal) continue;
    mentionRows.push({
      cardId,
      episodeId: epId,
      ordinal: ord,
      ...(r.presence === 'mentioned'
        ? { presence: 'mentioned' as const }
        : { presence: 'present' as const }),
    });
  }
  const radar = deriveCharacterPipelineRadar({
    assetCards,
    growthCurves,
    arcRegistry,
    mentionRows,
    relationshipGraph,
    currentOrdinal: targetOrdinal,
    episodeOutlines,
    episodeOrdinalById: ordByEp,
    thresholds: { longAbsentChapters: 3 },
  });
  const reminders = formatCharacterPipelineRadarReminders(radar, 5);
  if (targetOrdinal >= 3 && reminders.length < 5) {
    const lastSeen = new Map<string, number>();
    for (const m of mentionRows) {
      if (m.cardId && m.ordinal !== undefined && m.ordinal > (lastSeen.get(m.cardId) ?? -1)) {
        lastSeen.set(m.cardId, m.ordinal);
      }
    }
    for (const [cardId, lastOrd] of lastSeen) {
      const gap = targetOrdinal - lastOrd;
      if (gap < 3 || radar.byCharacterId[cardId]) continue;
      reminders.push(
        `${assetCards.find((c) => c.id === cardId)?.name ?? cardId}(${cardId}) 已连续 ${gap} 章未显式出场`,
      );
      if (reminders.length >= 5) break;
    }
  }
  return { reminders, mentionRows };
}

export function scopeArcRegistryForBrief(
  rawArcLedger: unknown,
  isAuthor: boolean,
  targetOrdinal: number,
): { beats?: ReadonlyArray<{ episodeIndex?: number; [k: string]: unknown }> } | undefined {
  const ledger = rawArcLedger as
    | { beats?: ReadonlyArray<{ episodeIndex?: number; [k: string]: unknown }> }
    | undefined;
  if (!ledger || !Array.isArray(ledger.beats)) return undefined;
  if (!isAuthor) return ledger;
  return {
    ...ledger,
    beats: ledger.beats.filter(
      (b) => typeof b?.episodeIndex !== 'number' || b.episodeIndex <= targetOrdinal,
    ),
  };
}

export async function collectLongAbsentRemindersHelper(params: {
  invokeQueryMentions: () => Promise<
    { metadata?: { ok?: unknown; rows?: unknown } } | null | undefined
  >;
  skip?: boolean;
  episodeOutlines: readonly EpisodeOutline[];
  targetOrdinal: number;
  assetCards: readonly AssetCard[];
  growthCurves?: readonly GrowthCurve[];
  arcRegistry?: Pick<ArcRegistry, 'beats'> | null;
  relationshipGraph?: RelationshipGraph | null;
}): Promise<{ reminders: string[]; mentionRows: CharacterPresenceRecord[] }> {
  if (params.skip) return { reminders: [], mentionRows: [] };
  const res = await params.invokeQueryMentions();
  const rows =
    res?.metadata?.ok === true && Array.isArray(res.metadata.rows)
      ? (res.metadata.rows as Array<Record<string, unknown>>)
      : [];
  return buildCharacterRadarRemindersFromRows({
    rows,
    episodeOutlines: params.episodeOutlines,
    targetOrdinal: params.targetOrdinal,
    assetCards: params.assetCards,
    growthCurves: params.growthCurves,
    arcRegistry: params.arcRegistry,
    relationshipGraph: params.relationshipGraph,
  });
}
