import {
  canonical,
  type AssetCard,
  type CreativeFieldKey,
  type DeleteImpactProjectSnapshot,
  type DeleteImpactScanCounts,
  type DeleteImpactScanSummary,
} from '@closure/shared-contracts';

type TranslateFn = (key: string, vars?: Record<string, string | number>) => string;

type StoreSnapshotLike = {
  creativeFields: Partial<Record<CreativeFieldKey, unknown>>;
  novelChapters?: ReadonlyArray<unknown>;
  updateField: (field: CreativeFieldKey, data: unknown) => void;
};

const CASCADE_CREATIVE_FIELDS: ReadonlyArray<keyof DeleteImpactProjectSnapshot & CreativeFieldKey> =
  [
    'episode_outlines',
    'scene_graph',
    'promise_registry',
    'info_release_map',
    'emotion_curve',
    'pacing_curve',
    'growth_curve',
    'relationship_graph',
    'asset_cards',
    'arc_registry',
  ];

export function buildDeleteImpactSnapshotFromStore(
  state: Pick<StoreSnapshotLike, 'creativeFields' | 'novelChapters'>,
): DeleteImpactProjectSnapshot {
  const cf = state.creativeFields;
  return {
    episode_outlines: Array.isArray(cf.episode_outlines)
      ? (cf.episode_outlines as ReadonlyArray<Record<string, unknown>>)
      : undefined,
    scene_graph: (cf.scene_graph as Record<string, unknown> | null | undefined) ?? undefined,
    promise_registry:
      (cf.promise_registry as Record<string, unknown> | null | undefined) ?? undefined,
    info_release_map:
      (cf.info_release_map as Record<string, unknown> | null | undefined) ?? undefined,
    emotion_curve: (cf.emotion_curve as Record<string, unknown> | null | undefined) ?? undefined,
    pacing_curve: (cf.pacing_curve as Record<string, unknown> | null | undefined) ?? undefined,
    growth_curve: cf.growth_curve,
    relationship_graph:
      (cf.relationship_graph as Record<string, unknown> | null | undefined) ?? undefined,
    asset_cards: Array.isArray(cf.asset_cards)
      ? (cf.asset_cards as ReadonlyArray<Record<string, unknown>>)
      : undefined,
    arc_registry: (cf.arc_registry as Record<string, unknown> | null | undefined) ?? undefined,
    chapters: Array.isArray(state.novelChapters)
      ? (state.novelChapters as ReadonlyArray<Record<string, unknown>>)
      : undefined,
  };
}

const IMPACT_COUNT_ENTRIES: ReadonlyArray<{
  key: keyof DeleteImpactScanCounts;
  i18nKey: string;
}> = [
  { key: 'scene_graph', i18nKey: 'safeDelete.cascade.bucketSceneGraph' },
  { key: 'narrativeTimePlans', i18nKey: 'safeDelete.cascade.bucketNarrativeTime' },
  { key: 'promiseArrangements', i18nKey: 'safeDelete.cascade.bucketPromises' },
  { key: 'promiseBeats', i18nKey: 'safeDelete.cascade.bucketPromiseBeats' },
  { key: 'emotionCurvePoints', i18nKey: 'safeDelete.cascade.bucketEmotionCurve' },
  { key: 'pacingCurvePoints', i18nKey: 'safeDelete.cascade.bucketPacingCurve' },
  { key: 'growthCurve', i18nKey: 'safeDelete.cascade.bucketGrowthCurve' },
  { key: 'relationshipGraph', i18nKey: 'safeDelete.cascade.bucketRelationshipGraph' },
  { key: 'chapters', i18nKey: 'safeDelete.cascade.bucketChapters' },
  { key: 'episodeOutlines', i18nKey: 'safeDelete.cascade.bucketEpisodes' },
  { key: 'infoReleaseEntries', i18nKey: 'safeDelete.cascade.bucketInfoRelease' },
  { key: 'arcBeats', i18nKey: 'safeDelete.cascade.bucketArcBeats' },
  { key: 'assetCards', i18nKey: 'safeDelete.cascade.bucketAssetCards' },
];

export function formatDeleteImpactSummary(impact: DeleteImpactScanSummary, t: TranslateFn): string {
  if (impact.totalCount <= 0) return '';
  const items: string[] = [];
  for (const entry of IMPACT_COUNT_ENTRIES) {
    const count = impact.counts[entry.key];
    if (count > 0) {
      items.push(`• ${t(entry.i18nKey, { count })}`);
    }
  }
  const header = t('safeDelete.cascade.impactHeader', { total: impact.totalCount });
  const footer = t('safeDelete.cascade.impactFooter');
  return [header, ...items, footer].join('\n');
}

export function applyCascadeCleanupFields(
  changedFields: Partial<DeleteImpactProjectSnapshot>,
  updateField: (field: CreativeFieldKey, data: unknown) => void,
  options?: { skipFields?: ReadonlyArray<string> },
): void {
  const skip = new Set(options?.skipFields ?? []);
  for (const field of CASCADE_CREATIVE_FIELDS) {
    if (skip.has(field)) continue;
    if (
      Object.prototype.hasOwnProperty.call(changedFields, field) &&
      changedFields[field] !== undefined
    ) {
      updateField(field, changedFields[field]);
    }
  }
}

export interface PartitionedAssetCardCleanup {
  /**
   * Safe payload for `updateField('asset_cards', ...)`: preserves every original `location` card
   * verbatim so `locationHistoryChanged` stays false, while removing `deletedCardId` (if non-location)
   * and applying all non-location reference cleanups (e.g. faction headquarters / relationships).
   */
  nonLocationAssetCards: unknown[];
  /** True when at least one non-location card was removed or modified relative to `originalRaw`. */
  hasNonLocationChanges: boolean;
  /**
   * Location cards whose cleaned version differs from the original (e.g. dangling `relationships`
   * removed) and must be written sequentially via `authorLocationCard({ kind: 'replace-card', ... })`.
   */
  locationCardsToReplace: Array<{ locationId: string; card: AssetCard }>;
}

/**
 * Separates `asset_cards` cascade cleanup along the Location Card native-CAS boundary:
 * - Non-location cards (character / faction / prop / etc.) go through `updateField('asset_cards', ...)`
 *   with every `location` card kept byte-identical to `originalRaw` (`locationHistoryChanged === false`).
 * - Any `location` card whose references were scrubbed is emitted in `locationCardsToReplace` so the
 *   caller updates it through `authorLocationCard({ kind: 'replace-card', ... })`.
 */
export function partitionAssetCardsCleanupForLocationCas(
  originalRaw: unknown,
  cleanedRaw: unknown,
  deletedCardId?: string,
): PartitionedAssetCardCleanup {
  const original = Array.isArray(originalRaw) ? originalRaw : [];
  const cleaned = Array.isArray(cleanedRaw) ? cleanedRaw : null;

  const isLocationObj = (entry: unknown): entry is AssetCard & { id: string; type: 'location' } =>
    entry !== null &&
    typeof entry === 'object' &&
    (entry as Record<string, unknown>).type === 'location' &&
    typeof (entry as Record<string, unknown>).id === 'string';

  const originalLocById = new Map<string, AssetCard>();
  for (const item of original) {
    if (isLocationObj(item)) {
      originalLocById.set(item.id, item);
    }
  }

  const cleanedById = new Map<string, unknown>();
  if (cleaned) {
    for (const item of cleaned) {
      if (
        item !== null &&
        typeof item === 'object' &&
        typeof (item as Record<string, unknown>).id === 'string'
      ) {
        cleanedById.set((item as Record<string, unknown>).id as string, item);
      }
    }
  }

  const locationCardsToReplace: Array<{ locationId: string; card: AssetCard }> = [];
  if (cleaned) {
    for (const [locId, origLoc] of originalLocById.entries()) {
      if (deletedCardId && locId === deletedCardId) continue;
      const cleanedLoc = cleanedById.get(locId);
      if (isLocationObj(cleanedLoc) && canonical(cleanedLoc) !== canonical(origLoc)) {
        locationCardsToReplace.push({ locationId: locId, card: cleanedLoc });
      }
    }
  }

  const nonLocationAssetCards: unknown[] = [];
  let hasNonLocationChanges = false;
  for (const orig of original) {
    if (
      orig !== null &&
      typeof orig === 'object' &&
      typeof (orig as Record<string, unknown>).id === 'string'
    ) {
      const cardId = (orig as Record<string, unknown>).id as string;
      if (isLocationObj(orig)) {
        nonLocationAssetCards.push(orig);
        continue;
      }
      if (deletedCardId && cardId === deletedCardId) {
        hasNonLocationChanges = true;
        continue;
      }
      if (cleaned) {
        const nextCard = cleanedById.get(cardId);
        if (nextCard !== undefined) {
          if (canonical(nextCard) !== canonical(orig)) {
            hasNonLocationChanges = true;
          }
          nonLocationAssetCards.push(nextCard);
          continue;
        }
      }
    }
    nonLocationAssetCards.push(orig);
  }

  return {
    nonLocationAssetCards,
    hasNonLocationChanges,
    locationCardsToReplace,
  };
}
