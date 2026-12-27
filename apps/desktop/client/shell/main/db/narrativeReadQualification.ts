import path from 'node:path';
import type { SettingLinkSource } from '@closure/storage-engine/db/settingLinkSource';
import type { MaterialExtractionEvidence, MaterialReadEvidence } from './retrievalMaterialEvidence';
import { setImmediate as yieldToCaller } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import {
  buildCustomTableEvalSnapshot,
  canonicalSourceRefJson,
  chapterReadEligibility,
  chapterStateSummarySchema,
  doesEffectiveRatingTrackAllowAdult,
  evaluateCardActivationGates,
  isAdultOnlyAssetCard,
  resolveCardAtChapter,
  resolveChapterIdForEpisode,
  sameReadOrdinalDomain,
  sameSourceIdentity,
  sameSourceRevision,
  shouldExcludeChapterFromTrack,
  sourceLifecycleRefSchema,
  stripChapterFrontmatter,
  type AssetCard,
  type CardSchemaSpec,
  type CardStageResolutionContext,
  type ChapterTrackMetadata,
  type CustomTableEvalSnapshotMap,
  type EffectiveRatingTrack,
  type EffectiveRatingTrackDecision,
  type EntryHit,
  type NativeReadContext,
  type PublishedSourceSpan,
  type SourceQualification,
  type SourceRef,
} from '@closure/shared-contracts';
import { buildChunkIndexText } from '@closure/shared-contracts/server';
import { readCardSchemaOptionalSync } from '@closure/storage-engine/db/cardSchemaReader';
import {
  buildProjectChapterTrackMap,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import type { RerankEvidence } from '@closure/shell-core/model/localReranker/types';
import type { ToolHandlerContext } from '../ipc/toolHandlers/types';
import {
  hasResolvedEpisodeRefs,
  readReadContextProjectFacts,
} from '@closure/storage-engine/fs/readContextProjectFacts';
import { getDb, isDbOpen } from '@closure/storage-engine/db';
import {
  getCustomWorldTable,
  listCustomWorldTables,
  projectCustomWorldTableAtStoryTime,
} from '@closure/storage-engine/db/worldCustomTablesRepository';
import {
  latestPublishedWorldGeneration,
  listChapterSummaries,
  readChapterSummaryGeneration,
} from './worldStateRepository';
import { buildChapterSummaryBodyText, chapterSummaryEntryId } from './chapterSummaryIndexer';
import { qualifyChapterIndexStage } from './chapterIndexQualification';
import { readChapterSourceChecked, readChapterSynopsis } from './chapterChunkIndexer';
import {
  observeSourceLive,
  qualifyDerived,
  qualifySource,
  assertQualifiedSourceReadsCurrent,
  resolveProjectWorkIdentity,
} from '../fs/sourceObserver';
import { readPackageBOrdinalDomainRegistrationsViaPort } from '@closure/shell-core/core/dbRuntimePorts';
import { captureNativeOriginalRequestBookendForProject } from '@closure/shell-core/core/nativeDialoguePorts';
import type { readPackageBOrdinalDomainRegistrations as ReadPackageBOrdinalDomainRegistrations } from '../narrativeTime/packageBOrdinalDomains';
import type { PackageBCapturedActualTimeFact } from '../narrativeTime/packageBSourceCapture';
import {
  canonicalAssetCardBody,
  readAssetCardSource,
  assetCardIndexMatches,
  ASSET_CARD_TEXT_RECIPE,
  ASSET_CARD_COORDINATES,
  ASSET_CARD_REPRESENTATION_KIND,
  type AssetCardSource,
  type AssetCardRepresentation,
} from './assetCardSource';
import { readNativeChapterProjectDocumentWithShaReadonly } from '@closure/storage-engine/fs/nativeProjectDocument';

export type ChapterFactWithEpisodeRefs = {
  id: string;
  sort_order?: number;
  episodeRefs?: ReadonlyArray<string>;
};

type FactsWithEpisodes = {
  episodeOutlines: ReadonlyArray<{ id: string; index: number }> | undefined;
  novelChapters: ReadonlyArray<ChapterFactWithEpisodeRefs> | undefined;
};
/** Enrich stripped project facts with M:N novel.chapters[].episodeRefs when readable on disk. */
export function enrichFactsWithEpisodeRefs(
  projectDir: string,
  facts: FactsWithEpisodes | undefined,
): FactsWithEpisodes | undefined {
  const chapters = facts?.novelChapters;
  if (!facts || !chapters?.length || hasResolvedEpisodeRefs(facts)) return facts;
  if (chapters.some((ch) => Array.isArray(ch.episodeRefs))) return facts;
  try {
    const novel = readNativeChapterProjectDocumentWithShaReadonly(projectDir).doc.novel as
      | { chapters?: unknown }
      | undefined;
    if (!Array.isArray(novel?.chapters)) return facts;
    const refsById = new Map<string, string[]>();
    for (const raw of novel.chapters) {
      if (!raw || typeof raw !== 'object') continue;
      const { id, episodeRefs } = raw as { id?: unknown; episodeRefs?: unknown };
      if (typeof id !== 'string' || !Array.isArray(episodeRefs)) continue;
      const refs = episodeRefs.filter((v): v is string => typeof v === 'string' && v.length > 0);
      if (refs.length > 0) refsById.set(id, refs);
    }
    if (refsById.size === 0) return facts;
    return {
      ...facts,
      novelChapters: chapters.map((ch) =>
        refsById.has(ch.id) ? { ...ch, episodeRefs: refsById.get(ch.id) } : ch,
      ),
    };
  } catch {
    return facts;
  }
}

/** Determine whether an asset card represents a future-exclusive author reveal under a bounded horizon. */
export function isFutureExclusiveAssetCard(
  original: unknown,
  context: NativeReadContext,
  chapterOrdinalById?: ReadonlyMap<string, number>,
): boolean {
  if (context.h.kind !== 'chapter-bounded' || context.pov.kind !== 'author') return false;
  if (!original || typeof original !== 'object' || Array.isArray(original)) return false;
  const rec = original as Record<string, unknown>;
  const authorProfile = rec.authorProfile as { domain?: unknown } | undefined;
  if (authorProfile && typeof authorProfile === 'object' && authorProfile.domain === 'planned')
    return true;
  if (rec.visibility === 'future') return true;
  const details =
    rec.details && typeof rec.details === 'object' && !Array.isArray(rec.details)
      ? (rec.details as Record<string, unknown>)
      : undefined;
  if (details?.visibility === 'future') return true;
  const orderedIds = context.presentationOrder.orderedEpisodeIds;
  const targetOrdinal = context.h.targetOrdinal;
  const markers = [
    rec.firstAppearance,
    rec.revealEpisodeId,
    rec.revealChapterId,
    details?.firstAppearance,
    details?.revealEpisodeId,
    details?.revealChapterId,
  ];
  for (const marker of markers) {
    if (typeof marker !== 'string' || !marker.trim()) continue;
    const trimmed = marker.trim();
    const epOrd = orderedIds.indexOf(trimmed);
    if (epOrd > targetOrdinal) return true;
    const chOrd = chapterOrdinalById?.get(trimmed);
    if (chOrd !== undefined && chOrd > targetOrdinal) return true;
  }
  return false;
}

/**
 * Redact future-stage reveal fields on an already-appeared asset card under bounded `'author'` scope
 * (`> targetOrdinal`, `!arc.toEpisodeId || toOrd >= targetOrdinal` `suppressionArcs.postEvolutionNote`,
 * unlocked/future `truth.levels`, future `secrets`/`innerTruth`/`hiddenFace`/`masqueradeIdentities`).
 * Returns `null` if the entire card is future-exclusive.
 */
export function redactBoundedAuthorAssetCard(
  original: unknown,
  context: NativeReadContext,
  chapterOrdinalById?: ReadonlyMap<string, number>,
): Record<string, unknown> | null {
  if (!original || typeof original !== 'object' || Array.isArray(original)) return null;
  if (isFutureExclusiveAssetCard(original, context, chapterOrdinalById)) return null;
  if (context.h.kind !== 'chapter-bounded' || context.pov.kind !== 'author') {
    return original as Record<string, unknown>;
  }
  const orderedIds = context.presentationOrder.orderedEpisodeIds;
  const targetOrdinal = context.h.targetOrdinal;
  const resolveMarkerOrdinal = (marker: unknown): number | undefined => {
    if (typeof marker !== 'string') return undefined;
    const trimmed = marker.trim();
    if (!trimmed) return undefined;
    const epOrd = orderedIds.indexOf(trimmed);
    if (epOrd >= 0) return epOrd;
    return chapterOrdinalById?.get(trimmed);
  };
  const isAfterTarget = (marker: unknown): boolean => {
    const ord = resolveMarkerOrdinal(marker);
    return ord !== undefined && ord > targetOrdinal;
  };
  const BASE_FUTURE_KEYS = [
    'fromEpisodeId',
    'firstAppearance',
    'revealEpisodeId',
    'revealChapterId',
    'episodeId',
    'plannedRevealEpisodeRef',
  ];
  const isRecObj = (v: unknown): v is Record<string, unknown> =>
    Boolean(v && typeof v === 'object' && !Array.isArray(v));
  const hasFutureMarker = (
    obj: Record<string, unknown>,
    extraKeys: readonly string[] = [],
    omitPlannedReveal = false,
  ): boolean =>
    obj.visibility === 'future' ||
    obj.unlocked === false ||
    obj.locked === true ||
    BASE_FUTURE_KEYS.some(
      (k) => !(omitPlannedReveal && k === 'plannedRevealEpisodeRef') && isAfterTarget(obj[k]),
    ) ||
    extraKeys.some((k) => isAfterTarget(obj[k]));
  const redactSuppressionArcs = (rawArcs: unknown): unknown => {
    if (!Array.isArray(rawArcs)) return rawArcs;
    return rawArcs.flatMap((arc) => {
      if (!isRecObj(arc) || hasFutureMarker(arc)) return [];
      const rawTo = typeof arc.toEpisodeId === 'string' ? arc.toEpisodeId.trim() : '';
      const toOrd = rawTo ? resolveMarkerOrdinal(rawTo) : undefined;
      if (!rawTo || (toOrd !== undefined && toOrd >= targetOrdinal)) {
        const { postEvolutionNote: _futureEvo, ...safeArc } = arc;
        return [safeArc];
      }
      return [arc];
    });
  };
  const redactTruth = (rawTruth: unknown): unknown => {
    if (!isRecObj(rawTruth)) return rawTruth;
    if (hasFutureMarker(rawTruth)) return undefined;
    const nextTruth: Record<string, unknown> = { ...rawTruth };
    if (
      hasFutureMarker(rawTruth, ['levelsRevealEpisodeId', 'unlockEpisodeId']) ||
      rawTruth.levelsUnlocked === false
    ) {
      delete nextTruth.levels;
    } else if (Array.isArray(nextTruth.levels)) {
      nextTruth.levels = nextTruth.levels.filter((lv) => !isRecObj(lv) || !hasFutureMarker(lv));
    }
    return nextTruth;
  };
  const redactSecrets = (rawSecrets: unknown): unknown =>
    Array.isArray(rawSecrets)
      ? rawSecrets.filter((item) => !isRecObj(item) || !hasFutureMarker(item))
      : isRecObj(rawSecrets)
        ? hasFutureMarker(rawSecrets)
          ? undefined
          : rawSecrets
        : rawSecrets;

  const redactMasquerades = (rawMasks: unknown): unknown => {
    if (!Array.isArray(rawMasks)) return rawMasks;
    return rawMasks.flatMap((mask) => {
      if (!isRecObj(mask)) return [];
      if (!hasFutureMarker(mask, ['unmaskEpisodeId', 'unmaskChapterId'])) return [mask];
      if (hasFutureMarker(mask, [], true)) return [];
      const {
        unmaskCondition: _uc,
        plannedRevealEpisodeRef: _pr,
        unmaskEpisodeId: _ue,
        unmaskChapterId: _uch,
        ...safeMask
      } = mask;
      return [safeMask];
    });
  };

  const stripFutureField = (
    rawObj: Record<string, unknown>,
    field: string,
    revealKeys: string[],
    unlockKey: string,
  ) => {
    const copy = { ...rawObj };
    const sub = copy[field];
    if (
      hasFutureMarker(copy, revealKeys) ||
      copy[unlockKey] === false ||
      (sub &&
        typeof sub === 'object' &&
        !Array.isArray(sub) &&
        hasFutureMarker(sub as Record<string, unknown>))
    )
      delete copy[field];
    return copy;
  };
  const redactContainer = (
    container: Record<string, unknown>,
    isDetails: boolean,
  ): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(container)) {
      if (k === 'suppressionArcs') {
        out[k] = redactSuppressionArcs(v);
        continue;
      }
      if (k === 'truth' || k === 'secrets') {
        const cleaned = k === 'truth' ? redactTruth(v) : redactSecrets(v);
        if (cleaned !== undefined) out[k] = cleaned;
        continue;
      }
      if (k === 'masqueradeIdentities') {
        out[k] = redactMasquerades(v);
        continue;
      }
      const isObj = Boolean(v && typeof v === 'object' && !Array.isArray(v));
      if (k === 'personality' && isObj) {
        out[k] = stripFutureField(
          v as Record<string, unknown>,
          'innerTruth',
          ['innerTruthRevealEpisodeId', 'innerTruthRevealChapterId'],
          'innerTruthUnlocked',
        );
        continue;
      }
      if (k === 'ideology' && isObj) {
        out[k] = stripFutureField(
          v as Record<string, unknown>,
          'hiddenFace',
          ['hiddenFaceRevealEpisodeId', 'hiddenFaceRevealChapterId'],
          'hiddenFaceUnlocked',
        );
        continue;
      }
      if (
        (k === 'innerTruth' || k === 'hiddenFace') &&
        isObj &&
        hasFutureMarker(v as Record<string, unknown>)
      )
        continue;
      if (k === 'details' && !isDetails && isObj) {
        out[k] = redactContainer(v as Record<string, unknown>, true);
        continue;
      }
      if (isDetails && isObj && hasFutureMarker(v as Record<string, unknown>)) continue;
      out[k] = v;
    }
    return out;
  };

  return redactContainer(original as Record<string, unknown>, false);
}

function isAdultMarkedRecord(rec: Record<string, unknown>): boolean {
  return (
    rec.adultOnly === true ||
    rec.adult_only === true ||
    rec.ratingScope === 'adult_only' ||
    rec.rating_scope === 'adult_only'
  );
}

/** 非成人轨下剥离设定卡 `adultOnly` 自定义类别与字段（命中整卡标记返 `null`）。 */
export function stripAdultFieldsFromAssetCard(
  card: Record<string, unknown>,
  cardSchema?: CardSchemaSpec | null,
): Record<string, unknown> | null {
  if (isAdultMarkedRecord(card)) return null;
  const cardType = typeof card.type === 'string' ? card.type.trim() : '';
  const customCategory =
    typeof card.customCategory === 'string'
      ? card.customCategory.trim()
      : typeof card.custom_category === 'string'
        ? card.custom_category.trim()
        : '';
  const adultCatIds = new Set(
    (cardSchema?.customCategories ?? [])
      .filter((c) => c.adultOnly === true)
      .map((c) => c.id.trim().toLowerCase()),
  );
  if (adultCatIds.size > 0) {
    const cands = [customCategory, cardType].filter(Boolean).flatMap((v) => {
      const low = v.toLowerCase();
      return [low, low.replace(/^(?:custom:|category:)/, '')];
    });
    if (
      cands.some(
        (c) =>
          adultCatIds.has(c) || adultCatIds.has(`custom:${c}`) || adultCatIds.has(`category:${c}`),
      )
    )
      return null;
  }
  const adultFieldKeys = new Set(
    (cardSchema?.customFields ?? [])
      .filter((d) => d.adultOnly === true && typeof d.key === 'string' && d.key.trim().length > 0)
      .map((d) => d.key.trim()),
  );
  const stripValue = (val: unknown): unknown => {
    if (Array.isArray(val)) {
      return val
        .filter(
          (item) =>
            !(
              item &&
              typeof item === 'object' &&
              !Array.isArray(item) &&
              isAdultMarkedRecord(item as Record<string, unknown>)
            ),
        )
        .map(stripValue);
    }
    if (val && typeof val === 'object') {
      const rec = val as Record<string, unknown>;
      if (isAdultMarkedRecord(rec)) return undefined;
      const next: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rec)) {
        if (adultFieldKeys.has(k)) continue;
        const cleaned = stripValue(v);
        if (cleaned !== undefined) next[k] = cleaned;
      }
      return next;
    }
    return val;
  };
  const cleaned = stripValue(card);
  return cleaned && typeof cleaned === 'object' && !Array.isArray(cleaned)
    ? (cleaned as Record<string, unknown>)
    : null;
}

/** Resolve an asset card under `NativeReadContext` (future/POV/adult + AST gates + stage evolution). */
export function resolveAssetCardForReadContext(
  original: unknown,
  context: NativeReadContext,
  chapterOrdinalById?: ReadonlyMap<string, number>,
  cardSchema?: CardSchemaSpec | null,
  options?: {
    allowAdult?: boolean;
    effectiveRatingTrack?: EffectiveRatingTrack;
    customTableSnapshots?: CustomTableEvalSnapshotMap;
  },
): Record<string, unknown> | null {
  if (!original || typeof original !== 'object' || Array.isArray(original)) return null;
  const allowAdult =
    options?.effectiveRatingTrack !== undefined
      ? doesEffectiveRatingTrackAllowAdult(options.effectiveRatingTrack)
      : options?.allowAdult === true;
  if (context.h.kind === 'chapter-bounded') {
    const authorLike: NativeReadContext =
      context.pov.kind === 'author' ? context : { ...context, pov: { kind: 'author' } };
    if (isFutureExclusiveAssetCard(original, authorLike, chapterOrdinalById)) return null;
  }
  const redacted = redactBoundedAuthorAssetCard(original, context, chapterOrdinalById);
  if (!redacted) return null;
  const adultSafe = allowAdult ? redacted : stripAdultFieldsFromAssetCard(redacted, cardSchema);
  if (!adultSafe) return null;
  const snaps = options?.customTableSnapshots;
  if (snaps && !evaluateCardActivationGates(adultSafe as unknown as AssetCard, snaps).active)
    return null;

  const hasChapterScope = context.h.kind === 'chapter-bounded';
  const isNonAuthorPov = context.pov.kind !== 'author';
  if (!hasChapterScope && !isNonAuthorPov && !snaps) return adultSafe;
  if (
    typeof adultSafe.id !== 'string' ||
    typeof adultSafe.type !== 'string' ||
    typeof adultSafe.name !== 'string'
  )
    return adultSafe;

  const orderedIds = context.presentationOrder.orderedEpisodeIds;
  const targetOrdinal = context.h.kind === 'chapter-bounded' ? context.h.targetOrdinal : undefined;
  const targetChapterId =
    targetOrdinal !== undefined && chapterOrdinalById
      ? [...chapterOrdinalById].find(([, ord]) => ord === targetOrdinal)?.[0]
      : undefined;
  const stageCtx: CardStageResolutionContext = {
    orderedEpisodeIds: orderedIds,
    chapterOrdinalById,
    targetOrdinal,
    targetEpisodeId: targetOrdinal !== undefined ? orderedIds[targetOrdinal] : undefined,
    targetChapterId,
    pov:
      context.pov.kind === 'author'
        ? 'author'
        : context.pov.kind === 'character'
          ? 'character'
          : 'reader',
    cardSchema,
    customTableSnapshots: snaps,
  };
  const resolvedRecord = resolveCardAtChapter(adultSafe as unknown as AssetCard, stageCtx)
    .card as unknown as Record<string, unknown>;
  return allowAdult ? resolvedRecord : stripAdultFieldsFromAssetCard(resolvedRecord, cardSchema);
}

/** Optional request-wide graph meter. Ordinary tool reads retain their existing limits. */
export interface NarrativeReadWork {
  readonly remaining: number;
  charge(kind: 'sourceReads' | 'visitedNodes' | 'examinedEdges'): void;
}

/** A comparison only, never an acceptance or source qualification. Callers must
 * retain the native context, registered domain and accepted targeted fact. */
export function cognitionTimeWithinReadBound(
  t: NativeReadContext['t'],
  assertion: PackageBCapturedActualTimeFact['assertion'],
): boolean {
  if (
    t.kind !== 'actual-ordinal-bound' ||
    assertion.calendar ||
    assertion.original.precision !== 'ordinal' ||
    assertion.domain.workId !== t.ordinalDomainRef.workId ||
    assertion.domain.domainId !== t.ordinalDomainRef.domainId ||
    assertion.domain.revision !== t.ordinalDomainRef.revision
  )
    return false;
  const upper =
    assertion.value.kind === 'exact'
      ? assertion.value.tick
      : assertion.value.kind === 'approximate'
        ? assertion.value.upper
        : undefined;
  return upper !== undefined && BigInt(upper) <= BigInt(t.point);
}

export interface NarrativeEntryProof {
  entryId: string;
  label: 'eligible' | 'eligible-target-pre-edit' | 'plan-mode';
  sourceRef?: SourceRef;
  indexHash: string | null;
  byteStatus: 'verified-current' | 'unverified';
  domain?: 'derived-chapter-summary' | 'author-plan-reference' | 'character-belief';
  /** The entire request-local excerpt is covered; this never covers its parent chunk. */
  acceptedDisclosure?: {
    factId: string;
    claimId: string;
    acquisitionTimeId: string;
    disclosureTimeId: string;
  };
  sourceInput?: SettingLinkSource['input'];
  sourceRepresentation?: AssetCardRepresentation;
  sourceReason?: string;
  materialExtraction?: MaterialExtractionEvidence;
  settingLinks?: { status: string; reason: string; historicalQualification: 'unverified' };
  charStart?: number;
  charEnd?: number;
}

export interface CoveredNarrativeEntry {
  hit: EntryHit;
  status: string | null;
  evidence: RerankEvidence;
  basis: {
    kind: 'accepted-character-disclosure';
    sourceRef: SourceRef;
    start: number;
    end: number;
    supportingFacts: Array<{
      factId: string;
      claimId: string;
      characterCardId: string;
      characterSubjectId: string;
      acquisitionTimeId: string;
      disclosureTimeId: string;
      publication: SourceRef;
    }>;
  };
  assertCurrent(): void;
}

type Candidate = {
  entry_id: string;
  source_kind: string;
  chapter_id: string | null;
  entry_type: string;
  name: string;
  status: string | null;
  visibility: string;
  summary_text: string | null;
  content_hash: string | null;
  body_text: string;
  char_start: number | null;
  char_end: number | null;
  index_text: string | null;
  rating_scope?: string | null;
};

/** Request-local adapter over native context and the existing source/derived qualification ports. */
export class NarrativeReadScope {
  readonly context: NativeReadContext;
  readonly effectiveRatingTrack: EffectiveRatingTrackDecision;
  private readonly chapterTrackMap: ReadonlyMap<string, ChapterTrackMetadata>;
  private readonly excludedDualTrackChapterIds = new Set<string>();
  readonly chapters = new Map<
    string,
    { episodeId: string; ordinal: number; targetPreEdit: boolean }
  >();
  readonly episodes = new Map<
    string,
    { chapterId?: string; ordinal: number; targetPreEdit: boolean }
  >();
  readonly chapterOrdinalById = new Map<string, number>();
  readonly proofs = new Map<string, NarrativeEntryProof>();
  readonly coveredEntries = new Map<string, CoveredNarrativeEntry>();
  readonly diagnostics = {
    examined: 0,
    eligible: 0,
    exclusions: Object.create(null) as Record<string, number>,
  };
  private readonly referenceBodies = new Map<string, string>();
  private readonly redactedEntryBodies = new Map<string, string>();
  private readonly referenceAssertions = new Map<string, () => void>();
  private readonly materialQualifications = new Map<string, Promise<MaterialReadEvidence>>();
  private readonly sourceQualifications = new Map<
    string,
    Awaited<ReturnType<typeof qualifySource>>
  >();
  private settingQualification?: ReturnType<
    typeof import('./settingLinkQualification').qualifySettingLinkIndex
  >;
  private assetCardSource?: AssetCardSource;
  private cardSchema?: CardSchemaSpec | null;
  private customTableSnapshotsCache?: CustomTableEvalSnapshotMap | null;
  getCustomTableSnapshots(
    cards?: Iterable<unknown>,
    schemaArg?: CardSchemaSpec | null,
  ): CustomTableEvalSnapshotMap | undefined {
    if (this.customTableSnapshotsCache !== undefined)
      return this.customTableSnapshotsCache ?? undefined;
    if (!isDbOpen()) return undefined;
    const atT = this.context.t.kind === 'ordinal-bound' ? this.context.t.ceiling : undefined;
    if (atT === undefined && !this.planning) return undefined;
    const schema = schemaArg !== undefined ? schemaArg : this.loadCardSchemaOnce();
    const allowAdult = this.effectiveRatingTrack.allowAdult;
    const adultSubjectIds = !allowAdult && cards ? new Set<string>() : undefined;
    if (adultSubjectIds && cards) {
      for (const c of cards) {
        const cid = c && typeof c === 'object' ? (c as { id?: unknown }).id : undefined;
        if (typeof cid === 'string' && cid && isAdultOnlyAssetCard(c, schema))
          adultSubjectIds.add(cid);
      }
    }
    try {
      const opts = { allowAdult, ...(adultSubjectIds?.size ? { adultSubjectIds } : {}) };
      const sums = listCustomWorldTables(this.projectId, opts);
      if (sums.length === 0) {
        const hasAny = getDb()
          .prepare('SELECT 1 FROM closure_world_custom_table WHERE project_id = ? LIMIT 1')
          .get(this.projectId);
        this.customTableSnapshotsCache = hasAny ? new Map() : null;
        return this.customTableSnapshotsCache ?? undefined;
      }
      const loaded = sums
        .map((s) =>
          atT !== undefined
            ? projectCustomWorldTableAtStoryTime(this.projectId, s.tableId, atT, opts)
            : getCustomWorldTable(this.projectId, s.tableId, opts),
        )
        .filter((x): x is NonNullable<typeof x> => Boolean(x));
      this.customTableSnapshotsCache = buildCustomTableEvalSnapshot(loaded);
      return this.customTableSnapshotsCache;
    } catch {
      this.customTableSnapshotsCache = null;
      return undefined;
    }
  }
  private loadCardSchemaOnce(): CardSchemaSpec | null {
    if (this.cardSchema !== undefined) return this.cardSchema;
    try {
      this.cardSchema = readCardSchemaOptionalSync(this.host.projectDir);
    } catch {
      this.cardSchema = null;
    }
    return this.cardSchema;
  }
  private readonly dependencies = new Map<string, SourceRef>();
  private readonly products = new Map<string, SourceRef>();
  private readonly worldGenerationSnapshots = new Map<string, string>();
  private readonly currentText = new Map<string, string>();
  private readonly sourceHashes = new Map<string, string>();
  private readonly entrySnapshots = new Map<string, string>();
  private readonly worldSelections = new Map<string, () => void>();
  private readonly chapterStages = new Map<
    string,
    Awaited<ReturnType<typeof qualifyChapterIndexStage>>
  >();
  private readonly acceptedCaptures = new Map<
    string,
    ReturnType<typeof import('../narrativeTime/packageBSourceCapture').capturePackageBAcceptedFacts>
  >();
  private readonly captureAssertions = new Map<
    string,
    Awaited<
      ReturnType<
        typeof import('../narrativeTime/packageBSourceCapture').capturePackageBAcceptedFacts
      >
    >
  >();
  private ordinalRegistrations?: ReturnType<typeof ReadPackageBOrdinalDomainRegistrations>;
  private readonly closureMemo = new Map<string, boolean>();
  private readonly summaryQualifications = new Map<
    string,
    { snapshot: string; pending: Promise<boolean> }
  >();
  private closureWork = 0;
  private pinWorldGeneration(
    episodeId: string,
    generation: NonNullable<ReturnType<typeof latestPublishedWorldGeneration>>,
  ): void {
    const snapshot = JSON.stringify(generation);
    const previous = this.worldGenerationSnapshots.get(episodeId);
    if (previous !== undefined && previous !== snapshot)
      throw new Error(`read-dependency-changed:${episodeId}`);
    this.worldGenerationSnapshots.set(episodeId, snapshot);
  }
  private constructor(
    readonly projectId: string,
    readonly host: ToolHandlerContext,
    context: NativeReadContext,
    effectiveRatingTrack: EffectiveRatingTrackDecision,
    chapterTrackMap: ReadonlyMap<string, ChapterTrackMetadata>,
    private readonly originalBookend?: import('@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestBookend').NativeOriginalRequestBookend,
    readonly work?: NarrativeReadWork,
  ) {
    this.context = context;
    this.effectiveRatingTrack = effectiveRatingTrack;
    this.chapterTrackMap = chapterTrackMap;
  }

  static async open(
    projectId: string,
    host: ToolHandlerContext,
    meter?: NarrativeReadWork,
  ): Promise<NarrativeReadScope> {
    host.abort.throwIfAborted();
    if (!host.readContext || !host.validateReadContext) throw new Error('read-context-unavailable');
    const native = host.nativeTurnReference;
    if (native) meter?.charge('sourceReads');
    const originalBookend = native
      ? ((await captureNativeOriginalRequestBookendForProject({
          projectPath: host.projectDir,
          sessionId: native.sessionId ?? host.sessionId,
          originalRequestId: native.originalRequestId,
          toolOccurrence: native.toolOccurrence,
        })) as import('@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestBookend').NativeOriginalRequestBookend)
      : undefined;
    meter?.charge('sourceReads');
    await host.validateReadContext();
    host.abort.throwIfAborted();
    originalBookend?.assertCurrent();
    const chapterTrackMap = buildProjectChapterTrackMap(host.projectDir);
    const effectiveRatingTrack = resolveProjectEffectiveRatingTrack(host.projectDir, {
      readContext: host.readContext,
    });
    const scope = new NarrativeReadScope(
      projectId,
      host,
      host.readContext,
      effectiveRatingTrack,
      chapterTrackMap,
      originalBookend,
      meter,
    );
    meter?.charge('sourceReads');
    const facts = enrichFactsWithEpisodeRefs(
      host.projectDir,
      readReadContextProjectFacts(host.projectDir),
    );
    meter?.charge('sourceReads');
    const work = resolveProjectWorkIdentity(host.projectDir);
    if (
      !facts ||
      !work.ok ||
      work.identity.registryId !== projectId ||
      work.identity.workId !== scope.context.workId
    )
      throw new Error('read-context-work-mismatch');
    const orderedIds = scope.context.presentationOrder.orderedEpisodeIds;
    const isSafeChapterEpisodeSet = (ch: ChapterFactWithEpisodeRefs): boolean => {
      if (scope.context.pov.kind === 'author' || !Array.isArray(ch.episodeRefs)) return true;
      return ch.episodeRefs.every((ref) => {
        const idx = orderedIds.indexOf(ref);
        return idx === -1 || chapterReadEligibility(scope.context.h, idx).eligible;
      });
    };
    const isChapterAllowedByRatingTrack = (chapterId: string): boolean => {
      if (scope.effectiveRatingTrack.allowAdult) return true;
      if (
        shouldExcludeChapterFromTrack(
          chapterTrackMap.get(chapterId),
          scope.effectiveRatingTrack.track,
        )
      ) {
        scope.excludedDualTrackChapterIds.add(chapterId);
        return false;
      }
      return true;
    };
    for (const [ordinal, episodeId] of orderedIds.entries()) {
      meter?.charge('sourceReads');
      const explicitForOrdinal = (facts.novelChapters ?? []).filter(
        (ch) => Array.isArray(ch.episodeRefs) && ch.episodeRefs.includes(episodeId),
      );
      if (explicitForOrdinal.length > 0) {
        for (const ch of explicitForOrdinal) {
          const prevOrd = scope.chapterOrdinalById.get(ch.id);
          if (prevOrd === undefined || ordinal < prevOrd)
            scope.chapterOrdinalById.set(ch.id, ordinal);
        }
      } else {
        const mappedId = resolveChapterIdForEpisode(
          facts.episodeOutlines,
          facts.novelChapters,
          episodeId,
          undefined,
        );
        if (mappedId !== undefined && !scope.chapterOrdinalById.has(mappedId))
          scope.chapterOrdinalById.set(mappedId, ordinal);
      }
      const qualified = chapterReadEligibility(scope.context.h, ordinal);
      if (!qualified.eligible) continue;
      const targetPreEdit = qualified.targetPreEdit === true;
      if (explicitForOrdinal.length > 0) {
        const matching = explicitForOrdinal.filter(
          (ch) => isSafeChapterEpisodeSet(ch) && isChapterAllowedByRatingTrack(ch.id),
        );
        if (matching.length > 0) {
          scope.episodes.set(episodeId, { chapterId: matching[0].id, ordinal, targetPreEdit });
          for (const ch of matching) {
            const prev = scope.chapters.get(ch.id);
            if (!prev || (prev.targetPreEdit && !targetPreEdit))
              scope.chapters.set(ch.id, { episodeId, ordinal, targetPreEdit });
          }
        } else scope.episodes.set(episodeId, { ordinal, targetPreEdit });
        continue;
      }
      const chapterId = resolveChapterIdForEpisode(
        facts.episodeOutlines,
        facts.novelChapters,
        episodeId,
        undefined,
      );
      const allowedChapterId =
        chapterId !== undefined && isChapterAllowedByRatingTrack(chapterId) ? chapterId : undefined;
      scope.episodes.set(episodeId, {
        ...(allowedChapterId !== undefined ? { chapterId: allowedChapterId } : {}),
        ordinal,
        targetPreEdit,
      });
      if (allowedChapterId !== undefined && !scope.chapters.has(allowedChapterId))
        scope.chapters.set(allowedChapterId, { episodeId, ordinal, targetPreEdit });
    }
    return scope;
  }

  /** Projection of the actual recursive qualification; never a read grant. */
  archiveReadBasis() {
    return {
      context: {
        projectPath: this.context.projectPath,
        workId: this.context.workId,
        target: this.context.target,
        h: this.context.h,
        t: this.context.t,
        pov: this.context.pov,
        presentationOrder: this.context.presentationOrder,
      },
      sources: [...this.dependencies.values()],
      products: [...this.products.values()],
      generations: [...this.worldGenerationSnapshots],
      summaries: [...this.summaryQualifications].map(([id, value]) => ({
        id,
        snapshot: value.snapshot,
      })),
      entries: [...this.entrySnapshots].map(([id, snapshot]) => ({ id, snapshot })),
    };
  }

  get planning(): boolean {
    return this.context.h.kind === 'whole-book-author-plan' && this.context.pov.kind === 'author';
  }
  get boundedAuthor(): boolean {
    return this.context.h.kind === 'chapter-bounded' && this.context.pov.kind === 'author';
  }
  get authorReadable(): boolean {
    return this.planning || this.boundedAuthor;
  }
  isSummaryTimeEligible(storyTimeEnd: number | null): boolean {
    if (
      this.context.pov.kind === 'author' &&
      (this.context.t.kind === 'actual-ordinal-bound' || this.context.t.kind === 'unknown')
    ) {
      return true;
    }
    return (
      this.context.t.kind === 'ordinal-bound' &&
      storyTimeEnd !== null &&
      storyTimeEnd <= this.context.t.ceiling
    );
  }
  exclude(reason: string): false {
    this.diagnostics.exclusions[reason] = (this.diagnostics.exclusions[reason] ?? 0) + 1;
    return false;
  }

  /** Retain the actual bounded adjacency selection across later graph awaits. */
  pinWorldSelection(sql: string, bindings: readonly (string | number)[], rows: unknown): void {
    const key = JSON.stringify([sql, bindings]);
    const previous = this.worldSelections.get(key);
    if (previous) {
      previous();
      return;
    }
    const snapshot = JSON.stringify(rows);
    this.worldSelections.set(key, () => {
      this.host.abort.throwIfAborted();
      this.work?.charge('sourceReads');
      if (
        JSON.stringify(
          getDb()
            .prepare(sql)
            .all(...bindings),
        ) !== snapshot
      )
        throw new Error('read-world-selection-changed');
    });
  }

  private async current(ref: SourceRef): Promise<boolean> {
    this.host.abort.throwIfAborted();
    this.work?.charge('sourceReads');
    const result = await qualifySource({
      projectPath: this.host.projectDir,
      ref,
      signal: this.host.abort,
    });
    this.host.abort.throwIfAborted();
    if (result.status !== 'current') return this.exclude(`source-${result.status}`);
    this.dependencies.set(JSON.stringify(ref), ref);
    if (!this.sourceQualifications.has(JSON.stringify(ref)))
      this.sourceQualifications.set(JSON.stringify(ref), result);
    return true;
  }

  /** Full recursive dependency traversal; display caps never truncate this proof. */
  async qualifyRefs(rawRefs: unknown, depth = 0, ancestors = new Set<string>()): Promise<boolean> {
    if (!Array.isArray(rawRefs) || rawRefs.length === 0) return this.exclude('dependency-missing');
    if (depth > 4) return this.exclude('dependency-depth');
    for (const raw of rawRefs) {
      this.work?.charge('sourceReads');
      if (++this.closureWork > 4096) return this.exclude('dependency-work-limit');
      if (this.closureWork % 32 === 0) await yieldToCaller(undefined, { signal: this.host.abort });
      const parsed = sourceLifecycleRefSchema.safeParse(raw);
      if (!parsed.success) return this.exclude('dependency-invalid');
      const ref = parsed.data;
      if (
        ref.work.namespace !== 'project' ||
        ref.work.registryId !== this.projectId ||
        ref.work.workId !== this.context.workId
      )
        return this.exclude('dependency-other-work');
      const key = JSON.stringify(ref);
      if (ancestors.has(key)) return this.exclude('dependency-cycle');
      if (this.closureMemo.get(key) === true) continue;
      if (!(await this.current(ref))) return false;
      if (ref.domain === 'chapter-file') {
        const chapter = this.chapters.get(ref.sourceId);
        if (!chapter || chapter.targetPreEdit)
          return this.exclude('dependency-outside-published-h');
      } else if (ref.domain === 'world-generation' || ref.domain === 'chapter-summary') {
        this.work?.charge('sourceReads');
        const generation =
          ref.domain === 'world-generation'
            ? latestPublishedWorldGeneration(this.projectId, ref.sourceId)
            : undefined;
        const row =
          ref.domain === 'world-generation' ? generation?.basis : this.summaryBasis(ref.sourceId);
        const next = new Set(ancestors).add(key);
        if (!(await this.qualifyRefs(row?.sourceRefs, depth + 1, next))) return false;
        this.work?.charge('sourceReads');
        const result = await qualifyDerived({
          projectPath: this.host.projectDir,
          product: ref,
          signal: this.host.abort,
        });
        this.host.abort.throwIfAborted();
        if (result.status !== 'current') return this.exclude(`derived-${result.status}`);
        this.products.set(key, ref);
        if (generation) this.pinWorldGeneration(ref.sourceId, generation);
      } else if (
        !this.planning &&
        !(
          this.boundedAuthor &&
          (ref.domain === 'project-document' || ref.domain === 'creative-field')
        )
      ) {
        // Whole-document/config/projection inputs have no historical disclosure window.
        // Current bytes alone cannot prove they contained no future information.
        return this.exclude(`dependency-unbounded-${ref.domain}`);
      }
      this.closureMemo.set(key, true);
    }
    return true;
  }

  private summaryBasis(
    episodeId: string,
    row = readChapterSummaryGeneration(this.projectId, episodeId),
  ): { sourceRefs?: unknown } | undefined {
    if (!row?.basisJson || row.basisJson.length > 4 * 1024 * 1024) return undefined;
    try {
      return JSON.parse(row.basisJson) as { sourceRefs?: unknown };
    } catch {
      return undefined;
    }
  }

  async qualifyEpisode(episodeId: string): Promise<boolean> {
    const chapter = [...this.chapters.values()].find((value) => value.episodeId === episodeId);
    if (!chapter || chapter.targetPreEdit) return this.exclude('event-outside-published-h');
    this.work?.charge('sourceReads');
    const generation = latestPublishedWorldGeneration(this.projectId, episodeId);
    if (!generation?.basis) return this.exclude('generation-unverified');
    if (!(await this.qualifyRefs(generation.basis.sourceRefs))) return false;
    const work = {
      namespace: 'project' as const,
      registryId: this.projectId,
      workId: this.context.workId,
    };
    this.work?.charge('sourceReads');
    const observed = observeSourceLive(
      this.host.projectDir,
      { work, domain: 'world-generation', sourceId: episodeId },
      this.host.abort,
    );
    if (!observed.ok) return this.exclude('generation-unavailable');
    this.work?.charge('sourceReads');
    const result = await qualifyDerived({
      projectPath: this.host.projectDir,
      product: observed.observation.ref,
      signal: this.host.abort,
    });
    this.host.abort.throwIfAborted();
    if (result.status !== 'current') return this.exclude(`generation-${result.status}`);
    this.products.set(JSON.stringify(observed.observation.ref), observed.observation.ref);
    this.pinWorldGeneration(episodeId, generation);
    return true;
  }

  async qualifySummary(episodeId: string): Promise<boolean> {
    this.host.abort.throwIfAborted();
    const chapter =
      this.episodes.get(episodeId) ??
      [...this.chapters.values()].find((value) => value.episodeId === episodeId);
    if (!chapter || chapter.targetPreEdit || this.context.pov.kind === 'character')
      return this.exclude('summary-outside-disclosure');
    const row = readChapterSummaryGeneration(this.projectId, episodeId);
    if (!row || row.generation === null || !row.basisJson)
      return this.exclude('summary-generation-unverified');
    const snapshot = JSON.stringify(row);
    const previous = this.summaryQualifications.get(episodeId);
    if (previous) {
      if (previous.snapshot !== snapshot)
        throw new Error('read-summary-changed-during-qualification');
      return previous.pending;
    }
    const pending = (async () => {
      const work = {
        namespace: 'project' as const,
        registryId: this.projectId,
        workId: this.context.workId,
      };
      const observed = observeSourceLive(
        this.host.projectDir,
        { work, domain: 'chapter-summary', sourceId: episodeId },
        this.host.abort,
      );
      if (!observed.ok) return this.exclude('summary-source-unavailable');
      const assertSame = () => {
        this.host.abort.throwIfAborted();
        const current = observeSourceLive(
          this.host.projectDir,
          observed.observation.ref,
          this.host.abort,
        );
        if (
          !current.ok ||
          !sameSourceRevision(observed.observation.ref, current.observation.ref) ||
          JSON.stringify(readChapterSummaryGeneration(this.projectId, episodeId)) !== snapshot
        )
          throw new Error('read-summary-changed-during-qualification');
      };
      if (!(await this.qualifyRefs(this.summaryBasis(episodeId, row)?.sourceRefs))) return false;
      assertSame();
      const result = await qualifyDerived({
        projectPath: this.host.projectDir,
        product: observed.observation.ref,
        signal: this.host.abort,
      });
      assertSame();
      if (
        result.status !== 'current' ||
        !sameSourceRevision(observed.observation.ref, result.product)
      )
        return this.exclude(`summary-${result.status}`);
      this.products.set(JSON.stringify(observed.observation.ref), observed.observation.ref);
      return true;
    })();
    this.summaryQualifications.set(episodeId, { snapshot, pending });
    return pending;
  }

  async prepareEntries(): Promise<readonly string[]> {
    // Close the enumeration cursor before owner qualification opens its read transaction.
    const ids = getDb()
      .prepare('SELECT entry_id FROM closure_entry WHERE project_id = ? ORDER BY entry_id')
      .all(this.projectId) as Array<{ entry_id: string }>;
    const readEntry = getDb().prepare(
      'SELECT * FROM closure_entry WHERE project_id = ? AND entry_id = ?',
    );
    for (const { entry_id } of ids) {
      const row = readEntry.get(this.projectId, entry_id);
      if (!row) {
        this.exclude('index-entry-missing');
        continue;
      }
      this.host.abort.throwIfAborted();
      this.diagnostics.examined++;
      if (this.diagnostics.examined % 32 === 0)
        await yieldToCaller(undefined, { signal: this.host.abort });
      const candidate = row as Candidate;
      const qualified = await this.qualifyEntry(candidate);
      const proofs =
        qualified === undefined ? [] : Array.isArray(qualified) ? qualified : [qualified];
      if (proofs.length) {
        for (const proof of proofs) this.proofs.set(proof.entryId, proof);
        this.entrySnapshots.set(candidate.entry_id, JSON.stringify(row));
      }
    }
    this.diagnostics.eligible = this.proofs.size;
    await this.revalidate();
    return [...this.proofs.keys()];
  }

  private async qualifyEntry(
    row: Candidate,
  ): Promise<NarrativeEntryProof | NarrativeEntryProof[] | undefined> {
    if (!this.effectiveRatingTrack.allowAdult && row.rating_scope === 'adult_only') {
      this.exclude('entry-dual-track-isolated');
      return;
    }
    if (row.source_kind === 'chapter_summary') {
      const episodeId = this.context.presentationOrder.orderedEpisodeIds.find(
        (id) => chapterSummaryEntryId(this.projectId, id) === row.entry_id,
      );
      if (!episodeId) {
        this.exclude('summary-source-identity-unverified');
        return;
      }
      if (!this.effectiveRatingTrack.allowAdult) {
        const epMeta = this.chapterTrackMap.get(episodeId);
        const mappedChapterId = this.episodes.get(episodeId)?.chapterId;
        const chMeta = mappedChapterId ? this.chapterTrackMap.get(mappedChapterId) : undefined;
        if (
          shouldExcludeChapterFromTrack(epMeta, this.effectiveRatingTrack.track) ||
          shouldExcludeChapterFromTrack(chMeta, this.effectiveRatingTrack.track) ||
          (mappedChapterId !== undefined && this.excludedDualTrackChapterIds.has(mappedChapterId))
        ) {
          this.exclude('chapter-dual-track-isolated');
          return;
        }
      }
      const record = listChapterSummaries(this.projectId, { episodeIds: [episodeId] })[0];
      if (!record || !this.isSummaryTimeEligible(record.storyTimeEnd)) {
        this.exclude('summary-time-unverified-or-outside-t');
        return;
      }
      if (!(await this.qualifySummary(episodeId))) return;
      const parsed = chapterStateSummarySchema.safeParse(record.summary);
      if (
        !parsed.success ||
        parsed.data.episodeId !== episodeId ||
        parsed.data.storyTimeEnd !== record.storyTimeEnd ||
        JSON.stringify(listChapterSummaries(this.projectId, { episodeIds: [episodeId] })[0]) !==
          JSON.stringify(record) ||
        buildChapterSummaryBodyText(parsed.data) !== row.body_text
      ) {
        this.exclude('summary-anchor-mismatch');
        return;
      }
      if (record.truncated || parsed.data.truncated) {
        this.exclude('summary-producer-partial');
        return;
      }
      const sourceRef = [...this.products.values()].find(
        (ref) => ref.domain === 'chapter-summary' && ref.sourceId === episodeId,
      )!;
      return {
        entryId: row.entry_id,
        label: this.planning ? 'plan-mode' : 'eligible',
        sourceRef,
        indexHash: row.content_hash,
        byteStatus: 'verified-current',
        domain: 'derived-chapter-summary',
        charStart: 0,
        charEnd: row.body_text.length,
      };
    }
    if (row.source_kind !== 'chapter') {
      if (!this.authorReadable) {
        this.exclude('aggregate-disclosure-unverified');
        return;
      }
      if (row.source_kind === 'setting_card') return this.qualifyAssetCardReference(row);
      if (row.source_kind === 'setting_md') return this.qualifySettingReference(row);
      if (row.source_kind === 'material') return this.qualifyMaterialReference(row);
      if (!this.planning) {
        this.exclude('aggregate-disclosure-unverified');
        return;
      }
      // Explicit author navigation can expose unverified planning material, never canon.
      return {
        entryId: row.entry_id,
        label: 'plan-mode',
        indexHash: row.content_hash,
        byteStatus: 'unverified',
      };
    }
    const chapterId = row.chapter_id;
    if (chapterId && this.excludedDualTrackChapterIds.has(chapterId)) {
      this.exclude('chapter-dual-track-isolated');
      return;
    }
    const chapter = chapterId ? this.chapters.get(chapterId) : undefined;
    if (!chapterId || !chapter) {
      this.exclude('chapter-outside-h');
      return;
    }
    if (this.context.pov.kind === 'character')
      return this.qualifyCharacterExcerpts(row, chapterId, chapter.episodeId);
    let stage = this.chapterStages.get(chapterId);
    if (!stage) {
      stage = await qualifyChapterIndexStage(
        this.projectId,
        this.host.projectDir,
        chapterId,
        this.host.abort,
      );
      this.chapterStages.set(chapterId, stage);
    }
    if (stage.status !== 'current' && stage.status !== 'partial') {
      this.exclude(`index-${stage.status}`);
      return;
    }
    // Both FTS and vectors contain this synopsis. For non-author perspectives, never
    // leak a chapter chunk whose synopsis fails summary disclosure qualification;
    // for bounded author reads, keep legitimate prose chunks even if summary/project.yaml fails.
    const synopsis = readChapterSynopsis(this.projectId, chapter.episodeId);
    if (synopsis && !this.authorReadable && !(await this.qualifySummary(chapter.episodeId))) return;
    let text = this.currentText.get(chapterId);
    if (text === undefined) {
      const source = readChapterSourceChecked(
        this.host.projectDir,
        chapterId,
        (bytes) =>
          this.sourceHashes.set(chapterId, createHash('sha256').update(bytes).digest('hex')),
        this.host.abort,
      );
      if (source.kind !== 'text') {
        this.exclude(`chapter-${source.kind}`);
        return;
      }
      text = source.text;
      this.currentText.set(chapterId, text);
    }
    if (
      row.char_start === null ||
      row.char_end === null ||
      row.char_start < 0 ||
      row.char_end <= row.char_start ||
      text.slice(row.char_start, row.char_end) !== row.body_text
    ) {
      this.exclude('anchor-mismatch');
      return;
    }
    if (row.index_text !== buildChunkIndexText(row.body_text, synopsis)) {
      this.exclude('index-text-mismatch');
      return;
    }
    const observed = observeSourceLive(
      this.host.projectDir,
      {
        work: { namespace: 'project', registryId: this.projectId, workId: this.context.workId },
        domain: 'chapter-file',
        sourceId: chapterId,
      },
      this.host.abort,
    );
    if (
      !observed.ok ||
      observed.observation.ref.revision !== this.sourceHashes.get(chapterId) ||
      !(await this.current(observed.observation.ref))
    ) {
      this.exclude('chapter-source-unavailable');
      return;
    }
    return {
      entryId: row.entry_id,
      label: this.planning
        ? 'plan-mode'
        : chapter.targetPreEdit
          ? 'eligible-target-pre-edit'
          : 'eligible',
      sourceRef: observed.observation.ref,
      indexHash: row.content_hash,
      byteStatus: 'verified-current',
      charStart: row.char_start,
      charEnd: row.char_end,
    };
  }

  /** This path never qualifies the parent text, synopsis, title or stored vector.
   * The index row is only a bounded locator into an actual accepted disclosure. */
  private async qualifyCharacterExcerpts(
    row: Candidate,
    chapterId: string,
    episodeId: string,
  ): Promise<NarrativeEntryProof[]> {
    const pov = this.context.pov,
      t = this.context.t,
      native = this.host.nativeTurnReference;
    const toolOccurrence = native?.toolOccurrence;
    if (
      pov.kind !== 'character' ||
      !pov.cardId ||
      t.kind !== 'actual-ordinal-bound' ||
      !native ||
      !toolOccurrence
    ) {
      this.exclude('character-disclosure-span-unverified');
      return [];
    }
    const registrations = (this.ordinalRegistrations ??=
      readPackageBOrdinalDomainRegistrationsViaPort<
        ReturnType<typeof ReadPackageBOrdinalDomainRegistrations>
      >(this.host.projectDir, this.host.abort));
    if (
      !registrations.registrations.some(
        (ref) =>
          sameReadOrdinalDomain(ref, t.ordinalDomainRef) &&
          sameSourceIdentity(ref.registrationSource, t.ordinalDomainRef.registrationSource),
      )
    ) {
      this.exclude('character-time-registration-mismatch');
      return [];
    }
    registrations.assertSourcesCurrent();
    if (!(await this.current(registrations.source))) return [];
    let pending = this.acceptedCaptures.get(episodeId);
    if (!pending) {
      pending = import('../narrativeTime/packageBSourceCapture').then(
        ({ capturePackageBAcceptedFacts }) =>
          capturePackageBAcceptedFacts({
            projectPath: this.host.projectDir,
            sessionId: native.sessionId ?? this.host.sessionId,
            originalRequestId: native.originalRequestId,
            toolOccurrence,
            episodeId,
            signal: this.host.abort,
          }),
      );
      this.acceptedCaptures.set(episodeId, pending);
    }
    const capture = await pending;
    this.host.abort.throwIfAborted();
    this.captureAssertions.set(episodeId, capture);
    const bundle = capture.value;
    if (bundle.contextSha256 !== this.context.contextSha256)
      throw new Error('character-capture-context-mismatch');
    capture.assertFinalSourcesCurrent();
    let stage = this.chapterStages.get(chapterId);
    if (!stage) {
      stage = await qualifyChapterIndexStage(
        this.projectId,
        this.host.projectDir,
        chapterId,
        this.host.abort,
      );
      this.chapterStages.set(chapterId, stage);
    }
    if (stage.status !== 'current' && stage.status !== 'partial') {
      this.exclude(`index-${stage.status}`);
      return [];
    }
    const proofs: NarrativeEntryProof[] = [];
    for (const fact of bundle.cognition) {
      if (
        fact.captureId !== bundle.captureId ||
        fact.contextSha256 !== bundle.contextSha256 ||
        fact.characterCardId !== pov.cardId ||
        fact.characterSubjectId !== pov.subjectId ||
        fact.source.status !== 'current' ||
        fact.publication.status !== 'current' ||
        !fact.acquisition ||
        !fact.disclosure
      )
        continue;
      const timeFor = (kind: 'cognition-acquisition' | 'cognition-disclosure') => {
        const matches = bundle.actualTime.filter(
          (time) =>
            time.captureId === fact.captureId &&
            time.contextSha256 === fact.contextSha256 &&
            time.source.status === 'current' &&
            time.publication.status === 'current' &&
            JSON.stringify(time.acceptance) === JSON.stringify(fact.acceptance) &&
            sameSourceIdentity(time.publication.product, fact.publication.product) &&
            sameSourceRevision(time.publication.product, fact.publication.product) &&
            time.target.kind === kind &&
            time.target.cognitionFactId === fact.factId &&
            time.target.characterSubjectId === fact.characterSubjectId &&
            time.target.claimId === fact.claimId,
        );
        return matches.length === 1 && cognitionTimeWithinReadBound(t, matches[0].assertion)
          ? matches[0]
          : undefined;
      };
      const acquisitionTime = timeFor('cognition-acquisition'),
        disclosureTime = timeFor('cognition-disclosure');
      if (!acquisitionTime || !disclosureTime) {
        this.exclude('character-cognition-time-unverified-or-outside-t');
        continue;
      }
      if (
        !(await this.qualifyAcceptedSpan(fact.annotation.source, fact.source)) ||
        !(await this.qualifyAcceptedSpan(
          fact.acquisition.source,
          fact.acquisition.qualification,
        )) ||
        !(await this.qualifyAcceptedSpan(
          acquisitionTime.assertion.source,
          acquisitionTime.source,
        )) ||
        !(await this.qualifyAcceptedSpan(disclosureTime.assertion.source, disclosureTime.source))
      )
        continue;
      const disclosed = await this.qualifyAcceptedSpan(
        fact.disclosure.source,
        fact.disclosure.qualification,
      );
      const sourceRef = fact.disclosure.source.sourceRef;
      if (
        disclosed === undefined ||
        sourceRef.sourceId !== chapterId ||
        fact.disclosure.source.episodeId !== episodeId
      )
        continue;
      const text = this.currentText.get(chapterId)!;
      if (
        row.char_start === null ||
        row.char_end === null ||
        row.char_start < 0 ||
        row.char_end <= row.char_start ||
        row.char_end > text.length ||
        text.slice(row.char_start, row.char_end) !== row.body_text
      ) {
        this.exclude('anchor-mismatch');
        continue;
      }
      const start = Math.max(row.char_start, fact.disclosure.source.span.fullStart);
      const end = Math.min(row.char_end, fact.disclosure.source.span.fullEnd);
      if (end <= start) continue;
      // Stable read locator, not a native occurrence/receipt. A recapture for
      // expansion must reopen the same accepted publication and source span.
      const entryId = `disclosure:${createHash('sha256')
        .update(
          JSON.stringify([
            canonicalSourceRefJson({ ...sourceRef, locator: undefined }),
            start,
            end,
          ]),
        )
        .digest('hex')}`;
      const bodyText = text.slice(start, end);
      const assertCurrent = () => {
        this.host.abort.throwIfAborted();
        registrations.assertSourcesCurrent();
        capture.assertFinalSourcesCurrent();
      };
      const hit: EntryHit = {
        entryId,
        projectId: this.projectId,
        entryType: row.entry_type,
        sourceKind: 'chapter',
        name: chapterId,
        bodyText,
        visibility: row.visibility,
        score: 0,
        chapterId,
        charStart: start,
        charEnd: end,
      };
      const support = {
        factId: fact.factId,
        claimId: fact.claimId,
        characterCardId: fact.characterCardId,
        characterSubjectId: fact.characterSubjectId,
        acquisitionTimeId: acquisitionTime.factId,
        disclosureTimeId: disclosureTime.factId,
        publication: fact.publication.product,
      };
      const previous = this.coveredEntries.get(entryId);
      if (previous) {
        if (!previous.basis.supportingFacts.some((value) => value.factId === fact.factId))
          previous.basis.supportingFacts.push(support);
        const assertPrevious = previous.assertCurrent;
        previous.assertCurrent = () => {
          assertPrevious();
          assertCurrent();
        };
      } else
        this.coveredEntries.set(entryId, {
          hit,
          status: row.status,
          evidence: {
            candidateId: entryId,
            sourceRevision: sourceRef.revision!,
            textKind: 'text',
            body: bodyText,
            sourceStart: start,
          },
          basis: {
            kind: 'accepted-character-disclosure',
            sourceRef,
            start,
            end,
            supportingFacts: [support],
          },
          assertCurrent,
        });
      proofs.push({
        entryId,
        label: 'eligible',
        sourceRef,
        indexHash: row.content_hash,
        byteStatus: 'verified-current',
        domain: 'character-belief',
        charStart: start,
        charEnd: end,
        acceptedDisclosure: {
          factId: fact.factId,
          claimId: fact.claimId,
          acquisitionTimeId: acquisitionTime.factId,
          disclosureTimeId: disclosureTime.factId,
        },
      });
    }
    if (!proofs.length) this.exclude('character-disclosure-span-unverified');
    capture.assertFinalSourcesCurrent();
    return proofs;
  }

  async qualifyAcceptedSpan(
    source: PublishedSourceSpan,
    qualification: SourceQualification,
  ): Promise<string | undefined> {
    const ref = source.sourceRef,
      chapter = this.chapters.get(ref.sourceId);
    if (
      ref.domain !== 'chapter-file' ||
      ref.work.namespace !== 'project' ||
      ref.work.registryId !== this.projectId ||
      ref.work.workId !== this.context.workId ||
      !chapter ||
      chapter.targetPreEdit ||
      chapter.episodeId !== source.episodeId ||
      qualification.status !== 'current' ||
      !qualification.expected ||
      !sameSourceIdentity(ref, qualification.expected) ||
      !sameSourceRevision(ref, qualification.expected)
    ) {
      this.exclude('character-disclosure-source-unqualified');
      return;
    }
    let text = this.currentText.get(ref.sourceId);
    if (text === undefined) {
      const read = readChapterSourceChecked(
        this.host.projectDir,
        ref.sourceId,
        (bytes) =>
          this.sourceHashes.set(ref.sourceId, createHash('sha256').update(bytes).digest('hex')),
        this.host.abort,
      );
      if (read.kind !== 'text') {
        this.exclude(`chapter-${read.kind}`);
        return;
      }
      text = read.text;
      this.currentText.set(ref.sourceId, text);
    }
    const body = stripChapterFrontmatter(text),
      offset = text.length - body.length,
      span = source.span;
    if (
      ref.revision !== this.sourceHashes.get(ref.sourceId) ||
      span.fullStart !== offset + span.bodyStart ||
      span.fullEnd !== offset + span.bodyEnd ||
      span.bodyEnd > body.length ||
      createHash('sha256').update(text.slice(span.fullStart, span.fullEnd)).digest('hex') !==
        span.spanSha256
    ) {
      this.exclude('character-disclosure-anchor-mismatch');
      return;
    }
    if (!(await this.current(ref))) return;
    return text.slice(span.fullStart, span.fullEnd);
  }

  private async qualifyAssetCardReference(
    row: Candidate,
  ): Promise<NarrativeEntryProof | undefined> {
    this.host.abort.throwIfAborted();
    const source = (this.assetCardSource ??= readAssetCardSource(
      this.host.projectDir,
      this.projectId,
    ));
    if (source.workId !== this.context.workId) throw new Error('asset-card-source/work-mismatch');
    source.assertCurrent();
    const card = source.byId.get(row.entry_id);
    if (!card || !assetCardIndexMatches(row, card)) {
      this.exclude('asset-card-index-rebuild-required');
      return;
    }
    if (
      !this.planning &&
      isFutureExclusiveAssetCard(card.original, this.context, this.chapterOrdinalById)
    ) {
      this.exclude('aggregate-disclosure-unverified');
      return;
    }
    if (!(await this.current(source.ref))) return;
    source.assertCurrent();
    this.referenceAssertions.set(row.entry_id, () => {
      this.host.abort.throwIfAborted();
      source.assertCurrent();
    });
    this.referenceBodies.set(row.entry_id, source.text);
    const gateSnaps = this.getCustomTableSnapshots(
      Array.from(source.byId.values(), (c) => c.original),
    );
    if (
      !this.effectiveRatingTrack.allowAdult ||
      this.boundedAuthor ||
      this.context.h.kind === 'chapter-bounded' ||
      this.context.pov.kind !== 'author' ||
      Boolean(gateSnaps)
    ) {
      const resolvedCard = resolveAssetCardForReadContext(
        card.original,
        this.context,
        this.chapterOrdinalById,
        this.loadCardSchemaOnce(),
        { effectiveRatingTrack: this.effectiveRatingTrack.track, customTableSnapshots: gateSnaps },
      );
      if (!resolvedCard) {
        this.exclude(
          !this.effectiveRatingTrack.allowAdult
            ? 'asset-card-dual-track-isolated'
            : 'aggregate-disclosure-unverified',
        );
        return;
      }
      try {
        const sanitizedBody = canonicalAssetCardBody(resolvedCard);
        if (sanitizedBody !== row.body_text) {
          this.redactedEntryBodies.set(row.entry_id, sanitizedBody);
        }
      } catch {
        // Keep original qualified body if canonical serialization fails unexpectedly.
      }
    }
    return {
      entryId: row.entry_id,
      label: this.planning ? 'plan-mode' : 'eligible',
      indexHash: row.content_hash,
      byteStatus: 'verified-current',
      domain: 'author-plan-reference',
      sourceRef: source.ref,
      sourceRepresentation: {
        kind: ASSET_CARD_REPRESENTATION_KIND,
        recipe: ASSET_CARD_TEXT_RECIPE,
        coordinateSpace: ASSET_CARD_COORDINATES,
        cardId: card.id,
      },
      charStart: card.start,
      charEnd: card.end,
    };
  }

  private async qualifySettingReference(row: Candidate): Promise<NarrativeEntryProof | undefined> {
    const [
      { qualifySettingLinkIndex },
      { readSettingLinkSource, assertSettingLinkSourceCurrent },
      { resolveSettingMdRatingScope },
    ] = await Promise.all([
      import('./settingLinkQualification'),
      import('@closure/storage-engine/db/settingLinkSource'),
      import('@closure/storage-engine/db/settingMd'),
    ]);
    this.host.abort.throwIfAborted();
    const links = (this.settingQualification ??= qualifySettingLinkIndex(
      getDb(),
      this.host.projectDir,
      this.projectId,
      this.host.abort,
    ));
    const qualification = links.documentQualifications.get(row.entry_id) ?? links.empty;
    const basis = links.bases.find((item) => item.input.entryId === row.entry_id);
    const label = this.planning ? ('plan-mode' as const) : ('eligible' as const);
    if (!basis || qualification.status !== 'current') {
      this.exclude(qualification.reason);
      return {
        entryId: row.entry_id,
        label,
        indexHash: row.content_hash,
        byteStatus: 'unverified',
        sourceReason: qualification.reason,
        domain: 'author-plan-reference',
        settingLinks: qualification,
      };
    }
    if (basis.input.workId !== this.context.workId) {
      this.exclude('setting-work-mismatch');
      return;
    }
    const source = readSettingLinkSource(
      getDb(),
      this.host.projectDir,
      path.join(this.host.projectDir, basis.input.relativePath),
      this.projectId,
    );
    this.host.abort.throwIfAborted();
    if (
      !this.effectiveRatingTrack.allowAdult &&
      (row.rating_scope === 'adult_only' ||
        resolveSettingMdRatingScope(
          source.parsed.frontmatter,
          source.parsed.body,
          basis.input.relativePath,
        ) === 'adult_only')
    ) {
      this.exclude('setting-dual-track-isolated');
      return;
    }
    if (
      JSON.stringify(source.input) !== JSON.stringify(basis.input) ||
      source.parsed.body !== row.body_text
    ) {
      this.exclude('setting-source-or-body-anchor-mismatch');
      return;
    }
    const assertCurrent = () => {
      this.host.abort.throwIfAborted();
      assertSettingLinkSourceCurrent(getDb(), this.host.projectDir, basis);
      links.assertCurrent();
      this.host.abort.throwIfAborted();
    };
    assertCurrent();
    this.referenceAssertions.set(row.entry_id, assertCurrent);
    this.referenceBodies.set(row.entry_id, source.parsed.body);
    return {
      entryId: row.entry_id,
      label,
      indexHash: row.content_hash,
      byteStatus: 'verified-current',
      domain: 'author-plan-reference',
      sourceInput: source.input,
      settingLinks: qualification,
      charStart: 0,
      charEnd: source.parsed.body.length,
    };
  }

  private async qualifyMaterialReference(row: Candidate): Promise<NarrativeEntryProof | undefined> {
    const { decodeMaterialChunkCraftId, getMaterialRow, lookupMaterialChunkSpans } = await import(
      './materialIndexer'
    );
    const { readMaterialEvidence } = await import('./retrievalMaterialEvidence');
    this.host.abort.throwIfAborted();
    // The existing craft decoder owns the shared material chunk identity syntax.
    const craftId = `mat:${row.entry_id.slice(this.projectId.length + 1)}`;
    const decoded = row.entry_id.startsWith(`${this.projectId}:`)
      ? decodeMaterialChunkCraftId(craftId)
      : null;
    if (!decoded) {
      this.exclude('material-chunk-identity-invalid');
      return;
    }
    if (
      !this.effectiveRatingTrack.allowAdult &&
      getMaterialRow(decoded.materialId)?.ratingScope === 'adult_only'
    ) {
      this.exclude('material-dual-track-isolated');
      return;
    }
    let pending = this.materialQualifications.get(decoded.materialId);
    if (!pending) {
      pending = readMaterialEvidence(
        decoded.materialId,
        this.host.projectDir,
        this.projectId,
        this.host.abort,
      );
      this.materialQualifications.set(decoded.materialId, pending);
    }
    const read = await pending;
    this.host.abort.throwIfAborted();
    if (read.status !== 'current' || read.body === undefined || !read.assertCurrent) {
      this.exclude(`material-${read.status}:${read.reason}`);
      return;
    }
    const span = lookupMaterialChunkSpans([craftId]).get(craftId);
    if (
      !span ||
      row.char_start !== span.charStart ||
      row.char_end !== span.charEnd ||
      span.charStart < 0 ||
      span.charEnd <= span.charStart ||
      span.charEnd > read.body.length ||
      read.body.slice(span.charStart, span.charEnd) !== row.body_text
    ) {
      this.exclude('material-current-body-anchor-mismatch');
      return;
    }
    const spanSnapshot = JSON.stringify(span),
      assertBodyCurrent = read.assertCurrent;
    this.referenceAssertions.set(row.entry_id, () => {
      assertBodyCurrent();
      if (JSON.stringify(lookupMaterialChunkSpans([craftId]).get(craftId)) !== spanSnapshot)
        throw new Error('material-span-changed-during-read');
    });
    this.referenceBodies.set(row.entry_id, read.body);
    return {
      entryId: row.entry_id,
      label: this.planning ? 'plan-mode' : 'eligible',
      indexHash: row.content_hash,
      byteStatus: 'verified-current',
      sourceRef: read.sourceRef,
      domain: 'author-plan-reference',
      materialExtraction: read.extraction,
      charStart: span.charStart,
      charEnd: span.charEnd,
    };
  }

  /** The exact body used to qualify a non-chapter anchor; never parser Markdown. */
  referenceBody(entryId: string): string | undefined {
    this.referenceAssertions.get(entryId)?.();
    return this.referenceBodies.get(entryId);
  }

  /** Bounded-author redacted canonical card JSON when future reveal fields were stripped. */
  redactedEntryBody(entryId: string): string | undefined {
    this.referenceAssertions.get(entryId)?.();
    return this.redactedEntryBodies.get(entryId);
  }

  /** Synchronous final check over the actual recursively qualified witnesses. */
  assertSourcesCurrent(): void {
    this.host.abort.throwIfAborted();
    if (this.originalBookend) this.work?.charge('sourceReads');
    this.originalBookend?.assertCurrent();
    this.assertArchiveSourcesCurrent();
  }

  /** Retained source witnesses only. Native archive qualification separately
   * proves the completed child and its exact delivered query/result set. */
  assertArchiveSourcesCurrent(): void {
    this.host.abort.throwIfAborted();
    for (const ref of [...this.dependencies.values(), ...this.products.values()]) {
      this.work?.charge('sourceReads');
      const observed = observeSourceLive(this.host.projectDir, ref, this.host.abort);
      if (!observed.ok || !sameSourceRevision(ref, observed.observation.ref))
        throw new Error(`read-source-changed:${ref.domain}:${ref.sourceId}`);
    }
    for (const source of this.sourceQualifications.values()) {
      this.work?.charge('sourceReads');
      assertQualifiedSourceReadsCurrent([source]);
    }
    this.ordinalRegistrations?.assertSourcesCurrent();
    for (const capture of this.captureAssertions.values()) capture.assertFinalSourcesCurrent();
    for (const assertCurrent of this.referenceAssertions.values()) assertCurrent();
    for (const assertCurrent of this.worldSelections.values()) assertCurrent();
    for (const [episodeId, snapshot] of this.worldGenerationSnapshots) {
      this.work?.charge('sourceReads');
      if (JSON.stringify(latestPublishedWorldGeneration(this.projectId, episodeId)) !== snapshot)
        throw new Error(`read-dependency-changed:${episodeId}`);
    }
    const entry = getDb().prepare(
      'SELECT * FROM closure_entry WHERE project_id = ? AND entry_id = ?',
    );
    for (const [id, snapshot] of this.entrySnapshots) {
      this.work?.charge('sourceReads');
      if (JSON.stringify(entry.get(this.projectId, id)) !== snapshot)
        throw new Error(`read-index-changed:${id}`);
    }
    this.host.abort.throwIfAborted();
  }

  async revalidate(): Promise<void> {
    this.host.abort.throwIfAborted();
    this.work?.charge('sourceReads');
    await this.host.validateReadContext!();
    for (const ref of this.dependencies.values()) {
      this.host.abort.throwIfAborted();
      this.work?.charge('sourceReads');
      const result = await qualifySource({
        projectPath: this.host.projectDir,
        ref,
        signal: this.host.abort,
      });
      if (result.status !== 'current')
        throw new Error(`read-source-changed:${ref.domain}:${ref.sourceId}`);
    }
    for (const ref of this.products.values()) {
      this.work?.charge('sourceReads');
      const result = await qualifyDerived({
        projectPath: this.host.projectDir,
        product: ref,
        signal: this.host.abort,
      });
      if (result.status !== 'current' || !sameSourceRevision(ref, result.product))
        throw new Error(`read-dependency-changed:${ref.sourceId}`);
    }
    for (const capture of this.captureAssertions.values()) await capture.assertCurrent();
    const entry = getDb().prepare(
      'SELECT * FROM closure_entry WHERE project_id = ? AND entry_id = ?',
    );
    for (const [id, snapshot] of this.entrySnapshots) {
      this.host.abort.throwIfAborted();
      this.work?.charge('sourceReads');
      if (JSON.stringify(entry.get(this.projectId, id)) !== snapshot)
        throw new Error(`read-index-changed:${id}`);
    }
    this.work?.charge('sourceReads');
    await this.host.validateReadContext!();
    this.host.abort.throwIfAborted();
    for (const source of this.sourceQualifications.values()) {
      this.work?.charge('sourceReads');
      assertQualifiedSourceReadsCurrent([source]);
    }
    for (const assertCurrent of this.referenceAssertions.values()) assertCurrent();
    for (const assertCurrent of this.worldSelections.values()) assertCurrent();
    this.ordinalRegistrations?.assertSourcesCurrent();
    for (const capture of this.captureAssertions.values()) capture.assertFinalSourcesCurrent();
    if (this.originalBookend) this.work?.charge('sourceReads');
    this.originalBookend?.assertCurrent();
  }
}
