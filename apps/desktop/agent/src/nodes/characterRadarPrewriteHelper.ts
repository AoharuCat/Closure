import {
  collectAllStoryUnits,
  deriveCharacterPipelineRadar,
  formatCharacterPipelineRadarReminders,
  type ArcRegistry,
  type AssetCard,
  type ChapterChainProjectInput,
  type CharacterPresenceRecord,
  type EpisodeOutline,
  type GrowthCurve,
  type RelationshipGraph,
  type SceneGraph,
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

export function buildArcAuditCharacterRadarPayload(params: {
  assetCards?: readonly AssetCard[] | null;
  growthCurves?: readonly GrowthCurve[] | null;
  arcBeats?: readonly NonNullable<ArcRegistry['beats']>[number][] | null;
  relationshipGraph?: RelationshipGraph | null;
  episodeOutlines?: ReadonlyArray<{ id: string; index: number }> | null;
  currentOrdinal: number;
}): Record<string, unknown> | undefined {
  if (!params.assetCards?.length) return undefined;
  const radar = deriveCharacterPipelineRadar({
    assetCards: params.assetCards,
    growthCurves: params.growthCurves,
    arcRegistry: params.arcBeats ? { beats: [...params.arcBeats] } : undefined,
    relationshipGraph: params.relationshipGraph,
    episodeOutlines: params.episodeOutlines,
    currentOrdinal: params.currentOrdinal,
  });
  if (!radar.characters.length) return undefined;
  const arcTypeById = new Map<string, string>();
  for (const card of params.assetCards) {
    if (card.type === 'character' && card.soulCraft?.arcType) {
      arcTypeById.set(card.id, card.soulCraft.arcType);
    }
  }
  return {
    currentOrdinal: radar.currentOrdinal,
    castSummary: radar.castSummary,
    characters: radar.characters.map((e) => ({
      characterId: e.characterId,
      characterName: e.characterName,
      tier: e.tier,
      highestRevealedLayer: e.highestRevealedLayer,
      plannedNextLayer: e.plannedNextLayer,
      stagnantAtL1: e.stagnantAtL1,
      needsL2WarmupBeforeDarkTurn: e.needsL2WarmupBeforeDarkTurn,
      sunflowerRisk: e.sunflowerRisk,
      ...(arcTypeById.has(e.characterId) ? { arcType: arcTypeById.get(e.characterId) } : {}),
    })),
  };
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

export function buildArcAuditContextHelper(args: {
  arcRef: string;
  arcKind: 'volume' | 'line' | 'growth' | 'unit';
  span: { fromEpisodeIndex: number; toEpisodeIndex: number };
  episodeOutlines: ChapterChainProjectInput['episode_outlines'];
  sceneGraph: SceneGraph | undefined;
  outlinePhases: unknown;
  storyUnits?: unknown;
  chaptersSinceLastBeat?: number;
  characterPipelineRadar?: Record<string, unknown>;
}): string {
  const chapterList = (Array.isArray(args.episodeOutlines) ? args.episodeOutlines : [])
    .filter(
      (e) =>
        typeof e?.index === 'number' &&
        e.index >= args.span.fromEpisodeIndex &&
        e.index <= args.span.toEpisodeIndex,
    )
    .map((e) => ({ id: e.id, index: e.index, title: e.title }));
  const structure =
    args.arcKind === 'volume'
      ? {
          phase:
            (Array.isArray(args.outlinePhases) ? args.outlinePhases : []).find(
              (p) => p && typeof p === 'object' && (p as { id?: unknown }).id === args.arcRef,
            ) ?? null,
        }
      : args.arcKind === 'unit'
        ? {
            unit:
              collectAllStoryUnits({
                phases: Array.isArray(args.outlinePhases)
                  ? (args.outlinePhases as ReadonlyArray<{
                      id?: string;
                      story_units?: ReadonlyArray<Record<string, unknown>>;
                    }>)
                  : undefined,
                story_units: Array.isArray(args.storyUnits)
                  ? (args.storyUnits as ReadonlyArray<Record<string, unknown>>)
                  : undefined,
              }).find((u) => u.id === args.arcRef) ?? null,
          }
        : args.arcKind === 'growth'
          ? {
              characterId: args.arcRef.startsWith('growth:')
                ? args.arcRef.slice('growth:'.length)
                : args.arcRef,
            }
          : {
              line:
                args.sceneGraph?.lines.find(
                  (l) => l && typeof l === 'object' && l.id === args.arcRef,
                ) ?? null,
            };
  return formatCompactPromptKv({
    auditTarget: {
      arcRef: args.arcRef,
      arcKind: args.arcKind,
      span: args.span,
      ...(args.chaptersSinceLastBeat !== undefined
        ? { chaptersSinceLastBeat: args.chaptersSinceLastBeat }
        : {}),
    },
    structure,
    chapterList,
    ...(args.characterPipelineRadar ? { characterPipelineRadar: args.characterPipelineRadar } : {}),
  });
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
