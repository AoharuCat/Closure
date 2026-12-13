import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import * as yaml from 'yaml';
import {
  compileDialogueAndInquiryRulesSummary,
  loadChapterRuleOverridesMapSync,
  loadDualTrackChapterRecordsSync,
  loadProjectWritingRulesSync,
  readProjectStyleMarkdownSync,
  resolveCrossChapterCanonContext,
  type DualTrackChapterRecord,
} from '@closure/desktop-agent';
import {
  PI_NATIVE_CHAPTER_SOURCE_WRITE_TOOL_IDS,
  UNIFIED_RETRIEVAL_TOOL_IDS,
  readGrowthCurves,
  resolveEffectiveRatingTrack,
  type CanonMemoryPolicy,
  type ChapterKind,
  type DistributionMode,
  type EffectiveRatingTrack,
  type NativeReadContext,
  type UnifiedRetrievalToolId,
} from '@closure/shared-contracts';
import {
  analyzeAtlasTopologyChokepoints,
  computeCalibratedTravelRoute,
  computeEnvelopmentTimeDeltas,
  filterAtlasWorkspaceForTopology,
  formatTravelDurationHours,
  readAtlasDocument,
  readSpatialFogExtension,
  type AtlasWorkspace,
  type EnvelopmentActorInput,
  type JsonValue,
  type SpatialObject,
  type TopologyVisibilityScope,
  type TravelSpeedProfile,
} from '@closure/shared-contracts/atlas';
import {
  searchClosure,
  ALLOWED_CHAPTER_IDS_MAX as CLOSURE_CHAPTER_IDS_MAX,
  type RetrievalDeps,
} from '../../db/closureRetrieval';
import { searchCraft } from '../../db/closureCraftRetrieval';
import { queryApprovedCraftTerms } from '../../db/closureCraftTermRepository';
import { queryDeconReportSummaries } from '../../db/closure-decon';
import { getProject } from '../../db/projectRepository';
import { getDb, isDbOpen } from '../../db';
import { listLatestArcSummaries } from '../../db/arcSummaryRepository';
import { readFeedbackLedger } from '../../db/feedbackLedgerRepository';
import { listChapterArchives } from '../../db/projectLedgerEvents';
import { searchRelations } from '../../db/relationRetrieval';
import { getCustomWorldTable, listCustomWorldTables } from '../../db/worldCustomTablesRepository';
import {
  listActorAgendaClocks,
  listCausalRipples,
  listFactionWorldClocks,
  listWorldSimPatches,
} from '../../db/worldSimV2Repository';
import { resolveRetrievalNames } from '../../db/retrievalIdentity';
import { RetrievalQuerySession } from '../../db/retrievalQuerySession';
import { findEvidenceMatch } from '../../db/retrievalEvidenceAssembly';
import {
  NarrativeReadScope,
  stripAdultFieldsFromAssetCard,
  type CoveredNarrativeEntry,
} from '../../db/narrativeReadQualification';
import { readCardSchemaOptionalSync } from '../../ipc/toolHandlers/cardSchemaAndGraphHandlers';
import {
  craftCatalogReadHandler,
  craftDocReadHandler,
} from '../../ipc/toolHandlers/closureCraftHandlers';
import {
  listResearchCacheEntries,
  searchResearchCachePool,
} from '../../research/researchCachePool';
import { docPageImage, docRead, loadProjectDocuments } from './pageIndexTools';
import { webFetchCleanForInquiry, webSearchForInquiry } from './searchAcquireTools';
import { withSdkNwmStoryChannel } from '../../graphRag/query';
import type { SdkNwmRetrievalSelection } from '../../graphRag/retrieval';
import type { RerankEvidence, RerankRequestIdentity } from '../../model/localReranker/types';
import type { ToolHandlerContext } from '../../ipc/toolHandlers/types';
import {
  buildWorldSnapshotCheckpointed,
  collectAdultProjectEpisodeIds,
  listChapterSummaries,
  listWorldSlices,
  listWorldSubjects,
} from '../../db/worldStateRepository';
import { decodeFileToUtf8 } from '../../fs/decodeText';
import { assertWithinProject } from '../../ipc/pathGuard';
import {
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '../../ipc/showcaseExecutionPolicy';
import {
  isRestrictedJsonRecord,
  stripRestrictedTextBlocks,
} from '../../ipc/toolHandlers/restrictedBlockSanitizer';
import {
  DeepInquirySqliteStore,
  getDeepInquiryStore,
  hasInquiryDbOnDisk,
  isDeepInquiryStoreOpen,
} from './sqliteStore';

const ALLOWED_CHAPTER_IDS_MAX = CLOSURE_CHAPTER_IDS_MAX;

export type NwmCognitiveDomain =
  | 'public_canon'
  | 'character_belief'
  | 'unspoken_subtext'
  | 'author_hidden_truth';

export interface NovelTemporalContextInput {
  readonly projectPath: string;
  readonly query: string;
  readonly asOfEpisodeId?: string;
  readonly povCharacterId?: string;
  readonly limit?: number;
  readonly retrievalDeps?: RetrievalDeps;
  readonly signal?: AbortSignal;
  readonly readContext?: NativeReadContext;
  readonly validateReadContext?: () => Promise<void>;
  readonly nativeTurnReference?: ToolHandlerContext['nativeTurnReference'];
  readonly sdkNwm?: SdkNwmRetrievalSelection;
  readonly allowAdult?: boolean;
}

export interface NovelEvidenceItem {
  readonly entryId: string;
  readonly title: string;
  readonly sourceKind: string;
  readonly chapterId?: string;
  readonly domain: NwmCognitiveDomain;
  readonly visibleToPov: boolean;
  readonly excerpt: string;
}

export interface NovelTemporalContextResult {
  readonly asOfEpisodeId?: string;
  readonly povCharacterId?: string;
  readonly allowedChapterIds?: readonly string[];
  readonly filteredFutureSpoilerCount: number;
  readonly isolatedAuthorSecretCount: number;
  readonly isolatedDualTrackCount?: number;
  readonly filteredAdultCount?: number;
  readonly items: readonly NovelEvidenceItem[];
  readonly formattedContextMarkdown: string;
}

interface DiscoveredEpisodeFile {
  readonly episodeId: string;
  readonly orderNum: number;
  readonly relPath: string;
  readonly fullPath: string;
}

function parseExplicitEpisodeOrderNumber(nameOrId: string): number | undefined {
  const epMatch = /(?:ep|ch|chapter|episode)[-_]?0*(\d+)/i.exec(nameOrId);
  if (epMatch?.[1]) return Number(epMatch[1]);
  const leadingDigits = /^0*(\d+)/.exec(nameOrId);
  if (leadingDigits?.[1]) return Number(leadingDigits[1]);
  const cnMatch = /第\s*(\d+)\s*[章节回话]/.exec(nameOrId);
  if (cnMatch?.[1]) return Number(cnMatch[1]);
  return undefined;
}

function parseEpisodeOrderNumber(nameOrId: string, fallbackIndex: number): number {
  return parseExplicitEpisodeOrderNumber(nameOrId) ?? fallbackIndex + 1;
}

interface TemporalGateOptions {
  allowedChapterIds?: readonly string[];
  cutoffOrder?: number;
  isolatedChapterIds?: ReadonlySet<string>;
}

function createTemporalGate(options?: TemporalGateOptions): {
  hasGate: boolean;
  allowedSet: Set<string> | undefined;
  cutoffOrder: number | undefined;
  isAllowedEpisode: (episodeId: string | undefined) => boolean;
} {
  const allowedSet =
    options?.allowedChapterIds !== undefined ? new Set(options.allowedChapterIds) : undefined;
  const cutoffOrder = options?.cutoffOrder;
  const isolatedSet = options?.isolatedChapterIds;
  const hasGate = allowedSet !== undefined || cutoffOrder !== undefined;

  const isAllowedEpisode = (episodeId: string | undefined): boolean => {
    const cleanEp = typeof episodeId === 'string' ? episodeId.trim() : '';
    if (isolatedSet && cleanEp && isolatedSet.has(cleanEp)) return false;
    if (!hasGate) return true;
    if (!cleanEp) return false;
    if (allowedSet !== undefined) {
      if (allowedSet.size === 0 && cutoffOrder === undefined) return false;
      if (allowedSet.has(cleanEp)) {
        if (cutoffOrder !== undefined) {
          const parsedOrder = parseExplicitEpisodeOrderNumber(cleanEp);
          if (parsedOrder !== undefined && parsedOrder > cutoffOrder) return false;
        }
        return true;
      }
      if (cutoffOrder === undefined) return false;
    }
    if (cutoffOrder !== undefined) {
      const parsedOrder = parseExplicitEpisodeOrderNumber(cleanEp);
      return parsedOrder !== undefined && parsedOrder <= cutoffOrder;
    }
    return false;
  };

  return { hasGate, allowedSet, cutoffOrder, isAllowedEpisode };
}

function discoverProjectEpisodes(projectRoot: string): DiscoveredEpisodeFile[] {
  const candidates: DiscoveredEpisodeFile[] = [];
  for (const dirName of ['chapters', 'episodes', 'manuscript']) {
    const dir = path.join(projectRoot, dirName);
    if (!existsSync(dir)) continue;
    let files: string[] = [];
    try {
      files = readdirSync(dir).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    } catch {
      continue;
    }
    files.forEach((file, idx) => {
      if (!/\.(md|txt|markdown)$/i.test(file)) return;
      const fullPath = path.join(dir, file);
      try {
        if (!statSync(fullPath).isFile()) return;
        const base = file.replace(/\.[^.]+$/, '');
        candidates.push({
          episodeId: base,
          orderNum: parseEpisodeOrderNumber(base, idx),
          relPath: `${dirName}/${file}`,
          fullPath,
        });
      } catch {
        // Ignore transient fs error.
      }
    });
  }
  return candidates.sort(
    (a, b) => a.orderNum - b.orderNum || a.episodeId.localeCompare(b.episodeId),
  );
}

function resolveAllowedChapterGate(
  episodes: readonly DiscoveredEpisodeFile[],
  asOfEpisodeId: string | undefined,
): {
  allowedIds?: string[];
  cutoffOrder?: number;
} {
  if (!asOfEpisodeId || !asOfEpisodeId.trim()) return {};
  const target = asOfEpisodeId.trim();
  const targetLower = target.toLowerCase();
  const targetStem = targetLower.replace(/\.[^.]+$/, '');
  const exact = episodes.find((e) => {
    const epLower = e.episodeId.toLowerCase();
    const relLower = e.relPath.toLowerCase();
    const relStem = relLower.replace(/\.[^.]+$/, '');
    return epLower === targetLower || relLower === targetLower || relStem === targetStem;
  });
  const cutoffOrder = exact ? exact.orderNum : parseExplicitEpisodeOrderNumber(target);
  if (cutoffOrder === undefined) {
    return { allowedIds: [], cutoffOrder: -1 };
  }
  const allowed = episodes.filter((e) => e.orderNum <= cutoffOrder).map((e) => e.episodeId);
  return { allowedIds: allowed, cutoffOrder };
}

function classifyCognitiveDomain(input: {
  title: string;
  bodyText: string;
  visibility?: string;
  povCharacterId?: string;
  povAliases?: readonly string[];
  restrictToPublicCanonOnly?: boolean;
}): { domain: NwmCognitiveDomain; visibleToPov: boolean } {
  const combined = `${input.title}\n${input.bodyText}`;
  const povTokens = [
    ...(input.povCharacterId ? [input.povCharacterId.trim()] : []),
    ...(input.povAliases ?? []).map((a) => a.trim()),
  ].filter((t, idx, arr) => t.length > 0 && arr.indexOf(t) === idx);
  const matchesAnyPovToken = (haystack: string): boolean =>
    povTokens.some((tok) => haystack.toLowerCase().includes(tok.toLowerCase()));

  if (
    input.visibility === 'author_only' ||
    input.visibility === 'hidden' ||
    /\[作者底牌\]|\[隐藏真相\]|\[全局黑幕\]|author_hidden_truth|visibility:\s*author/i.test(
      combined,
    )
  ) {
    return { domain: 'author_hidden_truth', visibleToPov: false };
  }
  if (/\[潜台词\]|\[言不由衷\]|\[心理防御\]|unspoken_subtext/i.test(combined)) {
    if (input.restrictToPublicCanonOnly) {
      return { domain: 'unspoken_subtext', visibleToPov: false };
    }
    const restrictedOwner = /\[仅限角色[:：]\s*([^\]]+)\]/.exec(combined)?.[1];
    const otherSecret = Boolean(
      restrictedOwner && povTokens.length > 0 && !matchesAnyPovToken(restrictedOwner),
    );
    return {
      domain: 'unspoken_subtext',
      visibleToPov: !otherSecret,
    };
  }
  const povTagMatch = /\[(?:主观认知|角色信念|仅限视角)[:：]\s*([^\]]+)\]/.exec(combined);
  if (povTagMatch?.[1]) {
    if (input.restrictToPublicCanonOnly) {
      return { domain: 'character_belief', visibleToPov: false };
    }
    const owner = povTagMatch[1].trim();
    const visible = povTokens.length === 0 || matchesAnyPovToken(owner);
    return {
      domain: 'character_belief',
      visibleToPov: visible,
    };
  }
  if (
    (povTokens.length > 0 || input.restrictToPublicCanonOnly) &&
    /\[秘密[:：]|\[内心独白[:：]/.test(combined)
  ) {
    if (input.restrictToPublicCanonOnly) {
      return { domain: 'character_belief', visibleToPov: false };
    }
    return {
      domain: 'character_belief',
      visibleToPov: matchesAnyPovToken(combined),
    };
  }
  return { domain: 'public_canon', visibleToPov: true };
}

function hasAdultRatingTag(value: unknown): boolean {
  if (typeof value === 'string') {
    const norm = value.trim().toLowerCase();
    return (
      norm === 'r18' ||
      norm === 'adult' ||
      norm === 'adult_only' ||
      norm === 'restricted_adult' ||
      norm === 's4'
    );
  }
  if (Array.isArray(value)) {
    return value.some((item) => hasAdultRatingTag(item));
  }
  if (value && typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    return (
      rec.r18 === true ||
      rec.adult_only === true ||
      rec.adultOnly === true ||
      hasAdultRatingTag(rec.rating) ||
      hasAdultRatingTag(rec.sex) ||
      hasAdultRatingTag(rec.rating_scope)
    );
  }
  return false;
}

function parseChapterFrontmatterMeta(rawMarkdown: string): {
  chapterKind?: ChapterKind;
  distributionMode?: DistributionMode;
  canonMemoryPolicy?: CanonMemoryPolicy;
  sanitizedFactSummary?: string;
  sourceMainlineChapterId?: string;
  isAdultOnly?: boolean;
  body: string;
} {
  const match = rawMarkdown.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) {
    return { body: rawMarkdown };
  }
  try {
    const parsed = yaml.parse(match[1] ?? '');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { body: match[2] ?? '' };
    }
    const fm = parsed as Record<string, unknown>;
    const kindRaw = fm.chapter_kind ?? fm.chapterKind;
    const chapterKind: ChapterKind | undefined =
      kindRaw === 'mainline' || kindRaw === 'interlude_bonus' || kindRaw === 'side_story'
        ? kindRaw
        : undefined;
    const modeRaw = fm.distribution_mode ?? fm.distributionMode;
    const distributionMode: DistributionMode | undefined =
      modeRaw === 'public_platform' || modeRaw === 'internal_unlocked' ? modeRaw : undefined;
    const canonRaw = fm.canon_memory_policy ?? fm.canonMemoryPolicy;
    const canonMemoryPolicy: CanonMemoryPolicy | undefined =
      canonRaw === 'full_canon_merge' ||
      canonRaw === 'facts_only_sanitized' ||
      canonRaw === 'isolated_if_branch'
        ? canonRaw
        : undefined;
    const sanitizedRaw = fm.sanitized_fact_summary ?? fm.sanitizedFactSummary;
    const sanitizedFactSummary =
      typeof sanitizedRaw === 'string' && sanitizedRaw.trim() ? sanitizedRaw.trim() : undefined;
    const srcMainRaw = fm.source_mainline_chapter_id ?? fm.sourceMainlineChapterId;
    const sourceMainlineChapterId =
      typeof srcMainRaw === 'string' && srcMainRaw.trim() ? srcMainRaw.trim() : undefined;
    const isAdultOnly =
      modeRaw === 'restricted_adult' ||
      hasAdultRatingTag(fm.content_rating) ||
      hasAdultRatingTag(fm.rating_scope) ||
      hasAdultRatingTag(fm.rating) ||
      hasAdultRatingTag(fm.adult_only) ||
      hasAdultRatingTag(fm.adultOnly) ||
      hasAdultRatingTag(fm.tags) ||
      hasAdultRatingTag(fm.sex);
    return {
      ...(chapterKind ? { chapterKind } : {}),
      ...(distributionMode ? { distributionMode } : {}),
      ...(canonMemoryPolicy ? { canonMemoryPolicy } : {}),
      ...(sanitizedFactSummary ? { sanitizedFactSummary } : {}),
      ...(sourceMainlineChapterId ? { sourceMainlineChapterId } : {}),
      ...(isAdultOnly ? { isAdultOnly: true } : {}),
      body: match[2] ?? '',
    };
  } catch {
    return { body: match[2] ?? rawMarkdown };
  }
}

function readProjectYamlSafe(root: string): Record<string, unknown> | undefined {
  const yamlPath = path.join(root, 'project.yaml');
  if (!existsSync(yamlPath)) return undefined;
  try {
    assertWithinProject(root, yamlPath);
    const parsed = yaml.parse(decodeFileToUtf8(readFileSync(yamlPath)));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export function resolveDeepInquiryAllowAdult(
  root: string,
  readContext?: NativeReadContext,
  allowAdultOverride?: boolean,
): boolean {
  if (allowAdultOverride === false) return false;
  if (allowAdultOverride === true) return true;
  const writingRules = loadProjectWritingRulesSync(root);
  const overridesMap = loadChapterRuleOverridesMapSync(root);
  const targetChapterId =
    readContext?.target.chapterId?.trim() || readContext?.target.episodeId?.trim();
  const distPolicy = targetChapterId
    ? overridesMap[targetChapterId]?.distributionPolicy
    : undefined;
  let legacyBookAllowAdult = false;
  if (!writingRules?.bookDistributionProfile) {
    const meta = readProjectYamlSafe(root)?.meta;
    if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
      const metaRec = meta as Record<string, unknown>;
      legacyBookAllowAdult =
        hasAdultRatingTag(metaRec.content_rating) || hasAdultRatingTag(metaRec.tags);
    }
  }
  return resolveEffectiveRatingTrack({
    bookDistributionProfile: writingRules?.bookDistributionProfile,
    chapterDistributionMode: distPolicy?.distributionMode,
    chapterCanonMemoryPolicy: distPolicy?.canonMemoryPolicy,
    legacyBookAllowAdult,
    inProjectContext: true,
  }).allowAdult;
}

interface ResolvedDeepInquiryScope {
  readonly episodes: DiscoveredEpisodeFile[];
  readonly allowedIds?: string[];
  readonly cutoffOrder?: number;
  readonly effectiveAsOfEpisodeId?: string;
  readonly effectivePovCharacterId?: string;
  readonly povAliases: readonly string[];
  readonly restrictToPublicCanonOnly: boolean;
  readonly storyTimeCeiling?: number;
  readonly skipUnboundedWorldSnapshot: boolean;
  readonly allowAdult: boolean;
  readonly effectiveRatingTrack: EffectiveRatingTrack;
  readonly hUnavailable: boolean;
  readonly dualTrackResolution: ReturnType<typeof resolveCrossChapterCanonContext>;
  readonly isolatedChapterIdSet: ReadonlySet<string>;
  readonly restrictedAdultChapterIds: ReadonlySet<string>;
  readonly chapterMetaById: ReadonlyMap<string, DualTrackChapterRecord & { isAdultOnly?: boolean }>;
}

async function resolveDeepInquiryScope(input: {
  root: string;
  asOfEpisodeId?: string;
  povCharacterId?: string;
  readContext?: NativeReadContext;
  validateReadContext?: () => Promise<void>;
  allowAdult?: boolean;
}): Promise<ResolvedDeepInquiryScope> {
  if (input.validateReadContext) {
    await input.validateReadContext();
  }
  const { root } = input;
  const episodes = discoverProjectEpisodes(root);
  const writingRules = loadProjectWritingRulesSync(root);
  const overridesMap = loadChapterRuleOverridesMapSync(root);
  const yamlDualTrackRecords = loadDualTrackChapterRecordsSync(root, undefined, {
    includeBodies: true,
  });
  const recordById = new Map<string, DualTrackChapterRecord & { isAdultOnly?: boolean }>();
  const restrictedAdultChapterIds = new Set<string>();
  for (const rec of yamlDualTrackRecords) {
    recordById.set(rec.id, rec);
  }
  for (const ep of episodes) {
    const ovDist = overridesMap[ep.episodeId]?.distributionPolicy as
      | Record<string, unknown>
      | undefined;
    let fmAdult = false;
    if (!recordById.has(ep.episodeId)) {
      try {
        assertWithinProject(root, ep.fullPath);
        const rawBody = readFileSync(ep.fullPath, 'utf8');
        const fm = parseChapterFrontmatterMeta(rawBody);
        fmAdult = fm.isAdultOnly === true;
        recordById.set(ep.episodeId, {
          id: ep.episodeId,
          title: ep.episodeId,
          chapterKind: (ovDist?.chapterKind as ChapterKind | undefined) ?? fm.chapterKind,
          distributionMode:
            (ovDist?.distributionMode as DistributionMode | undefined) ?? fm.distributionMode,
          canonMemoryPolicy:
            (ovDist?.canonMemoryPolicy as CanonMemoryPolicy | undefined) ?? fm.canonMemoryPolicy,
          sourceMainlineChapterId:
            (ovDist?.sourceMainlineChapterId as string | undefined) ?? fm.sourceMainlineChapterId,
          sanitizedFactSummary: fm.sanitizedFactSummary,
          bodyText: fm.body,
          ...(fmAdult ? { isAdultOnly: true } : {}),
        });
      } catch {
        // Skip unreadable chapter file.
      }
    }
    if (
      fmAdult ||
      ovDist?.distributionMode === 'restricted_adult' ||
      hasAdultRatingTag(ovDist?.ratingScope) ||
      hasAdultRatingTag(ovDist?.contentRating)
    ) {
      restrictedAdultChapterIds.add(ep.episodeId);
    }
  }

  const allowAdult = resolveDeepInquiryAllowAdult(root, input.readContext, input.allowAdult);
  const effectiveRatingTrack: EffectiveRatingTrack = !allowAdult
    ? writingRules?.bookDistributionProfile === 'dual_track_hybrid'
      ? 'dual_track_public'
      : 'all_ages'
    : writingRules?.bookDistributionProfile === 'dual_track_hybrid'
      ? 'dual_track_adult'
      : 'adult_only';
  const explicitGate = resolveAllowedChapterGate(episodes, input.asOfEpisodeId);

  let rcAllowedIds: string[] | undefined;
  let rcCutoffOrder: number | undefined;
  let rcAsOfEpisodeId: string | undefined;
  let hUnavailable = false;
  if (input.readContext?.h) {
    const h = input.readContext.h;
    if (h.kind === 'unavailable') {
      hUnavailable = true;
      rcAllowedIds = [];
      rcCutoffOrder = -1;
    } else if (h.kind === 'chapter-bounded') {
      const order = input.readContext.presentationOrder.orderedEpisodeIds;
      const inclusiveEnd =
        h.includeTargetPreEdit || h.includeTargetPublished ? h.targetOrdinal : h.targetOrdinal - 1;
      if (inclusiveEnd < 0 || order.length === 0) {
        rcAllowedIds = [];
        rcCutoffOrder = -1;
      } else {
        const clampedEnd = Math.min(inclusiveEnd, order.length - 1);
        const visibleOrderIds = order.slice(0, clampedEnd + 1);
        rcAsOfEpisodeId = order[clampedEnd];
        const visibleSet = new Set(visibleOrderIds.map((id) => id.toLowerCase()));
        const rcByTarget = rcAsOfEpisodeId
          ? resolveAllowedChapterGate(episodes, rcAsOfEpisodeId)
          : {};
        const byOrderMatch = episodes
          .filter((ep) => visibleSet.has(ep.episodeId.toLowerCase()))
          .map((ep) => ep.episodeId);
        rcCutoffOrder =
          rcByTarget.cutoffOrder ?? (visibleOrderIds.length > 0 ? clampedEnd + 1 : -1);
        rcAllowedIds = Array.from(new Set([...(rcByTarget.allowedIds ?? []), ...byOrderMatch]));
      }
    }
  }

  let allowedIds: string[] | undefined = explicitGate.allowedIds;
  let cutoffOrder: number | undefined = explicitGate.cutoffOrder;
  let effectiveAsOfEpisodeId = input.asOfEpisodeId;
  if (rcAllowedIds !== undefined || rcCutoffOrder !== undefined) {
    if (allowedIds === undefined && cutoffOrder === undefined) {
      allowedIds = rcAllowedIds;
      cutoffOrder = rcCutoffOrder;
      effectiveAsOfEpisodeId = effectiveAsOfEpisodeId ?? rcAsOfEpisodeId;
    } else {
      const explicitSet = new Set(allowedIds ?? []);
      const rcSet = new Set(rcAllowedIds ?? []);
      allowedIds = [...explicitSet].filter((id) => rcSet.has(id));
      cutoffOrder = Math.min(
        cutoffOrder ?? Number.POSITIVE_INFINITY,
        rcCutoffOrder ?? Number.POSITIVE_INFINITY,
      );
      if (
        rcCutoffOrder !== undefined &&
        (explicitGate.cutoffOrder === undefined || rcCutoffOrder < explicitGate.cutoffOrder)
      ) {
        effectiveAsOfEpisodeId = rcAsOfEpisodeId ?? effectiveAsOfEpisodeId;
      }
    }
  }

  let effectivePovCharacterId = input.povCharacterId?.trim() || undefined;
  const povAliases: string[] = [];
  let restrictToPublicCanonOnly = false;
  if (input.readContext?.pov) {
    const pov = input.readContext.pov;
    if (pov.kind === 'character') {
      if (!effectivePovCharacterId) effectivePovCharacterId = pov.cardId ?? pov.subjectId;
      for (const tok of [pov.subjectId, pov.cardId, effectivePovCharacterId]) {
        if (tok && !povAliases.includes(tok)) povAliases.push(tok);
      }
    } else if (pov.kind === 'reader' || pov.kind === 'unavailable') {
      restrictToPublicCanonOnly = true;
    }
  }
  if (effectivePovCharacterId && !povAliases.includes(effectivePovCharacterId)) {
    povAliases.unshift(effectivePovCharacterId);
  }

  const storyTimeCeiling =
    input.readContext?.t.kind === 'ordinal-bound' ? input.readContext.t.ceiling : undefined;
  const skipUnboundedWorldSnapshot = input.readContext?.t.kind === 'unknown';

  const allDualTrackChapters = [...recordById.values()];
  const hasDualTrackChapterMarkers = allDualTrackChapters.some(
    (c) =>
      c.distributionMode === 'internal_unlocked' ||
      c.canonMemoryPolicy === 'facts_only_sanitized' ||
      c.canonMemoryPolicy === 'isolated_if_branch',
  );
  const effectiveDistributionProfile =
    writingRules?.bookDistributionProfile ??
    (hasDualTrackChapterMarkers ? 'dual_track_hybrid' : 'public_serialized');

  const syntheticTargetId = effectiveAsOfEpisodeId?.trim() || '__deep_inquiry_mainline_target__';
  const chaptersForIsolation = allDualTrackChapters.some((c) => c.id === syntheticTargetId)
    ? allDualTrackChapters
    : [
        ...allDualTrackChapters,
        {
          id: syntheticTargetId,
          title: syntheticTargetId,
          chapterKind:
            overridesMap[syntheticTargetId]?.distributionPolicy?.chapterKind ?? 'mainline',
          distributionMode:
            overridesMap[syntheticTargetId]?.distributionPolicy?.distributionMode ??
            (allowAdult ? 'internal_unlocked' : 'public_platform'),
        },
      ];
  const dualTrackResolution = resolveCrossChapterCanonContext({
    chapters: chaptersForIsolation,
    targetChapterId: syntheticTargetId,
    bookDistributionProfile: effectiveDistributionProfile,
  });
  const isolatedChapterIdSet = new Set(dualTrackResolution.isolatedRawChapterIds);

  return {
    episodes,
    allowedIds,
    cutoffOrder,
    effectiveAsOfEpisodeId,
    effectivePovCharacterId,
    povAliases,
    restrictToPublicCanonOnly,
    storyTimeCeiling,
    skipUnboundedWorldSnapshot,
    allowAdult,
    effectiveRatingTrack,
    hUnavailable,
    dualTrackResolution,
    isolatedChapterIdSet,
    restrictedAdultChapterIds,
    chapterMetaById: recordById,
  };
}

export async function queryNovelTemporalContext(
  input: NovelTemporalContextInput,
): Promise<NovelTemporalContextResult> {
  const root = path.resolve(input.projectPath);
  const limit = Math.max(1, Math.min(100, input.limit ?? 16));
  const resolved = await resolveDeepInquiryScope({
    root,
    asOfEpisodeId: input.asOfEpisodeId,
    povCharacterId: input.povCharacterId,
    readContext: input.readContext,
    validateReadContext: input.validateReadContext,
    allowAdult: input.allowAdult,
  });
  const {
    episodes,
    allowedIds,
    cutoffOrder,
    effectiveAsOfEpisodeId,
    effectivePovCharacterId,
    povAliases,
    restrictToPublicCanonOnly,
    storyTimeCeiling,
    skipUnboundedWorldSnapshot,
    allowAdult,
    effectiveRatingTrack,
    dualTrackResolution,
    isolatedChapterIdSet,
    restrictedAdultChapterIds,
  } = resolved;

  let filteredFutureSpoilerCount = 0;
  let isolatedAuthorSecretCount = 0;
  let isolatedDualTrackCount = 0;
  let filteredAdultCount = 0;
  const collected: NovelEvidenceItem[] = [];
  const seenKeys = new Set<string>();

  // 1. Try Closure KB hybrid retrieval (`searchClosure`) when project is registered in DB
  if (isDbOpen() || Boolean(input.retrievalDeps)) {
    try {
      const project = getProject(root);
      if (project?.projectId) {
        const effectiveAllowedIds = allowedIds
          ? allowedIds.filter(
              (id) =>
                !isolatedChapterIdSet.has(id) && (allowAdult || !restrictedAdultChapterIds.has(id)),
            )
          : undefined;
        const requestId = `deep-inquiry:${randomUUID()}`;
        const querySession = new RetrievalQuerySession({
          projectId: project.projectId,
          requestId,
          logicalQueryId: requestId,
          priority: 'background',
          ...(input.signal ? { signal: input.signal } : {}),
        });
        // Build safe lexical alias variants from project asset_cards when readable.
        let lexicalQueries: string[] | undefined;
        const rerankEvidence = new Map<string, RerankEvidence>();
        try {
          const db = getDb();
          const candidateRows = db
            .prepare(
              `SELECT entry_id, name, body_text, content_hash FROM closure_entry WHERE project_id = ?`,
            )
            .all(project.projectId) as Array<{
            entry_id: string;
            name: string;
            body_text: string;
            content_hash: string | null;
          }>;
          const identities = candidateRows.map((row) => ({
            entryId: row.entry_id,
            name: row.name,
            aliases: [] as string[],
          }));
          lexicalQueries = resolveRetrievalNames(input.query, identities).variants;
          for (const row of candidateRows) {
            if (!row.body_text) continue;
            const match = findEvidenceMatch(row.body_text, input.query);
            rerankEvidence.set(row.entry_id, {
              candidateId: row.entry_id,
              sourceRevision:
                row.content_hash ?? createHash('sha256').update(row.body_text).digest('hex'),
              textKind: 'text',
              body: row.body_text,
              metadata: row.name,
              sourceStart: 0,
              primarySpan: match
                ? { start: match.found.index, end: match.found.index + match.found[0].length }
                : { start: 0, end: row.body_text.length },
            });
          }
        } catch {
          // Offline / mocked DB tests proceed without pre-loaded rerankEvidence.
        }
        const executeClosureSearch = async (
          sdkSelection?: SdkNwmRetrievalSelection,
          scopeBounds?: {
            readonly eligibleEntryIds: readonly string[];
            readonly coveredEntries: ReadonlyMap<string, CoveredNarrativeEntry>;
          },
        ) => {
          const rerankIdentity: RerankRequestIdentity | undefined =
            rerankEvidence.size > 0
              ? {
                  projectId: project.projectId,
                  requestId,
                  logicalQueryId: requestId,
                  priority: 'background',
                  ...(input.signal ? { signal: input.signal } : {}),
                }
              : undefined;
          const deps = input.retrievalDeps ?? { resolveModel: () => null };
          const baseOpts = {
            k: limit,
            querySession,
            effectiveRatingTrack,
            allowAdult,
            ...(input.signal ? { signal: input.signal } : {}),
            ...(lexicalQueries?.length ? { lexicalQueries } : {}),
            ...(sdkSelection ? { sdkNwm: sdkSelection } : {}),
            ...(scopeBounds
              ? {
                  eligibleEntryIds: scopeBounds.eligibleEntryIds,
                  coveredEntries: scopeBounds.coveredEntries,
                }
              : {}),
            ...(rerankIdentity ? { rerankIdentity, rerankEvidence } : {}),
          };
          if (
            effectiveAllowedIds === undefined ||
            effectiveAllowedIds.length <= ALLOWED_CHAPTER_IDS_MAX
          ) {
            return searchClosure(
              project.projectId,
              input.query,
              {
                ...baseOpts,
                ...(effectiveAllowedIds !== undefined
                  ? { allowedChapterIds: effectiveAllowedIds }
                  : {}),
              },
              deps,
            );
          }
          const merged = new Map<string, Awaited<ReturnType<typeof searchClosure>>[number]>();
          for (
            let offset = 0;
            offset < effectiveAllowedIds.length;
            offset += ALLOWED_CHAPTER_IDS_MAX
          ) {
            const batch = effectiveAllowedIds.slice(offset, offset + ALLOWED_CHAPTER_IDS_MAX);
            const batchHits = await searchClosure(
              project.projectId,
              input.query,
              { ...baseOpts, allowedChapterIds: batch },
              deps,
            );
            for (const hit of batchHits) {
              const prev = merged.get(hit.entryId);
              if (!prev || hit.score > prev.score) merged.set(hit.entryId, hit);
            }
          }
          return [...merged.values()]
            .sort((a, b) => b.score - a.score || a.entryId.localeCompare(b.entryId))
            .slice(0, limit);
        };
        const openedScope =
          input.readContext && input.validateReadContext && input.nativeTurnReference
            ? await (async () => {
                const scope = await NarrativeReadScope.open(project.projectId, {
                  params: {},
                  projectDir: root,
                  sessionId: input.nativeTurnReference!.sessionId ?? requestId,
                  abort: input.signal ?? new AbortController().signal,
                  nativeTurnReference: input.nativeTurnReference,
                  readContext: input.readContext,
                  validateReadContext: input.validateReadContext,
                  retrievalQuerySession: querySession,
                });
                const eligibleEntryIds = await scope.prepareEntries();
                return {
                  scope,
                  scopeBounds: { eligibleEntryIds, coveredEntries: scope.coveredEntries },
                };
              })()
            : undefined;
        const hits = input.sdkNwm
          ? await executeClosureSearch(input.sdkNwm, openedScope?.scopeBounds)
          : openedScope
            ? await withSdkNwmStoryChannel(
                {
                  scope: openedScope.scope,
                  query: input.query,
                  topK: Math.min(100, Math.max(limit, 20)),
                },
                (sdk) => executeClosureSearch(sdk.selection, openedScope.scopeBounds),
              )
            : await executeClosureSearch(undefined);
        const cardSchemaForRedaction =
          !allowAdult && !openedScope
            ? (() => {
                try {
                  return readCardSchemaOptionalSync(root);
                } catch {
                  return null;
                }
              })()
            : null;
        for (const hit of hits) {
          if (hit.chapterId && isolatedChapterIdSet.has(hit.chapterId)) {
            isolatedDualTrackCount += 1;
            continue;
          }
          if (!allowAdult && hit.chapterId && restrictedAdultChapterIds.has(hit.chapterId)) {
            filteredAdultCount += 1;
            continue;
          }
          if (
            !allowAdult &&
            !openedScope &&
            hit.sourceKind === 'setting_card' &&
            hit.bodyText?.trimStart().startsWith('{')
          ) {
            try {
              const parsedCard = JSON.parse(hit.bodyText) as Record<string, unknown>;
              const sanitizedCard = stripAdultFieldsFromAssetCard(
                parsedCard,
                cardSchemaForRedaction,
              );
              if (!sanitizedCard) {
                filteredAdultCount += 1;
                continue;
              }
              hit.bodyText = JSON.stringify(sanitizedCard);
            } catch {
              /* non-JSON body left untouched */
            }
          }
          const hitOrderRaw = (hit as unknown as { episodeOrder?: unknown }).episodeOrder;
          const hitExplicitOrder =
            typeof hitOrderRaw === 'number'
              ? hitOrderRaw
              : !hit.chapterId
                ? (parseExplicitEpisodeOrderNumber(hit.entryId) ??
                  parseExplicitEpisodeOrderNumber(hit.name))
                : undefined;
          if (
            cutoffOrder !== undefined &&
            ((hit.chapterId && allowedIds && !allowedIds.includes(hit.chapterId)) ||
              (!hit.chapterId &&
                ((hitExplicitOrder !== undefined && hitExplicitOrder > cutoffOrder) ||
                  (hit.sourceKind === 'chapter' && hitExplicitOrder === undefined))))
          ) {
            filteredFutureSpoilerCount += 1;
            continue;
          }
          const { domain, visibleToPov } = classifyCognitiveDomain({
            title: hit.name,
            bodyText: hit.bodyText,
            visibility: hit.visibility,
            povCharacterId: effectivePovCharacterId,
            povAliases,
            restrictToPublicCanonOnly,
          });
          if (!visibleToPov) isolatedAuthorSecretCount += 1;
          seenKeys.add(hit.entryId);
          collected.push({
            entryId: hit.entryId,
            title: hit.name,
            sourceKind: hit.sourceKind,
            ...(hit.chapterId ? { chapterId: hit.chapterId } : {}),
            domain,
            visibleToPov,
            excerpt: hit.bodyText.slice(0, 360).trim(),
          });
        }
      }
    } catch {
      // Gracefully fall back to direct workspace file scanning when SQLite KB is uninitialized in standalone tests.
    }
  }

  // 2. Scan workspace chapters (enforcing H-gate + Dual-Track Canon Isolation + Adult guard) + settings/characters
  const queryTerms = input.query
    .trim()
    .split(/\s+/)
    .map((t) => t.toLowerCase())
    .filter((t) => t.length >= 2);

  for (const ep of episodes) {
    if (cutoffOrder !== undefined && ep.orderNum > cutoffOrder) {
      filteredFutureSpoilerCount += 1;
      continue;
    }
    if (isolatedChapterIdSet.has(ep.episodeId)) {
      isolatedDualTrackCount += 1;
      continue;
    }
    if (!allowAdult && restrictedAdultChapterIds.has(ep.episodeId)) {
      filteredAdultCount += 1;
      continue;
    }
    if (collected.length >= limit) break;
    try {
      assertWithinProject(root, ep.fullPath);
      const rawFile = readFileSync(ep.fullPath, 'utf8');
      const { body, isAdultOnly } = parseChapterFrontmatterMeta(rawFile);
      if (!allowAdult && isAdultOnly) {
        filteredAdultCount += 1;
        continue;
      }
      const matchesQuery =
        queryTerms.length === 0 || queryTerms.some((t) => body.toLowerCase().includes(t));
      if (!matchesQuery) continue;
      const key = `file:${ep.relPath}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      const { domain, visibleToPov } = classifyCognitiveDomain({
        title: ep.episodeId,
        bodyText: body,
        povCharacterId: effectivePovCharacterId,
        povAliases,
        restrictToPublicCanonOnly,
      });
      if (!visibleToPov) isolatedAuthorSecretCount += 1;
      collected.push({
        entryId: key,
        title: ep.episodeId,
        sourceKind: 'chapter',
        chapterId: ep.episodeId,
        domain,
        visibleToPov,
        excerpt: body.slice(0, 360).trim(),
      });
    } catch {
      // Skip unreadable chapter file.
    }
  }

  for (const [idx, bridgeFact] of dualTrackResolution.sanitizedBridgeFacts.entries()) {
    const bridgeKey = `dual-track-bridge:${idx + 1}`;
    if (seenKeys.has(bridgeKey)) continue;
    seenKeys.add(bridgeKey);
    collected.push({
      entryId: bridgeKey,
      title: `双轨番外脱敏事实桥接 #${idx + 1}`,
      sourceKind: 'dual_track_bridge',
      domain: 'public_canon',
      visibleToPov: true,
      excerpt: bridgeFact,
    });
  }

  const compiledRulesSummary = compileDialogueAndInquiryRulesSummary(root, {
    episodeId: effectiveAsOfEpisodeId,
    maxStyleChars: 1200,
  });
  if (compiledRulesSummary) {
    seenKeys.add('setting:compiled-writing-rules');
    collected.push({
      entryId: 'setting:compiled-writing-rules',
      title: '项目文风与尺度规则编译摘要',
      sourceKind: 'settings',
      domain: 'public_canon',
      visibleToPov: true,
      excerpt: compiledRulesSummary,
    });
  }

  for (const settingDirName of ['settings', 'characters', 'world']) {
    const dir = path.join(root, settingDirName);
    if (!existsSync(dir)) continue;
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!/\.(md|txt|yaml|yml|json)$/i.test(name)) continue;
      if (
        settingDirName === 'settings' &&
        (name === 'writing-rules.json' ||
          name === 'chapter-rule-overrides.json' ||
          (name === 'style.md' && Boolean(compiledRulesSummary)))
      ) {
        continue;
      }
      if (collected.length >= limit + 4) break;
      const fullPath = path.join(dir, name);
      try {
        assertWithinProject(root, fullPath);
        if (!statSync(fullPath).isFile()) continue;
        const body =
          settingDirName === 'settings' && name === 'style.md'
            ? readProjectStyleMarkdownSync(root, 1200)
            : readFileSync(fullPath, 'utf8');
        if (
          !allowAdult &&
          /(?:^|\b)(?:rating_scope|distribution_mode)\s*:\s*['"]?(?:adult_only|restricted_adult)/i.test(
            body,
          )
        ) {
          filteredAdultCount += 1;
          continue;
        }
        const key = `setting:${settingDirName}/${name}`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        const { domain, visibleToPov } = classifyCognitiveDomain({
          title: name,
          bodyText: body,
          povCharacterId: effectivePovCharacterId,
          povAliases,
          restrictToPublicCanonOnly,
        });
        if (!visibleToPov) isolatedAuthorSecretCount += 1;
        const maxExcerptChars = settingDirName === 'settings' && name === 'style.md' ? 1200 : 600;
        collected.push({
          entryId: key,
          title: name.replace(/\.[^.]+$/, ''),
          sourceKind: settingDirName,
          domain,
          visibleToPov,
          excerpt: body.slice(0, maxExcerptChars).trim(),
        });
      } catch {
        // Ignore unreadable setting file.
      }
    }
  }

  // When povCharacterId or reader/unavailable POV is active, partition POV-visible facts from isolated hidden truths
  const povVisible = collected.filter((i) => i.visibleToPov);
  const isolatedTruths = collected.filter((i) => !i.visibleToPov);
  const filterItemForPov = (item: NovelEvidenceItem): boolean => {
    if (!effectivePovCharacterId && !restrictToPublicCanonOnly) return item.visibleToPov !== false;
    return classifyCognitiveDomain({
      title: item.title,
      bodyText: item.excerpt,
      povCharacterId: effectivePovCharacterId,
      povAliases,
      restrictToPublicCanonOnly,
    }).visibleToPov;
  };

  const worldCtx = queryDeepInquiryWorldStateContext(root, {
    ...(allowedIds !== undefined ? { allowedChapterIds: allowedIds } : {}),
    ...(cutoffOrder !== undefined ? { cutoffOrder } : {}),
    isolatedChapterIds: isolatedChapterIdSet,
    ...(storyTimeCeiling !== undefined ? { storyTimeCeiling } : {}),
    ...(skipUnboundedWorldSnapshot ? { skipUnboundedWorldSnapshot: true } : {}),
    maxSubjects: 6,
    maxSummaries: 4,
  });
  const atlasCtx = queryDeepInquiryAtlasContext(root, {
    ...(effectivePovCharacterId ? { povCharacterId: effectivePovCharacterId } : {}),
    maxItems: 6,
  });
  const curvesCtx = queryDeepInquiryCurvesContext(root, {
    ...(effectivePovCharacterId ? { povCharacterId: effectivePovCharacterId } : {}),
    ...(allowedIds !== undefined ? { allowedChapterIds: allowedIds } : {}),
    ...(cutoffOrder !== undefined ? { cutoffOrder } : {}),
    isolatedChapterIds: isolatedChapterIdSet,
    maxItems: 6,
  });
  isolatedAuthorSecretCount += atlasCtx.isolatedCount + curvesCtx.isolatedCount;

  const extraStructuredItems = [...worldCtx.items, ...atlasCtx.items, ...curvesCtx.items].filter(
    filterItemForPov,
  );
  const mergedItems = [...povVisible];
  for (const extra of extraStructuredItems) {
    if (seenKeys.has(extra.entryId)) continue;
    seenKeys.add(extra.entryId);
    mergedItems.push(extra);
  }

  const lines: string[] = [];
  if (effectiveAsOfEpisodeId || cutoffOrder !== undefined) {
    lines.push(
      `> **时态 H 闸已启用**：截止章节 \`${effectiveAsOfEpisodeId ?? 'target-pre-edit-locked'}\`（已拦截后续章节剧透 ${filteredFutureSpoilerCount} 处）`,
    );
  }
  if (isolatedDualTrackCount > 0 || dualTrackResolution.isolatedRawChapterIds.length > 0) {
    lines.push(
      `> **双轨记忆硬隔离已启用**：已物理隔离内部解限/IF线章节原文 ${dualTrackResolution.isolatedRawChapterIds.length} 章（仅保留脱敏桥接事实 ${dualTrackResolution.sanitizedBridgeFacts.length} 条）`,
    );
  }
  if (effectivePovCharacterId || restrictToPublicCanonOnly) {
    lines.push(
      `> **NWM 认知隔离已启用**：当前视角 \`${effectivePovCharacterId ?? 'reader/public-canon-only'}\`（已隔离他者隐情/作者底牌 ${isolatedAuthorSecretCount} 处）`,
    );
  }
  if (!allowAdult && filteredAdultCount > 0) {
    lines.push(`> **分级隔离已启用**：已过滤成人/受限章节或设定 ${filteredAdultCount} 处`);
  }
  for (const item of povVisible.slice(0, limit)) {
    lines.push(
      `- **[${item.domain}] ${item.title}**${item.chapterId ? ` (${item.chapterId})` : ''}：${item.excerpt.replace(/\s+/g, ' ')}`,
    );
  }
  if (worldCtx.lines.length > 0) {
    lines.push('', '### 世界状态与章节摘要（只读）', ...worldCtx.lines);
  }
  if (atlasCtx.lines.length > 0) {
    lines.push('', '### 空间图谱与地标拓扑（只读）', ...atlasCtx.lines);
  }
  if (curvesCtx.lines.length > 0) {
    lines.push('', '### 成长 / 节奏 / 情绪曲线（只读）', ...curvesCtx.lines);
  }
  if (isolatedTruths.length > 0) {
    lines.push(
      `- **[🎭/🌙 认知禁区提醒（严禁泄入 ${effectivePovCharacterId ?? '当前读者/公共视角'} 台词或已知记忆）]**：共 ${isolatedTruths.length} 条作者底牌/他者独白已做分域保护，详情与标题已严格隔离。`,
    );
  }

  return {
    ...(effectiveAsOfEpisodeId ? { asOfEpisodeId: effectiveAsOfEpisodeId } : {}),
    ...(effectivePovCharacterId ? { povCharacterId: effectivePovCharacterId } : {}),
    ...(allowedIds !== undefined ? { allowedChapterIds: allowedIds } : {}),
    filteredFutureSpoilerCount,
    isolatedAuthorSecretCount,
    isolatedDualTrackCount,
    filteredAdultCount,
    items: mergedItems.slice(0, Math.max(limit, limit + extraStructuredItems.length)),
    formattedContextMarkdown: lines.join('\n'),
  };
}

export function queryDeepInquiryWorldStateContext(
  projectPath: string,
  options?: {
    allowedChapterIds?: readonly string[];
    cutoffOrder?: number;
    isolatedChapterIds?: ReadonlySet<string>;
    storyTimeCeiling?: number;
    skipUnboundedWorldSnapshot?: boolean;
    maxSubjects?: number;
    maxSummaries?: number;
  },
): { items: NovelEvidenceItem[]; lines: string[] } {
  const root = path.resolve(projectPath);
  const items: NovelEvidenceItem[] = [];
  const lines: string[] = [];
  const maxSubjects = Math.max(1, Math.min(16, options?.maxSubjects ?? 6));
  const maxSummaries = Math.max(1, Math.min(12, options?.maxSummaries ?? 4));

  if (!isDbOpen()) return { items, lines };
  try {
    const project = getProject(root);
    if (!project?.projectId) return { items, lines };

    const gate = createTemporalGate({
      allowedChapterIds: options?.allowedChapterIds,
      cutoffOrder: options?.cutoffOrder,
      isolatedChapterIds: options?.isolatedChapterIds,
    });
    const hasGate = gate.hasGate;

    const summaries = listChapterSummaries(project.projectId);
    const filteredSummaries = summaries.filter((row) => gate.isAllowedEpisode(row.episodeId));
    let maxAllowedStoryTime: number | undefined;
    if (hasGate) {
      const candidateStoryTimes: number[] = [];
      for (const row of filteredSummaries) {
        if (typeof row.storyTimeEnd === 'number' && Number.isFinite(row.storyTimeEnd)) {
          candidateStoryTimes.push(row.storyTimeEnd);
        }
      }
      const slices = listWorldSlices(project.projectId);
      slices.forEach((slice) => {
        const epId =
          slice.episodeId ?? (slice.id.includes(':') ? slice.id.split(':')[0] : undefined);
        if (gate.isAllowedEpisode(epId) && Number.isFinite(slice.storyTime)) {
          candidateStoryTimes.push(slice.storyTime);
        }
      });
      if (candidateStoryTimes.length > 0) {
        maxAllowedStoryTime = candidateStoryTimes.reduce((max, t) => Math.max(max, t));
      }
    }
    if (
      typeof options?.storyTimeCeiling === 'number' &&
      Number.isFinite(options.storyTimeCeiling)
    ) {
      maxAllowedStoryTime =
        maxAllowedStoryTime !== undefined
          ? Math.min(maxAllowedStoryTime, options.storyTimeCeiling)
          : options.storyTimeCeiling;
    }

    if (!options?.skipUnboundedWorldSnapshot && (!hasGate || maxAllowedStoryTime !== undefined)) {
      const snapshot = buildWorldSnapshotCheckpointed(project.projectId, maxAllowedStoryTime, {
        subjectCap: maxSubjects,
      });
      const subjectById = new Map(listWorldSubjects(project.projectId).map((s) => [s.id, s]));
      for (const entry of snapshot.subjects) {
        const subjectMeta = subjectById.get(entry.subjectId);
        const label = subjectMeta?.name
          ? `${subjectMeta.name}(${entry.subjectId})`
          : entry.subjectId;
        const compactState = JSON.stringify(entry.state).slice(0, 180);
        items.push({
          entryId: `world_state:${entry.subjectId}`,
          title: `世界状态：${subjectMeta?.name ?? entry.subjectId}`,
          sourceKind: 'world_state',
          domain: 'public_canon',
          visibleToPov: true,
          excerpt: compactState,
        });
        lines.push(`- **[world_state] ${label}**：${compactState}`);
      }
    }

    for (const row of filteredSummaries.slice(-maxSummaries)) {
      const synopsis =
        typeof row.summary.synopsis === 'string' && row.summary.synopsis.trim()
          ? row.summary.synopsis.trim().slice(0, 180)
          : `终态角色 ${row.summary.characterEndStates.length} · 伏笔变化 ${row.summary.foreshadowChanges.length} · 未决承诺 ${row.summary.openPromises.length}`;
      items.push({
        entryId: `world_summary:${row.episodeId}`,
        title: `集摘要：${row.episodeId}`,
        sourceKind: 'world_state',
        domain: 'public_canon',
        visibleToPov: true,
        excerpt: synopsis,
      });
      lines.push(`- **[world_summary] ${row.episodeId}**：${synopsis}`);
    }
  } catch {
    // Best-effort read-only query; isolated tests without SQLite degrade silently.
  }

  return { items, lines };
}

function loadDeepInquiryAtlasWorkspace(projectPath: string): AtlasWorkspace | null {
  const root = path.resolve(projectPath);
  const atlasPath = path.join(root, 'maps', 'atlas.json');
  if (!existsSync(atlasPath)) return null;
  assertWithinProject(root, atlasPath);
  const raw = decodeFileToUtf8(readFileSync(atlasPath));
  let projectId: string | undefined;
  try {
    projectId = getProject(root)?.projectId;
  } catch {
    projectId = undefined;
  }
  const read = readAtlasDocument(raw, projectId);
  return read.status === 'ok' ? read.workspace : null;
}

const SAFE_ATLAS_PUBLIC_PROPERTY_LABELS: ReadonlyArray<readonly [string, string]> = [
  ['storyState', '当前状态'],
  ['state', '状态'],
  ['elevation', '地势'],
  ['terrain', '地形'],
  ['climate', '气候'],
  ['atmosphere', '氛围'],
  ['mood', '氛围'],
  ['region', '所属区域'],
  ['summary', '简介'],
  ['description', '描述'],
  ['note', '备注'],
];

interface DeepInquiryAtlasObjectMask {
  hidden: boolean;
  masked: boolean;
  displayTitle: string;
  facadeNote?: string;
}

function resolveDeepInquiryAtlasObjectMask(
  obj: SpatialObject,
  options?: {
    povCharacterId?: string;
    povAliases?: readonly string[];
    restrictToPublicCanonOnly?: boolean;
    horizonEpisodeId?: string;
    isEpisodeUnlocked?: (episodeId: string) => boolean;
  },
): DeepInquiryAtlasObjectMask {
  const fog = readSpatialFogExtension(obj.extensions);
  if (!fog || fog.defaultVisibility === 'public') {
    return { hidden: false, masked: false, displayTitle: obj.title };
  }

  let unlockedByHorizon = false;
  const unlockEp = fog.readerUnlockedAtEpisodeId?.trim();
  if (unlockEp) {
    if (options?.isEpisodeUnlocked) {
      unlockedByHorizon = options.isEpisodeUnlocked(unlockEp);
    } else if (options?.horizonEpisodeId?.trim()) {
      const horizon = options.horizonEpisodeId.trim();
      if (unlockEp.toLowerCase() === horizon.toLowerCase()) {
        unlockedByHorizon = true;
      } else {
        const unlockOrd = parseExplicitEpisodeOrderNumber(unlockEp);
        const horizonOrd = parseExplicitEpisodeOrderNumber(horizon);
        unlockedByHorizon =
          unlockOrd !== undefined && horizonOrd !== undefined && unlockOrd <= horizonOrd;
      }
    }
  }

  let discoveredByPov = false;
  if (
    !options?.restrictToPublicCanonOnly &&
    options?.povCharacterId &&
    fog.discoveredByCharacterIds?.length
  ) {
    const povTokens = new Set<string>(
      [options.povCharacterId, ...(options.povAliases ?? [])]
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean),
    );
    discoveredByPov = fog.discoveredByCharacterIds.some((id) =>
      povTokens.has(id.trim().toLowerCase()),
    );
  }

  if (unlockedByHorizon || discoveredByPov) {
    return { hidden: false, masked: false, displayTitle: obj.title };
  }

  const displayTitle = fog.surfaceFacadeTitle?.trim() || obj.title;
  if (fog.defaultVisibility === 'secret_author_only') {
    return { hidden: true, masked: true, displayTitle };
  }
  const facadeNote = fog.surfaceFacadeNote?.trim() || undefined;
  return {
    hidden: false,
    masked: true,
    displayTitle,
    ...(facadeNote ? { facadeNote } : {}),
  };
}

function formatSafeAtlasObjectPropertiesSummary(properties: SpatialObject['properties']): string {
  if (!properties || typeof properties !== 'object' || Array.isArray(properties)) return '';
  const parts: string[] = [];
  for (const [key, label] of SAFE_ATLAS_PUBLIC_PROPERTY_LABELS) {
    if (!Object.prototype.hasOwnProperty.call(properties, key)) continue;
    const raw = (properties as Record<string, unknown>)[key];
    if (typeof raw === 'string') {
      const cleaned = raw.trim();
      if (cleaned) parts.push(`${label}：${cleaned}`);
    } else if (typeof raw === 'number' && Number.isFinite(raw)) {
      parts.push(`${label}：${raw}`);
    }
  }
  return parts.join('；').slice(0, 120);
}

function maskUnrevealedRumoredAtlasWorkspaceForInquiry(
  rawWs: AtlasWorkspace,
  options?: {
    povCharacterId?: string;
    povAliases?: readonly string[];
    restrictToPublicCanonOnly?: boolean;
    horizonEpisodeId?: string;
    isEpisodeUnlocked?: (episodeId: string) => boolean;
  },
): AtlasWorkspace {
  let changed = false;
  const nextObjects: Record<string, SpatialObject> = {};
  for (const [id, obj] of Object.entries(rawWs.objects ?? {})) {
    const maskInfo = resolveDeepInquiryAtlasObjectMask(obj, options);
    if (!maskInfo.hidden && maskInfo.masked) {
      changed = true;
      const cloned: SpatialObject = {
        ...obj,
        title: maskInfo.displayTitle,
        ...(obj.extensions
          ? {
              extensions: obj.extensions.filter(
                (ext) => ext.namespace !== 'closure:narrative-spatial',
              ),
            }
          : {}),
      };
      delete cloned.properties;
      nextObjects[id] = cloned;
    } else {
      nextObjects[id] = obj;
    }
  }
  return changed ? { ...rawWs, objects: nextObjects } : rawWs;
}

export function queryDeepInquiryAtlasContext(
  projectPath: string,
  options?: {
    povCharacterId?: string;
    povAliases?: readonly string[];
    restrictToPublicCanonOnly?: boolean;
    horizonEpisodeId?: string;
    isEpisodeUnlocked?: (episodeId: string) => boolean;
    storyTimeCeiling?: number;
    query?: string;
    maxItems?: number;
  },
): {
  items: NovelEvidenceItem[];
  lines: string[];
  isolatedCount: number;
  filteredFutureCount: number;
} {
  const items: NovelEvidenceItem[] = [];
  const lines: string[] = [];
  let isolatedCount = 0;
  let filteredFutureCount = 0;
  const maxItems = Math.max(1, Math.min(20, options?.maxItems ?? 6));
  const keyword = options?.query?.trim().toLowerCase() || undefined;

  try {
    const rawWs = loadDeepInquiryAtlasWorkspace(projectPath);
    if (!rawWs) return { items, lines, isolatedCount, filteredFutureCount };

    const inquiryWs = maskUnrevealedRumoredAtlasWorkspaceForInquiry(rawWs, options);
    const filtered = filterAtlasWorkspaceForTopology(inquiryWs, {
      viewpointMode:
        options?.restrictToPublicCanonOnly || !options?.povCharacterId ? 'reader' : 'character',
      ...(options?.povCharacterId ? { viewpointCharacterId: options.povCharacterId } : {}),
      ...(options?.povAliases?.length ? { viewpointAliases: options.povAliases } : {}),
      ...(options?.horizonEpisodeId ? { horizonEpisodeId: options.horizonEpisodeId } : {}),
      ...(options?.isEpisodeUnlocked ? { isEpisodeUnlocked: options.isEpisodeUnlocked } : {}),
      ...(options?.storyTimeCeiling !== undefined
        ? { storyTimeCeiling: options.storyTimeCeiling }
        : {}),
    });
    isolatedCount += filtered.hiddenSecretObjectCount + filtered.hiddenSecretConnectionCount;
    filteredFutureCount += filtered.excludedByQualificationCount;

    const ws = filtered.workspace;
    const objects = Object.values(ws.objects ?? {});
    const isolatedObjectIds = new Set<string>();
    const displayTitleById = new Map<string, string>();
    for (const obj of objects) {
      const rawObj = rawWs.objects?.[obj.objectId] ?? obj;
      const maskInfo = resolveDeepInquiryAtlasObjectMask(rawObj, options);
      if (maskInfo.hidden) {
        isolatedCount += 1;
        isolatedObjectIds.add(obj.objectId);
        continue;
      }
      const displayTitle = maskInfo.masked ? maskInfo.displayTitle : obj.title;
      displayTitleById.set(obj.objectId, displayTitle);
      const propsNote = maskInfo.masked
        ? maskInfo.facadeNote
          ? `表象：${maskInfo.facadeNote.slice(0, 120)}`
          : ''
        : formatSafeAtlasObjectPropertiesSummary(obj.properties);
      const excerpt = `${obj.kind}${obj.domainId ? ` · 域 ${obj.domainId}` : ''}${propsNote ? ` · ${propsNote}` : ''}`;
      const { domain, visibleToPov } = classifyCognitiveDomain({
        title: displayTitle,
        bodyText: excerpt,
        povCharacterId: options?.povCharacterId,
        povAliases: options?.povAliases,
        restrictToPublicCanonOnly: options?.restrictToPublicCanonOnly,
      });
      if (!visibleToPov) {
        isolatedCount += 1;
        isolatedObjectIds.add(obj.objectId);
        continue;
      }
      if (
        keyword &&
        !`${obj.objectId} ${displayTitle} ${excerpt}`.toLowerCase().includes(keyword)
      ) {
        continue;
      }
      if (items.length < maxItems) {
        items.push({
          entryId: `atlas:object:${obj.objectId}`,
          title: `地标：${displayTitle}`,
          sourceKind: 'atlas',
          domain,
          visibleToPov: true,
          excerpt,
        });
        lines.push(`- **[atlas] ${displayTitle}**：${excerpt}`);
      }
    }

    const remainingSlots = Math.max(0, maxItems - items.length);
    if (remainingSlots > 0) {
      for (const conn of Object.values(ws.connections ?? {})) {
        if (items.length >= maxItems) break;
        if (
          isolatedObjectIds.has(conn.from.objectId) ||
          (conn.destination.kind === 'object' && isolatedObjectIds.has(conn.destination.objectId))
        ) {
          isolatedCount += 1;
          continue;
        }
        const fromLabel = displayTitleById.get(conn.from.objectId) ?? conn.from.objectId;
        const toLabel =
          conn.destination.kind === 'object'
            ? (displayTitleById.get(conn.destination.objectId) ?? conn.destination.objectId)
            : conn.destination.kind;
        const distNote = conn.distance ? ` (${conn.distance.value}${conn.distance.unit})` : '';
        const excerpt = `${fromLabel} -> ${toLabel} [${conn.passageKind}/${conn.direction}]${distNote}`;
        const connCog = classifyCognitiveDomain({
          title: `${fromLabel} ${toLabel}`,
          bodyText: excerpt,
          povCharacterId: options?.povCharacterId,
          povAliases: options?.povAliases,
          restrictToPublicCanonOnly: options?.restrictToPublicCanonOnly,
        });
        if (!connCog.visibleToPov) {
          isolatedCount += 1;
          continue;
        }
        if (
          keyword &&
          !`${conn.connectionId} ${fromLabel} ${toLabel} ${excerpt}`.toLowerCase().includes(keyword)
        ) {
          continue;
        }
        items.push({
          entryId: `atlas:conn:${conn.connectionId}`,
          title: `路径：${fromLabel}→${toLabel}`,
          sourceKind: 'atlas',
          domain: connCog.domain,
          visibleToPov: true,
          excerpt,
        });
        lines.push(`- **[atlas_route] ${fromLabel} → ${toLabel}**：${excerpt}`);
      }
    }
  } catch {
    // Missing or invalid maps/atlas.json degrades cleanly.
  }

  return { items, lines, isolatedCount, filteredFutureCount };
}

function buildSceneEpisodeLookup(doc: Record<string, unknown>): Map<string, string> {
  const map = new Map<string, string>();
  const sg = doc.scene_graph;
  if (!sg || typeof sg !== 'object' || Array.isArray(sg)) return map;
  const nodes = (sg as Record<string, unknown>).nodes;
  if (!Array.isArray(nodes)) return map;
  for (const node of nodes) {
    if (!node || typeof node !== 'object') continue;
    const rec = node as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    const epId =
      typeof rec.episodeId === 'string'
        ? rec.episodeId.trim()
        : typeof rec.episode_id === 'string'
          ? rec.episode_id.trim()
          : '';
    if (id && epId) map.set(id, epId);
  }
  return map;
}

function collectEpisodeIdsFromRecord(
  rec: Record<string, unknown>,
  sceneEpisodeById: ReadonlyMap<string, string>,
  includeSingleRefFields: boolean,
): string[] {
  const out: string[] = [];
  const pushUnique = (val: unknown): void => {
    if (typeof val !== 'string') return;
    const trimmed = val.trim();
    if (trimmed && !out.includes(trimmed)) out.push(trimmed);
  };
  for (const arr of [rec.linked_episode_ids, rec.linkedEpisodeIds]) {
    if (Array.isArray(arr)) {
      for (const item of arr) pushUnique(item);
    }
  }
  pushUnique(rec.episodeId);
  pushUnique(rec.episode_id);
  pushUnique(rec.chapterId);
  pushUnique(rec.chapter_id);
  if (includeSingleRefFields) {
    for (const refKey of ['refId', 'sceneId', 'scene_id'] as const) {
      const rawRef = rec[refKey];
      if (typeof rawRef === 'string' && rawRef.trim()) {
        const cleanRef = rawRef.trim();
        pushUnique(sceneEpisodeById.get(cleanRef) ?? cleanRef);
      }
    }
  }
  return out;
}

function isCurvePointVisible(
  pt: unknown,
  hasGate: boolean,
  isAllowedEpisode: (episodeId: string | undefined) => boolean,
  sceneEpisodeById: ReadonlyMap<string, string>,
): boolean {
  if (!hasGate) return true;
  if (!pt || typeof pt !== 'object') return false;
  const epIds = collectEpisodeIdsFromRecord(pt as Record<string, unknown>, sceneEpisodeById, true);
  return epIds.length > 0 && epIds.some((epId) => isAllowedEpisode(epId));
}

export function queryDeepInquiryCurvesContext(
  projectPath: string,
  options?: {
    povCharacterId?: string;
    allowedChapterIds?: readonly string[];
    cutoffOrder?: number;
    isolatedChapterIds?: ReadonlySet<string>;
    maxItems?: number;
  },
): { items: NovelEvidenceItem[]; lines: string[]; isolatedCount: number } {
  const root = path.resolve(projectPath);
  const items: NovelEvidenceItem[] = [];
  const lines: string[] = [];
  let isolatedCount = 0;
  const maxItems = Math.max(1, Math.min(20, options?.maxItems ?? 6));

  try {
    const yamlPath = path.join(root, 'project.yaml');
    if (!existsSync(yamlPath)) return { items, lines, isolatedCount };
    assertWithinProject(root, yamlPath);
    const parsed = yaml.parse(decodeFileToUtf8(readFileSync(yamlPath)));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { items, lines, isolatedCount };
    }
    const doc = parsed as Record<string, unknown>;
    const gate = createTemporalGate({
      allowedChapterIds: options?.allowedChapterIds,
      cutoffOrder: options?.cutoffOrder,
      isolatedChapterIds: options?.isolatedChapterIds,
    });
    const sceneEpisodeById = buildSceneEpisodeLookup(doc);
    const diskEpisodes = discoverProjectEpisodes(root);
    const outlineEpisodeIds = Array.isArray(doc.episode_outlines)
      ? doc.episode_outlines
          .map((ep) =>
            ep && typeof ep === 'object' ? (ep as Record<string, unknown>).id : undefined,
          )
          .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
          .map((id) => id.trim())
      : [];

    const hasAnyUnlockedChapter = !gate.hasGate
      ? true
      : gate.allowedSet !== undefined
        ? gate.allowedSet.size > 0 &&
          (gate.cutoffOrder === undefined ||
            gate.cutoffOrder > 0 ||
            [...gate.allowedSet].some((id) => gate.isAllowedEpisode(id)))
        : (gate.cutoffOrder !== undefined && gate.cutoffOrder > 0) ||
          diskEpisodes.some((e) => gate.isAllowedEpisode(e.episodeId)) ||
          outlineEpisodeIds.some((id) => gate.isAllowedEpisode(id));

    const growthCurves = readGrowthCurves(doc.growth_curve) ?? [];
    const pacingCurveObj =
      doc.pacing_curve && typeof doc.pacing_curve === 'object'
        ? (doc.pacing_curve as Record<string, unknown>)
        : undefined;
    const rawPacingPoints = pacingCurveObj
      ? Array.isArray(pacingCurveObj.points)
        ? pacingCurveObj.points
        : Array.isArray(pacingCurveObj.beats)
          ? pacingCurveObj.beats
          : Array.isArray(doc.pacing_curve)
            ? (doc.pacing_curve as unknown[])
            : []
      : [];
    const emotionCurveObj =
      doc.emotion_curve && typeof doc.emotion_curve === 'object'
        ? (doc.emotion_curve as Record<string, unknown>)
        : undefined;
    const rawEmotionPoints = emotionCurveObj
      ? Array.isArray(emotionCurveObj.points)
        ? emotionCurveObj.points
        : Array.isArray(doc.emotion_curve)
          ? (doc.emotion_curve as unknown[])
          : []
      : [];

    const allKnownBookIds = new Set<string>([
      ...outlineEpisodeIds,
      ...diskEpisodes.map((e) => e.episodeId),
    ]);
    for (const curve of growthCurves) {
      const rec = curve as unknown as Record<string, unknown>;
      for (const id of collectEpisodeIdsFromRecord(rec, sceneEpisodeById, false)) {
        allKnownBookIds.add(id);
      }
      if (Array.isArray(rec.turning_points)) {
        for (const tp of rec.turning_points) {
          if (tp && typeof tp === 'object') {
            for (const id of collectEpisodeIdsFromRecord(
              tp as Record<string, unknown>,
              sceneEpisodeById,
              true,
            )) {
              allKnownBookIds.add(id);
            }
          }
        }
      }
    }
    for (const pt of [...rawPacingPoints, ...rawEmotionPoints]) {
      if (pt && typeof pt === 'object') {
        for (const id of collectEpisodeIdsFromRecord(
          pt as Record<string, unknown>,
          sceneEpisodeById,
          true,
        )) {
          allKnownBookIds.add(id);
        }
      }
    }
    const endStateUnlocked =
      !gate.hasGate ||
      (hasAnyUnlockedChapter &&
        outlineEpisodeIds.length > 0 &&
        [...allKnownBookIds].every((id) => gate.isAllowedEpisode(id)));

    for (const curve of growthCurves.slice(0, maxItems)) {
      if (!hasAnyUnlockedChapter) continue;
      const rec = curve as unknown as Record<string, unknown>;
      const curveLinkedIds = collectEpisodeIdsFromRecord(rec, sceneEpisodeById, false);
      if (
        gate.hasGate &&
        curveLinkedIds.length > 0 &&
        !curveLinkedIds.some((epId) => gate.isAllowedEpisode(epId))
      ) {
        continue;
      }

      const charName = String(
        rec.character_name ?? rec.character_id ?? rec.characterId ?? rec.id ?? '角色',
      );
      const startState = rec.start_state ?? rec.initial_state;
      const rawTurningPoints = Array.isArray(rec.turning_points) ? rec.turning_points : [];
      const visibleTurningPoints = gate.hasGate
        ? rawTurningPoints.filter((tp: unknown) =>
            isCurvePointVisible(tp, true, gate.isAllowedEpisode, sceneEpisodeById),
          )
        : rawTurningPoints;

      const arcText = [
        startState ? `起点:${String(startState)}` : '',
        endStateUnlocked && rec.end_state ? `终点:${String(rec.end_state)}` : '',
        visibleTurningPoints.length > 0
          ? `转折(${visibleTurningPoints.length}):${visibleTurningPoints
              .slice(0, 3)
              .map((tp: unknown) =>
                typeof tp === 'string'
                  ? tp
                  : String(
                      (tp as Record<string, unknown>)?.turning_point ??
                        (tp as Record<string, unknown>)?.description ??
                        (tp as Record<string, unknown>)?.event ??
                        '',
                    ),
              )
              .filter(Boolean)
              .join('/')}`
          : '',
      ]
        .filter(Boolean)
        .join(' | ')
        .slice(0, 220);
      if (!arcText) continue;
      const { domain, visibleToPov } = classifyCognitiveDomain({
        title: charName,
        bodyText: arcText,
        povCharacterId: options?.povCharacterId,
      });
      if (!visibleToPov) {
        isolatedCount += 1;
        continue;
      }
      items.push({
        entryId: `curve:growth:${charName}`,
        title: `成长曲线：${charName}`,
        sourceKind: 'curves',
        domain,
        visibleToPov: true,
        excerpt: arcText,
      });
      lines.push(`- **[growth_curve] ${charName}**：${arcText}`);
    }

    if (pacingCurveObj) {
      const visiblePacingPoints = gate.hasGate
        ? rawPacingPoints.filter((pt: unknown) =>
            isCurvePointVisible(pt, true, gate.isAllowedEpisode, sceneEpisodeById),
          )
        : rawPacingPoints;
      const summary =
        visiblePacingPoints.length > 0
          ? `共 ${visiblePacingPoints.length} 个节奏节点：${visiblePacingPoints
              .slice(0, 4)
              .map((pt: unknown) => {
                if (!pt || typeof pt !== 'object') return String(pt);
                const r = pt as Record<string, unknown>;
                return `${String(r.label ?? r.refId ?? r.episodeId ?? r.phase ?? '节点')}(${String(r.intensity ?? r.tension ?? r.pace ?? '')})`;
              })
              .join('；')}`
          : gate.hasGate
            ? ''
            : JSON.stringify(doc.pacing_curve).slice(0, 180);
      if (summary) {
        items.push({
          entryId: 'curve:pacing',
          title: '节奏曲线（pacing_curve）',
          sourceKind: 'curves',
          domain: 'public_canon',
          visibleToPov: true,
          excerpt: summary.slice(0, 220),
        });
        lines.push(`- **[pacing_curve]**：${summary.slice(0, 220)}`);
      }
    }

    if (emotionCurveObj) {
      const visiblePoints = gate.hasGate
        ? rawEmotionPoints.filter((pt: unknown) =>
            isCurvePointVisible(pt, true, gate.isAllowedEpisode, sceneEpisodeById),
          )
        : rawEmotionPoints;
      const summary =
        visiblePoints.length > 0
          ? `共 ${visiblePoints.length} 个情绪节点：${visiblePoints
              .slice(0, 4)
              .map((pt: unknown) => {
                if (!pt || typeof pt !== 'object') return String(pt);
                const r = pt as Record<string, unknown>;
                return `${String(r.sceneId ?? r.refId ?? r.episodeId ?? r.label ?? '场次')}:${String(r.sceneMood ?? r.targetEmotion ?? r.emotion ?? r.tone ?? '')}`;
              })
              .join('；')}`
          : gate.hasGate
            ? ''
            : JSON.stringify(doc.emotion_curve).slice(0, 180);
      if (summary) {
        items.push({
          entryId: 'curve:emotion',
          title: '情绪曲线（emotion_curve）',
          sourceKind: 'curves',
          domain: 'public_canon',
          visibleToPov: true,
          excerpt: summary.slice(0, 220),
        });
        lines.push(`- **[emotion_curve]**：${summary.slice(0, 220)}`);
      }
    }
  } catch {
    // Missing or malformed project.yaml degrades cleanly.
  }

  return { items, lines, isolatedCount };
}

// ── M1/M2 Bounded Unified Retrieval Tools & NativeReadContext Enforcement ──

export const DEEP_INQUIRY_UNIFIED_RETRIEVAL_TOOL_IDS = UNIFIED_RETRIEVAL_TOOL_IDS;

export const DEEP_INQUIRY_EXTENDED_READONLY_TOOL_IDS = [
  'query_world_tables',
  'card_schema_read',
  'wiki_search',
  'wiki_read',
  'web_search',
  'web_fetch',
  'parse_document',
  'analyze_image',
] as const;

export const DEEP_INQUIRY_ADMITTED_READONLY_TOOL_IDS = [
  ...UNIFIED_RETRIEVAL_TOOL_IDS,
  ...DEEP_INQUIRY_EXTENDED_READONLY_TOOL_IDS,
] as const;

export type DeepInquiryReadonlyToolId =
  | UnifiedRetrievalToolId
  | (typeof DEEP_INQUIRY_EXTENDED_READONLY_TOOL_IDS)[number];

const DEEP_INQUIRY_ADMITTED_READONLY_SET = new Set<string>(DEEP_INQUIRY_ADMITTED_READONLY_TOOL_IDS);

const DEEP_INQUIRY_FORBIDDEN_MUTATION_TOOLS = new Set<string>([
  ...PI_NATIVE_CHAPTER_SOURCE_WRITE_TOOL_IDS,
  'write_chapter',
  'chapter_write',
  'chapter_replace',
  'write_world_events',
  'world_amend',
  'world_custom_table_write',
  'story_sync',
  'atlas_operation',
  'atlas_edit',
  'asset_cards_mutate',
  'setting_md_write',
  'creative_brief_write',
  'outline_edit',
  'episode_outlines_edit',
  'scene_graph_edit',
  'deep_inquiry_apply',
  'deep_inquiry_stage_apply',
  'dispatch_subagent',
  'run_chapter_chain',
  'start_batch',
]);

const DEEP_INQUIRY_FORBIDDEN_MUTATION_PATTERN =
  /^(?:write_|chapter_write|mutate_|apply_|commit_|delete_|dispatch_|run_chapter|atlas_operation|atlas_edit|story_sync|start_batch)/i;

/** Returns true when a tool ID belongs strictly to DeepInquiry's admitted read-only subset. */
export function isDeepInquiryReadonlyToolId(toolId: string): toolId is DeepInquiryReadonlyToolId {
  return (
    typeof toolId === 'string' &&
    DEEP_INQUIRY_ADMITTED_READONLY_SET.has(toolId) &&
    !DEEP_INQUIRY_FORBIDDEN_MUTATION_TOOLS.has(toolId)
  );
}

/** Rejects write, atlas-mutation, or chapter-chain mutation tools with a typed error. */
export function assertDeepInquiryReadonlyToolAllowed(toolId: string): DeepInquiryReadonlyToolId {
  const clean = typeof toolId === 'string' ? toolId.trim() : '';
  if (
    !clean ||
    DEEP_INQUIRY_FORBIDDEN_MUTATION_TOOLS.has(clean) ||
    DEEP_INQUIRY_FORBIDDEN_MUTATION_PATTERN.test(clean)
  ) {
    throw new Error(`deep-inquiry-mutation-tool-forbidden:${clean || '(empty)'}`);
  }
  if (!isDeepInquiryReadonlyToolId(clean)) {
    throw new Error(`deep-inquiry-readonly-tool-not-admitted:${clean}`);
  }
  return clean;
}

/** Validates an entire DeepInquiry tool allowlist against the read-only boundary. */
export function assertDeepInquiryReadonlyToolPolicy(
  toolIds: readonly string[],
): readonly DeepInquiryReadonlyToolId[] {
  return toolIds.map((id) => assertDeepInquiryReadonlyToolAllowed(id));
}

export interface DeepInquiryReadonlyToolRequest {
  readonly projectPath: string;
  readonly toolId: string;
  readonly params?: Record<string, unknown>;
  readonly asOfEpisodeId?: string;
  readonly povCharacterId?: string;
  readonly readContext?: NativeReadContext;
  readonly validateReadContext?: () => Promise<void>;
  readonly nativeTurnReference?: ToolHandlerContext['nativeTurnReference'];
  readonly retrievalDeps?: RetrievalDeps;
  readonly signal?: AbortSignal;
  readonly allowAdult?: boolean;
  readonly limit?: number;
}

export interface DeepInquiryReadonlyToolResult {
  readonly ok: boolean;
  readonly toolId: DeepInquiryReadonlyToolId;
  readonly mode: string;
  readonly title: string;
  readonly output: string;
  readonly itemsCount: number;
  readonly filteredFutureSpoilerCount: number;
  readonly isolatedDualTrackCount: number;
  readonly isolatedAuthorSecretCount: number;
  readonly filteredAdultCount: number;
  readonly readContextApplied: {
    readonly asOfEpisodeId?: string;
    readonly povCharacterId?: string;
    readonly allowAdult: boolean;
    readonly dualTrackIsolated: boolean;
    readonly restrictToPublicCanonOnly: boolean;
  };
  readonly metadata: Record<string, unknown>;
}

function readOptionalString(bag: Record<string, unknown>, key: string): string | undefined {
  const val = bag[key];
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined;
}

function readOptionalStringList(bag: Record<string, unknown>, key: string): string[] | undefined {
  const val = bag[key];
  if (!Array.isArray(val)) return undefined;
  const out = val
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .map((item) => item.trim());
  return out.length > 0 ? out : undefined;
}

/**
 * Executes a strictly bounded, read-only unified retrieval tool inside DeepInquiry
 * under temporal H-gate, NWM POV, dual-track canon isolation, and adult-rating isolation.
 */
export async function executeDeepInquiryReadonlyRetrievalTool(
  req: DeepInquiryReadonlyToolRequest,
): Promise<DeepInquiryReadonlyToolResult> {
  const toolId = assertDeepInquiryReadonlyToolAllowed(req.toolId);
  const root = path.resolve(req.projectPath);
  const params =
    req.params && typeof req.params === 'object' && !Array.isArray(req.params) ? req.params : {};
  const limit = Math.max(
    1,
    Math.min(100, Math.floor(req.limit ?? (typeof params.k === 'number' ? params.k : 16))),
  );

  const resolved = await resolveDeepInquiryScope({
    root,
    asOfEpisodeId: req.asOfEpisodeId,
    povCharacterId: req.povCharacterId,
    readContext: req.readContext,
    validateReadContext: req.validateReadContext,
    allowAdult: req.allowAdult,
  });

  const {
    episodes,
    allowedIds,
    cutoffOrder,
    effectiveAsOfEpisodeId,
    effectivePovCharacterId,
    povAliases,
    restrictToPublicCanonOnly,
    storyTimeCeiling,
    skipUnboundedWorldSnapshot,
    allowAdult,
    dualTrackResolution,
    isolatedChapterIdSet,
    restrictedAdultChapterIds,
    chapterMetaById,
  } = resolved;

  const baseAudit = {
    asOfEpisodeId: effectiveAsOfEpisodeId,
    povCharacterId: effectivePovCharacterId,
    allowAdult,
    dualTrackIsolated:
      isolatedChapterIdSet.size > 0 || dualTrackResolution.sanitizedBridgeFacts.length > 0,
    restrictToPublicCanonOnly,
  } as const;

  const filterItemPov = (title: string, bodyText: string): boolean => {
    if (!effectivePovCharacterId && !restrictToPublicCanonOnly) return true;
    return classifyCognitiveDomain({
      title,
      bodyText,
      povCharacterId: effectivePovCharacterId,
      povAliases,
      restrictToPublicCanonOnly,
    }).visibleToPov;
  };

  const resolveProjectIdSafe = (): string | undefined => {
    if (isDbOpen()) {
      try {
        const reg = getProject(root)?.projectId;
        if (reg) return reg;
      } catch {
        // ignore
      }
    }
    const doc = readProjectYamlSafe(root);
    const meta = doc?.meta as { project_id?: string; id?: string } | undefined;
    return meta?.project_id?.trim() || meta?.id?.trim() || undefined;
  };

  if (toolId === 'query_world_tables') {
    const projectId = resolveProjectIdSafe();
    const tableId = readOptionalString(params, 'tableId') ?? readOptionalString(params, 'id');
    const queryText = readOptionalString(params, 'query')?.toLowerCase() ?? '';
    const lines: string[] = [];
    let itemsCount = 0;
    if (projectId && isDbOpen()) {
      try {
        if (tableId) {
          const table = getCustomWorldTable(projectId, tableId);
          if (table && filterItemPov(table.def.name, JSON.stringify(table))) {
            lines.push(
              `### 自定义世界表：${table.def.name}（\`${table.tableId}\`）\n${JSON.stringify(table, null, 2)}`,
            );
            itemsCount += 1;
          }
        } else {
          const tables = listCustomWorldTables(projectId);
          for (const summary of tables) {
            const full = getCustomWorldTable(projectId, summary.tableId);
            const rendered = full ? JSON.stringify(full) : JSON.stringify(summary);
            const tableName = summary.def.name;
            if (
              queryText &&
              !`${tableName} ${summary.tableId} ${rendered}`.toLowerCase().includes(queryText)
            ) {
              continue;
            }
            if (!filterItemPov(tableName, rendered)) continue;
            lines.push(
              `- **[world_table:${summary.tableId}] ${tableName}**（共 ${summary.rowCount ?? 0} 行）：${rendered.slice(0, 2400)}`,
            );
            itemsCount += 1;
            if (itemsCount >= limit) break;
          }
        }
      } catch {
        // Uninitialized custom tables DB degrades cleanly.
      }
    }
    return {
      ok: true,
      toolId,
      mode: tableId ? 'get' : 'list',
      title: `query_world_tables(${tableId ?? 'list'})`,
      output: lines.join('\n') || '（当前项目暂无可见自定义世界表）',
      itemsCount,
      filteredFutureSpoilerCount: 0,
      isolatedDualTrackCount: 0,
      isolatedAuthorSecretCount: 0,
      filteredAdultCount: 0,
      readContextApplied: baseAudit,
      metadata: { projectId },
    };
  }

  if (toolId === 'card_schema_read') {
    let schema: ReturnType<typeof readCardSchemaOptionalSync> | null = null;
    try {
      schema = readCardSchemaOptionalSync(root);
    } catch {
      schema = null;
    }
    const output = schema
      ? JSON.stringify(schema, null, 2)
      : '（当前项目尚未定义自定义卡片 Schema，使用默认字段结构）';
    return {
      ok: true,
      toolId,
      mode: 'read',
      title: 'card_schema_read',
      output,
      itemsCount: schema ? 1 : 0,
      filteredFutureSpoilerCount: 0,
      isolatedDualTrackCount: 0,
      isolatedAuthorSecretCount: 0,
      filteredAdultCount: 0,
      readContextApplied: baseAudit,
      metadata: { hasSchema: Boolean(schema) },
    };
  }

  if (toolId === 'wiki_search' || toolId === 'web_search') {
    const query = readOptionalString(params, 'query') ?? '';
    const res = await webSearchForInquiry({
      query,
      limit,
      signal: req.signal,
      projectPath: root,
    });
    const output = res.hits
      .map((h) => `- [${h.title}](${h.url})${h.siteId ? ` [${h.siteId}]` : ''}：${h.snippet}`)
      .join('\n');
    return {
      ok: true,
      toolId,
      mode: 'search',
      title: `${toolId}(${query.slice(0, 40)})`,
      output: output || '（未检索到相关外部词条或网页）',
      itemsCount: res.hits.length,
      filteredFutureSpoilerCount: 0,
      isolatedDualTrackCount: 0,
      isolatedAuthorSecretCount: 0,
      filteredAdultCount: 0,
      readContextApplied: baseAudit,
      metadata: { query, warnings: res.warnings },
    };
  }

  if (toolId === 'wiki_read' || toolId === 'web_fetch') {
    const url = readOptionalString(params, 'url') ?? readOptionalString(params, 'title') ?? '';
    const focus = readOptionalString(params, 'focus');
    const fetched = await webFetchCleanForInquiry({
      url,
      projectPath: root,
      siteId: readOptionalString(params, 'site') ?? readOptionalString(params, 'siteId'),
      wikiTitle: readOptionalString(params, 'title'),
      focus,
      refresh: params.refresh === true,
      signal: req.signal,
    });
    return {
      ok: fetched.ok,
      toolId,
      mode: 'read',
      title: `${toolId}(${fetched.title ?? url.slice(0, 40)})`,
      output: fetched.ok ? fetched.markdown : `抓取失败：${fetched.error ?? '未知错误'}`,
      itemsCount: fetched.ok ? 1 : 0,
      filteredFutureSpoilerCount: 0,
      isolatedDualTrackCount: 0,
      isolatedAuthorSecretCount: 0,
      filteredAdultCount: 0,
      readContextApplied: baseAudit,
      metadata: {
        url,
        ...(fetched.finalUrl ? { finalUrl: fetched.finalUrl } : {}),
        ...(fetched.cacheKey ? { cacheKey: fetched.cacheKey } : {}),
        ...(fetched.fromCache !== undefined ? { fromCache: fetched.fromCache } : {}),
        ...(fetched.captchaRequired ? { captchaRequired: true } : {}),
      },
    };
  }

  if (toolId === 'parse_document') {
    const targetDoc =
      readOptionalString(params, 'docId') ?? readOptionalString(params, 'filePath') ?? '';
    const pageSpec =
      readOptionalString(params, 'pageRange') ?? readOptionalString(params, 'pageSpec') ?? '1-10';
    const readRes = docRead(root, targetDoc, pageSpec);
    return {
      ok: readRes.ok,
      toolId,
      mode: 'read',
      title: `parse_document(${readRes.docTitle ?? targetDoc})`,
      output: readRes.ok ? readRes.formattedText : (readRes.error ?? '未找到文档'),
      itemsCount: readRes.pages.length,
      filteredFutureSpoilerCount: 0,
      isolatedDualTrackCount: 0,
      isolatedAuthorSecretCount: 0,
      filteredAdultCount: 0,
      readContextApplied: baseAudit,
      metadata: { docId: readRes.docId, pageRangeLabel: readRes.pageRangeLabel },
    };
  }

  if (toolId === 'analyze_image') {
    const targetDoc = readOptionalString(params, 'docId') ?? '';
    const tokenOrPage =
      readOptionalString(params, 'assetToken') ??
      (typeof params.page === 'number' ? params.page : 1);
    const imgRes = targetDoc
      ? await docPageImage(root, targetDoc, tokenOrPage, {
          prompt: readOptionalString(params, 'prompt'),
        })
      : {
          ok: false,
          error: '需提供 docId 与 assetToken/page 以读取文档图像资产',
          mode: 'oral-bridge' as const,
          assetToken: '',
          sha256: '',
        };
    return {
      ok: imgRes.ok,
      toolId,
      mode: imgRes.mode,
      title: `analyze_image(${targetDoc || 'image'})`,
      output: imgRes.ok
        ? (imgRes.oralDescription ?? imgRes.dataUrl ?? '')
        : (imgRes.error ?? '图像读取失败'),
      itemsCount: imgRes.ok ? 1 : 0,
      filteredFutureSpoilerCount: 0,
      isolatedDualTrackCount: 0,
      isolatedAuthorSecretCount: 0,
      filteredAdultCount: 0,
      readContextApplied: baseAudit,
      metadata: { assetToken: imgRes.assetToken, sha256: imgRes.sha256 },
    };
  }

  if (toolId === 'recall_story') {
    const mode = readOptionalString(params, 'mode') ?? 'search';
    const query =
      readOptionalString(params, 'query') ?? readOptionalString(params, 'entryId') ?? '';
    const extraLines: string[] = [];
    let extraCount = 0;
    let isolatedAuthorSecretCount = 0;
    let filteredAdultCount = 0;
    let filteredFutureSpoilerCount = 0;
    let isolatedDualTrackCount = 0;
    let allowedChapterIds: readonly string[] | undefined;
    let itemIds: string[] = [];
    let baseMarkdown = '';

    const doc = readProjectYamlSafe(root);
    const projectId = resolveProjectIdSafe();

    if (mode === 'entries' || mode === 'entry' || mode === 'catalog') {
      const rawCards = Array.isArray(doc?.asset_cards) ? doc.asset_cards : [];
      const wantedTypes =
        readOptionalStringList(params, 'types') ??
        (readOptionalString(params, 'type') ? [readOptionalString(params, 'type')!] : undefined);
      const wantedIds = new Set(
        [
          ...(readOptionalStringList(params, 'ids') ?? []),
          ...(readOptionalString(params, 'entryId')
            ? [readOptionalString(params, 'entryId')!]
            : []),
        ].map((s) => s.toLowerCase()),
      );
      const queryLower = query.toLowerCase();
      let cardSchema: ReturnType<typeof readCardSchemaOptionalSync> | null = null;
      if (!allowAdult) {
        try {
          cardSchema = readCardSchemaOptionalSync(root);
        } catch {
          cardSchema = null;
        }
      }
      for (const rawCard of rawCards) {
        if (!rawCard || typeof rawCard !== 'object' || Array.isArray(rawCard)) continue;
        const rec = rawCard as Record<string, unknown>;
        if (
          !allowAdult &&
          isRestrictedJsonRecord(rec, { stripAuthorOnly: false, stripAdultOnly: true })
        ) {
          filteredAdultCount += 1;
          continue;
        }
        const safeCard = allowAdult
          ? rec
          : (stripAdultFieldsFromAssetCard(rec as never, cardSchema) as Record<
              string,
              unknown
            > | null);
        if (!safeCard) {
          filteredAdultCount += 1;
          continue;
        }
        const cardId = String(safeCard.id ?? '');
        const cardName = String(safeCard.name ?? cardId);
        const cardType = String(safeCard.type ?? 'card');
        if (wantedTypes && !wantedTypes.includes(cardType)) continue;
        if (
          wantedIds.size > 0 &&
          !wantedIds.has(cardId.toLowerCase()) &&
          !wantedIds.has(cardName.toLowerCase())
        )
          continue;
        const serialized = JSON.stringify(safeCard);
        if (
          queryLower &&
          !`${cardId} ${cardName} ${cardType} ${serialized}`.toLowerCase().includes(queryLower)
        )
          continue;
        if (!filterItemPov(cardName, serialized)) {
          isolatedAuthorSecretCount += 1;
          continue;
        }
        extraLines.push(
          mode === 'catalog'
            ? `- **[${cardType}] ${cardName}** (\`${cardId}\`)：${String(safeCard.summary ?? '').slice(0, 240)}`
            : `### [${cardType}] ${cardName} (\`${cardId}\`)\n${serialized.slice(0, 8000)}`,
        );
        itemIds.push(cardId || cardName);
        extraCount += 1;
        if (extraCount >= limit) break;
      }
    } else if (mode === 'relationship_graph' || mode === 'relations') {
      const relGraph = doc?.relationship_graph as
        | { nodes?: unknown[]; edges?: unknown[] }
        | undefined;
      if (relGraph && typeof relGraph === 'object') {
        const edges = Array.isArray(relGraph.edges) ? relGraph.edges : [];
        const queryLower = query.toLowerCase();
        for (const edge of edges) {
          if (!edge || typeof edge !== 'object') continue;
          const rec = edge as Record<string, unknown>;
          if (
            !allowAdult &&
            isRestrictedJsonRecord(rec, { stripAuthorOnly: false, stripAdultOnly: true })
          ) {
            filteredAdultCount += 1;
            continue;
          }
          const edgeStr = JSON.stringify(rec);
          if (queryLower && !edgeStr.toLowerCase().includes(queryLower)) continue;
          if (!filterItemPov('relationship_graph', edgeStr)) {
            isolatedAuthorSecretCount += 1;
            continue;
          }
          extraLines.push(
            `- **[关系边]** ${String(rec.source ?? rec.from ?? '?')} → ${String(rec.target ?? rec.to ?? '?')}（${String(rec.relation ?? rec.label ?? rec.type ?? '关联')}）：${String(rec.summary ?? rec.description ?? edgeStr.slice(0, 320))}`,
          );
          extraCount += 1;
          if (extraCount >= limit * 2) break;
        }
      }
      if (mode === 'relations' && projectId && query && isDbOpen()) {
        try {
          const relRes = searchRelations(projectId, query, { depth: 2, budget: limit });
          for (const item of relRes.hits ?? []) {
            const text = JSON.stringify(item);
            if (!filterItemPov(query, text)) {
              isolatedAuthorSecretCount += 1;
              continue;
            }
            extraLines.push(`- **[图谱邻接]** ${text.slice(0, 600)}`);
            extraCount += 1;
          }
        } catch {
          // Best-effort DB relation lookup
        }
      }
    } else if (mode === 'materials') {
      const docs = loadProjectDocuments(root);
      const queryLower = query.toLowerCase();
      for (const d of docs) {
        const combinedPreview = d.pages
          .slice(0, 3)
          .map((p) => p.text)
          .join('\n');
        if (
          queryLower &&
          !`${d.title} ${d.relPath} ${combinedPreview}`.toLowerCase().includes(queryLower)
        ) {
          continue;
        }
        extraLines.push(
          `- **[材料/${d.relPath}] ${d.title}**（\`${d.docId}\`，共 ${d.pages.length} 页）：${combinedPreview.replace(/\s+/g, ' ').slice(0, 600)}`,
        );
        itemIds.push(d.docId);
        extraCount += 1;
        if (extraCount >= limit) break;
      }
      // Also surface Scheme C research cache pool entries
      try {
        const cacheHits = query
          ? searchResearchCachePool({ projectPath: root, query, limit })
          : listResearchCacheEntries({ projectPath: root, limit }).map((e) => ({
              cacheKey: e.cacheKey,
              sourceKind: e.sourceKind,
              title: e.title,
              url: e.url,
              siteId: e.siteId,
              snippet: e.summary,
              charCount: e.charCount,
              fetchedAtMs: e.fetchedAtMs,
              promotedMaterialId: e.promotedMaterialId,
            }));
        for (const ch of cacheHits) {
          extraLines.push(
            `- **[考据缓存池/${ch.sourceKind}${ch.siteId ? `:${ch.siteId}` : ''}] ${ch.title}**（${ch.url}，${ch.charCount} 字，cacheKey=\`${ch.cacheKey}\`）：${ch.snippet}`,
          );
          itemIds.push(ch.cacheKey);
          extraCount += 1;
        }
      } catch {
        // Cache pool unavailable degrades cleanly
      }
    } else if (mode === 'chapter_archive') {
      const gate = createTemporalGate({
        allowedChapterIds: allowedIds,
        cutoffOrder,
        isolatedChapterIds: isolatedChapterIdSet,
      });
      if (projectId && isDbOpen()) {
        try {
          const archives = listChapterArchives(getDb(), {
            projectId,
            targetTrack: resolved.effectiveRatingTrack,
          });
          for (const arch of archives) {
            const epId = arch.chapterId;
            if (isolatedChapterIdSet.has(epId)) {
              isolatedDualTrackCount += 1;
              continue;
            }
            if (!allowAdult && restrictedAdultChapterIds.has(epId)) {
              filteredAdultCount += 1;
              continue;
            }
            if (!gate.isAllowedEpisode(epId)) {
              filteredFutureSpoilerCount += 1;
              continue;
            }
            const text = [arch.title, arch.summaryText, arch.authorNotes]
              .filter(Boolean)
              .join('\n');
            if (!filterItemPov(epId, text)) {
              isolatedAuthorSecretCount += 1;
              continue;
            }
            extraLines.push(`### 章研究档案：${epId}\n${text.slice(0, 12_000)}`);
            itemIds.push(`archive:${epId}`);
            extraCount += 1;
            if (extraCount >= limit) break;
          }
        } catch {
          // Chapter archive table unavailable degrades cleanly
        }
      }
    } else if (mode === 'mentions') {
      const gate = createTemporalGate({
        allowedChapterIds: allowedIds,
        cutoffOrder,
        isolatedChapterIds: isolatedChapterIdSet,
      });
      const needle = (readOptionalString(params, 'entityName') ?? query).toLowerCase();
      if (needle) {
        for (const ep of episodes) {
          if (isolatedChapterIdSet.has(ep.episodeId)) {
            isolatedDualTrackCount += 1;
            continue;
          }
          if (!allowAdult && restrictedAdultChapterIds.has(ep.episodeId)) {
            filteredAdultCount += 1;
            continue;
          }
          if (!gate.isAllowedEpisode(ep.episodeId)) {
            filteredFutureSpoilerCount += 1;
            continue;
          }
          const meta = chapterMetaById.get(ep.episodeId);
          const body = meta?.bodyText ?? '';
          const idx = body.toLowerCase().indexOf(needle);
          if (idx === -1) continue;
          const excerpt = body
            .slice(Math.max(0, idx - 80), Math.min(body.length, idx + 240))
            .replace(/\s+/g, ' ')
            .trim();
          if (!filterItemPov(ep.episodeId, excerpt)) {
            isolatedAuthorSecretCount += 1;
            continue;
          }
          extraLines.push(`- **[提及 ${ep.episodeId}]** ${excerpt}`);
          itemIds.push(`mention:${ep.episodeId}`);
          extraCount += 1;
          if (extraCount >= limit) break;
        }
      }
    } else {
      const ctx = await queryNovelTemporalContext({
        projectPath: root,
        query,
        asOfEpisodeId: req.asOfEpisodeId,
        povCharacterId: req.povCharacterId,
        limit,
        retrievalDeps: req.retrievalDeps,
        signal: req.signal,
        readContext: req.readContext,
        // validateReadContext was already verified inside resolveDeepInquiryScope
        nativeTurnReference: req.nativeTurnReference,
        allowAdult,
      });
      baseMarkdown = ctx.formattedContextMarkdown;
      allowedChapterIds = ctx.allowedChapterIds;
      itemIds = ctx.items.map((item) => item.entryId);
      extraCount += ctx.items.length;
      filteredFutureSpoilerCount += ctx.filteredFutureSpoilerCount;
      isolatedDualTrackCount += ctx.isolatedDualTrackCount ?? 0;
      isolatedAuthorSecretCount += ctx.isolatedAuthorSecretCount;
      filteredAdultCount += ctx.filteredAdultCount ?? 0;

      // Also recall matching Scheme C research cache entries on `search` / `expand`
      if (query) {
        try {
          const cacheHits = searchResearchCachePool({
            projectPath: root,
            query,
            limit: Math.min(8, limit),
          });
          for (const ch of cacheHits) {
            extraLines.push(
              `- **[考据缓存池/${ch.sourceKind}] ${ch.title}**（${ch.url}）：${ch.snippet}`,
            );
            itemIds.push(ch.cacheKey);
            extraCount += 1;
          }
        } catch {
          // ignore
        }
      }

      if (mode === 'memory') {
        const memoryPath = path.join(root, 'story-memory.yaml');
        if (existsSync(memoryPath)) {
          try {
            assertWithinProject(root, memoryPath);
            const rawMem = decodeFileToUtf8(readFileSync(memoryPath));
            if (filterItemPov('story-memory.yaml', rawMem)) {
              extraLines.push(`### story-memory.yaml（只读）\n${rawMem.slice(0, 24_000)}`);
              extraCount += 1;
            }
          } catch {
            // Ignore malformed story-memory.yaml
          }
        }
      }
    }

    const output = [baseMarkdown, ...extraLines].filter(Boolean).join('\n\n');
    return {
      ok: true,
      toolId,
      mode,
      title: `recall_story(${mode})`,
      output: output || '（当前视野下未命中公开剧情或设定片段）',
      itemsCount: extraCount,
      filteredFutureSpoilerCount,
      isolatedDualTrackCount,
      isolatedAuthorSecretCount,
      filteredAdultCount,
      readContextApplied: baseAudit,
      metadata: {
        ...(allowedChapterIds ? { allowedChapterIds } : {}),
        itemIds,
      },
    };
  }

  if (toolId === 'read_chapters') {
    const requestedSingle =
      readOptionalString(params, 'chapterId') ?? readOptionalString(params, 'episodeId');
    const requestedMany =
      readOptionalStringList(params, 'chapterIds') ?? readOptionalStringList(params, 'episodeIds');
    const mode =
      readOptionalString(params, 'mode') ??
      (requestedSingle || requestedMany ? 'full_text' : 'summaries');

    const gate = createTemporalGate({
      allowedChapterIds: allowedIds,
      cutoffOrder,
      isolatedChapterIds: isolatedChapterIdSet,
    });

    let filteredFutureSpoilerCount = 0;
    let isolatedDualTrackCount = 0;
    let isolatedAuthorSecretCount = 0;
    let filteredAdultCount = 0;
    const visibleEpisodes: DiscoveredEpisodeFile[] = [];

    for (const ep of episodes) {
      if (isolatedChapterIdSet.has(ep.episodeId)) {
        isolatedDualTrackCount += 1;
        continue;
      }
      const meta = chapterMetaById.get(ep.episodeId);
      if (!allowAdult && (restrictedAdultChapterIds.has(ep.episodeId) || meta?.isAdultOnly)) {
        filteredAdultCount += 1;
        continue;
      }
      if (!gate.isAllowedEpisode(ep.episodeId)) {
        filteredFutureSpoilerCount += 1;
        continue;
      }
      visibleEpisodes.push(ep);
    }

    const lines: string[] = [];
    let itemsCount = 0;
    if (mode === 'list') {
      for (const ep of visibleEpisodes) {
        lines.push(`- \`${ep.episodeId}\` (${ep.relPath})`);
      }
      itemsCount = visibleEpisodes.length;
    } else if (mode === 'full_text') {
      const wantedIds = Array.from(
        new Set([...(requestedMany ?? []), ...(requestedSingle ? [requestedSingle] : [])]),
      );
      const visibleMap = new Map(visibleEpisodes.map((ep) => [ep.episodeId.toLowerCase(), ep]));
      const episodeMap = new Map(episodes.map((ep) => [ep.episodeId.toLowerCase(), ep]));
      const offsetChar =
        typeof params.offsetChar === 'number' &&
        Number.isFinite(params.offsetChar) &&
        params.offsetChar >= 0
          ? Math.floor(params.offsetChar)
          : 0;
      const limitChar =
        typeof params.limitChar === 'number' &&
        Number.isFinite(params.limitChar) &&
        params.limitChar > 0
          ? Math.min(120_000, Math.floor(params.limitChar))
          : 32_000;

      const targets =
        wantedIds.length > 0
          ? wantedIds.slice(0, 24)
          : visibleEpisodes.slice(-8).map((ep) => ep.episodeId);
      for (const targetId of targets) {
        const key = targetId.toLowerCase();
        const visibleEp = visibleMap.get(key);
        if (!visibleEp) {
          const existsEp = episodeMap.get(key);
          if (existsEp) {
            if (isolatedChapterIdSet.has(existsEp.episodeId)) {
              isolatedDualTrackCount += 1;
              lines.push(`- [双轨隔离拦截] \`${targetId}\` 属隔离线/内部解限正文，禁止原文透出`);
            } else if (!allowAdult && restrictedAdultChapterIds.has(existsEp.episodeId)) {
              filteredAdultCount += 1;
              lines.push(`- [分级隔离拦截] \`${targetId}\` 为受限成人章节，当前未授权读取`);
            } else {
              filteredFutureSpoilerCount += 1;
              lines.push(`- [H-gate 拦截] \`${targetId}\` 超出当前时态截止边界`);
            }
          }
          continue;
        }
        try {
          assertWithinProject(root, visibleEp.fullPath);
          const raw = readFileSync(visibleEp.fullPath, 'utf8');
          const { body, isAdultOnly } = parseChapterFrontmatterMeta(raw);
          if (!allowAdult && isAdultOnly) {
            filteredAdultCount += 1;
            continue;
          }
          if (!filterItemPov(visibleEp.episodeId, body)) {
            isolatedAuthorSecretCount += 1;
            lines.push(`- [NWM POV 隔离] \`${visibleEp.episodeId}\` 含当前视角不可见的秘密段落`);
            continue;
          }
          lines.push(
            `### ${visibleEp.episodeId}\n${body.slice(offsetChar, offsetChar + limitChar).trim()}`,
          );
          itemsCount += 1;
        } catch {
          // Skip unreadable chapter file
        }
      }
    } else {
      const worldCtx = queryDeepInquiryWorldStateContext(root, {
        ...(allowedIds !== undefined ? { allowedChapterIds: allowedIds } : {}),
        ...(cutoffOrder !== undefined ? { cutoffOrder } : {}),
        isolatedChapterIds: isolatedChapterIdSet,
        ...(storyTimeCeiling !== undefined ? { storyTimeCeiling } : {}),
        ...(skipUnboundedWorldSnapshot ? { skipUnboundedWorldSnapshot: true } : {}),
        maxSubjects: 0,
        maxSummaries: limit,
      });
      for (const item of worldCtx.items) {
        if (!filterItemPov(item.title, item.excerpt)) {
          isolatedAuthorSecretCount += 1;
          continue;
        }
        lines.push(`- **${item.title}**：${item.excerpt}`);
        itemsCount += 1;
      }
      if (itemsCount === 0) {
        for (const ep of visibleEpisodes.slice(-limit)) {
          const meta = chapterMetaById.get(ep.episodeId);
          const preview = (meta?.bodyText ?? '').replace(/\s+/g, ' ').slice(0, 180).trim();
          if (preview && filterItemPov(ep.episodeId, preview)) {
            lines.push(`- **${ep.episodeId}**：${preview}`);
            itemsCount += 1;
          }
        }
      }
    }

    for (const bridgeFact of dualTrackResolution.sanitizedBridgeFacts) {
      lines.push(`- [双轨脱敏桥接] ${bridgeFact}`);
    }

    return {
      ok: true,
      toolId,
      mode,
      title: `read_chapters(${mode})`,
      output: lines.join('\n') || '（当前 H 边界与分级下暂无可见章节）',
      itemsCount,
      filteredFutureSpoilerCount,
      isolatedDualTrackCount,
      isolatedAuthorSecretCount,
      filteredAdultCount,
      readContextApplied: baseAudit,
      metadata: {
        visibleEpisodeIds: visibleEpisodes.map((ep) => ep.episodeId),
      },
    };
  }

  if (toolId === 'inspect_world') {
    const mode = readOptionalString(params, 'mode') ?? 'bundle';
    const doc = readProjectYamlSafe(root);
    const projectId = resolveProjectIdSafe();
    let isolatedAuthorSecretCount = 0;
    let filteredFutureSpoilerCount = 0;
    const filteredItems: NovelEvidenceItem[] = [];
    const filteredLines: string[] = [];

    const wantsBaseWorld =
      mode === 'bundle' ||
      mode === 'slice' ||
      mode === 'state' ||
      mode === 'snapshot' ||
      mode === 'refs' ||
      mode === 'impacts';
    if (wantsBaseWorld) {
      const worldCtx = queryDeepInquiryWorldStateContext(root, {
        ...(allowedIds !== undefined ? { allowedChapterIds: allowedIds } : {}),
        ...(cutoffOrder !== undefined ? { cutoffOrder } : {}),
        isolatedChapterIds: isolatedChapterIdSet,
        ...(storyTimeCeiling !== undefined ? { storyTimeCeiling } : {}),
        ...(skipUnboundedWorldSnapshot ? { skipUnboundedWorldSnapshot: true } : {}),
        maxSubjects: limit,
        maxSummaries: limit,
      });
      worldCtx.items.forEach((item, idx) => {
        if (!filterItemPov(item.title, item.excerpt)) {
          isolatedAuthorSecretCount += 1;
          return;
        }
        filteredItems.push(item);
        if (worldCtx.lines[idx]) filteredLines.push(worldCtx.lines[idx]!);
      });
    }

    if (mode === 'writing_rules' || mode === 'bundle') {
      const rulesSummary = compileDialogueAndInquiryRulesSummary(root, {
        episodeId: effectiveAsOfEpisodeId,
      });
      if (rulesSummary) {
        filteredLines.push(`### 写作规则与世界宪法（writing_rules）\n${rulesSummary}`);
        filteredItems.push({
          entryId: 'world:writing_rules',
          title: 'writing_rules',
          sourceKind: 'writing_rules',
          domain: 'public_canon',
          visibleToPov: true,
          excerpt: rulesSummary.slice(0, 600),
        });
      }
      if (mode === 'writing_rules') {
        try {
          const rawRules = loadProjectWritingRulesSync(root);
          const styleMd = readProjectStyleMarkdownSync(root);
          const overrides = loadChapterRuleOverridesMapSync(root);
          if (rawRules && Object.keys(rawRules).length > 0) {
            const text = JSON.stringify(rawRules);
            if (filterItemPov('writing-rules.json', text)) {
              filteredLines.push(`- **[writing-rules.json]** ${text.slice(0, 4000)}`);
            }
          }
          if (styleMd?.trim() && filterItemPov('style.md', styleMd)) {
            filteredLines.push(`- **[style.md]** ${styleMd.trim().slice(0, 4000)}`);
          }
          if (overrides && Object.keys(overrides).length > 0) {
            filteredLines.push(
              `- **[chapter_rule_overrides]** 共 ${Object.keys(overrides).length} 条章节级规则覆写`,
            );
          }
        } catch {
          // Best-effort writing rules detail
        }
        const worldConst = doc?.world_constitution ?? doc?.world_guardrails;
        if (worldConst) {
          const text = typeof worldConst === 'string' ? worldConst : JSON.stringify(worldConst);
          if (filterItemPov('world_constitution', text)) {
            filteredLines.push(`- **[world_constitution]** ${text.slice(0, 4000)}`);
            filteredItems.push({
              entryId: 'world:constitution',
              title: 'world_constitution',
              sourceKind: 'writing_rules',
              domain: 'public_canon',
              visibleToPov: true,
              excerpt: text.slice(0, 400),
            });
          }
        }
      }
    }

    if ((mode === 'world_sim' || mode === 'bundle') && projectId && isDbOpen()) {
      try {
        const actorClocks = listActorAgendaClocks(projectId);
        const factionClocks = listFactionWorldClocks(projectId);
        const ripples = listCausalRipples(projectId);
        const patches = listWorldSimPatches(projectId, { limit: Math.min(20, limit) });
        for (const clk of actorClocks.slice(0, limit)) {
          const text = `${clk.actorName}（${clk.tier}级）：${clk.agendaTitle}｜公开立场：${clk.publicStance}`;
          if (!filterItemPov(clk.actorName, text)) {
            isolatedAuthorSecretCount += 1;
            continue;
          }
          filteredLines.push(`- **[world_sim:actor_clock]** ${text}`);
          filteredItems.push({
            entryId: `world_sim:actor:${clk.clockId}`,
            title: clk.actorName,
            sourceKind: 'world_sim',
            domain: 'public_canon',
            visibleToPov: true,
            excerpt: text,
          });
        }
        for (const fc of factionClocks.slice(0, limit)) {
          const text = `${fc.title}（${fc.segmentsFilled}/${fc.segmentsTotal}｜${fc.stageLabel}）：${fc.nextStageEffectSummary ?? ''}`;
          if (!filterItemPov(fc.title, text)) {
            isolatedAuthorSecretCount += 1;
            continue;
          }
          filteredLines.push(`- **[world_sim:faction_clock]** ${text}`);
          filteredItems.push({
            entryId: `world_sim:faction:${fc.clockId}`,
            title: fc.title,
            sourceKind: 'world_sim',
            domain: 'public_canon',
            visibleToPov: true,
            excerpt: text,
          });
        }
        for (const r of ripples.slice(0, limit)) {
          const text = `[${r.channelKind}] ${r.originEventSummary}`;
          if (!filterItemPov('causal_ripple', text)) {
            isolatedAuthorSecretCount += 1;
            continue;
          }
          filteredLines.push(`- **[world_sim:ripple]** ${text}`);
          filteredItems.push({
            entryId: `world_sim:ripple:${r.rippleId}`,
            title: 'causal_ripple',
            sourceKind: 'world_sim',
            domain: 'public_canon',
            visibleToPov: true,
            excerpt: text,
          });
        }
        if (mode === 'world_sim' && patches.length > 0) {
          for (const p of patches.slice(0, limit)) {
            const text = JSON.stringify(p);
            if (!filterItemPov('world_sim_patch', text)) {
              isolatedAuthorSecretCount += 1;
              continue;
            }
            filteredLines.push(`- **[world_sim:patch]** ${text.slice(0, 400)}`);
            filteredItems.push({
              entryId: `world_sim:patch:${p.simPatchId ?? filteredItems.length}`,
              title: 'world_sim_patch',
              sourceKind: 'world_sim',
              domain: 'public_canon',
              visibleToPov: true,
              excerpt: text.slice(0, 300),
            });
          }
        }
      } catch {
        // World sim tables absent in isolated tests degrade cleanly.
      }
    }

    if (
      mode === 'cognition' ||
      mode === 'cognition_graph' ||
      mode === 'info_release' ||
      mode === 'bundle'
    ) {
      const gate = createTemporalGate({
        allowedChapterIds: allowedIds,
        cutoffOrder,
        isolatedChapterIds: isolatedChapterIdSet,
      });
      const infoReleaseRaw =
        doc?.info_release_plan ?? doc?.info_release_map ?? doc?.information_release;
      if (
        infoReleaseRaw &&
        (mode === 'info_release' ||
          mode === 'cognition' ||
          mode === 'cognition_graph' ||
          mode === 'bundle')
      ) {
        const entries = Array.isArray(infoReleaseRaw)
          ? infoReleaseRaw
          : typeof infoReleaseRaw === 'object' &&
              Array.isArray((infoReleaseRaw as { items?: unknown[] }).items)
            ? (infoReleaseRaw as { items: unknown[] }).items
            : typeof infoReleaseRaw === 'object' &&
                Array.isArray((infoReleaseRaw as { releases?: unknown[] }).releases)
              ? (infoReleaseRaw as { releases: unknown[] }).releases
              : [infoReleaseRaw];
        for (const rawEntry of entries.slice(0, limit * 2)) {
          if (!rawEntry || typeof rawEntry !== 'object') continue;
          const rec = rawEntry as Record<string, unknown>;
          const epId =
            readOptionalString(rec, 'episodeId') ??
            readOptionalString(rec, 'revealEpisodeId') ??
            readOptionalString(rec, 'episode_id');
          if (epId && gate.hasGate && !gate.isAllowedEpisode(epId)) {
            filteredFutureSpoilerCount += 1;
            continue;
          }
          const text = JSON.stringify(rec);
          if (!filterItemPov(epId ?? 'info_release', text)) {
            isolatedAuthorSecretCount += 1;
            continue;
          }
          filteredLines.push(`- **[info_release${epId ? ` ${epId}` : ''}]** ${text.slice(0, 600)}`);
          filteredItems.push({
            entryId: `world:info_release:${filteredItems.length}`,
            title: `info_release:${epId ?? 'general'}`,
            sourceKind: 'info_release',
            domain: 'public_canon',
            visibleToPov: true,
            excerpt: text.slice(0, 400),
          });
        }
      }
      if ((mode === 'cognition' || mode === 'cognition_graph') && doc?.cognition_graph) {
        const text = JSON.stringify(doc.cognition_graph);
        if (filterItemPov('cognition_graph', text)) {
          filteredLines.push(`- **[cognition_graph]** ${text.slice(0, 6000)}`);
          filteredItems.push({
            entryId: 'world:cognition_graph',
            title: 'cognition_graph',
            sourceKind: 'cognition_graph',
            domain: 'public_canon',
            visibleToPov: true,
            excerpt: text.slice(0, 400),
          });
        } else {
          isolatedAuthorSecretCount += 1;
        }
      }
    }

    // Custom world tables (`query_world_tables` integrated transparently in `bundle` / `tables`)
    if ((mode === 'bundle' || mode === 'tables') && projectId && isDbOpen()) {
      try {
        const tables = listCustomWorldTables(projectId);
        for (const summary of tables.slice(0, limit)) {
          const full = getCustomWorldTable(projectId, summary.tableId);
          const rendered = full ? JSON.stringify(full) : JSON.stringify(summary);
          const tableName = summary.def.name;
          if (!filterItemPov(tableName, rendered)) {
            isolatedAuthorSecretCount += 1;
            continue;
          }
          filteredLines.push(
            `- **[custom_world_table:${summary.tableId}] ${tableName}**：${rendered.slice(0, 1200)}`,
          );
          filteredItems.push({
            entryId: `world_table:${summary.tableId}`,
            title: tableName,
            sourceKind: 'world_table',
            domain: 'public_canon',
            visibleToPov: true,
            excerpt: rendered.slice(0, 400),
          });
        }
      } catch {
        // Ignore when custom tables DB is absent
      }
    }

    return {
      ok: true,
      toolId,
      mode,
      title: `inspect_world(${mode})`,
      output: filteredLines.join('\n') || '（当前视野下暂无物化世界切片/摘要）',
      itemsCount: filteredItems.length,
      filteredFutureSpoilerCount,
      isolatedDualTrackCount: isolatedChapterIdSet.size,
      isolatedAuthorSecretCount,
      filteredAdultCount: 0,
      readContextApplied: baseAudit,
      metadata: {
        itemIds: filteredItems.map((i) => i.entryId),
        skipUnboundedWorldSnapshot,
      },
    };
  }

  if (toolId === 'inspect_plot') {
    const mode = readOptionalString(params, 'mode') ?? 'bundle';
    const doc = readProjectYamlSafe(root);
    const projectId = resolveProjectIdSafe();
    const wantsCurves =
      mode === 'bundle' ||
      mode === 'emotion_curve' ||
      mode === 'growth_curve' ||
      mode === 'pacing_curve';
    const curvesCtx = wantsCurves
      ? queryDeepInquiryCurvesContext(root, {
          ...(effectivePovCharacterId ? { povCharacterId: effectivePovCharacterId } : {}),
          ...(allowedIds !== undefined ? { allowedChapterIds: allowedIds } : {}),
          ...(cutoffOrder !== undefined ? { cutoffOrder } : {}),
          isolatedChapterIds: isolatedChapterIdSet,
          maxItems: limit,
        })
      : { items: [], lines: [], isolatedCount: 0 };
    const gate = createTemporalGate({
      allowedChapterIds: allowedIds,
      cutoffOrder,
      isolatedChapterIds: isolatedChapterIdSet,
    });
    const plotLines: string[] = [];
    let filteredFutureSpoilerCount = 0;
    let isolatedAuthorSecretCount = curvesCtx.isolatedCount;
    let itemsCount = 0;

    if (doc) {
      if (mode === 'overview' || mode === 'bundle') {
        const brief = doc.creative_brief;
        if (brief && typeof brief === 'object' && !Array.isArray(brief)) {
          const text = JSON.stringify(brief);
          if (filterItemPov('creative_brief', text)) {
            plotLines.push(`- **[overview/creative_brief]** ${text.slice(0, 3200)}`);
            itemsCount += 1;
          } else {
            isolatedAuthorSecretCount += 1;
          }
        }
      }

      if (mode === 'outline' || mode === 'bundle') {
        const outline = doc.outline_v2 ?? doc.outline;
        if (outline && typeof outline === 'object' && !Array.isArray(outline)) {
          const outlineObj = outline as Record<string, unknown>;
          const mainGoal = typeof outlineObj.main_goal === 'string' ? outlineObj.main_goal : '';
          const conflict =
            typeof outlineObj.central_conflict === 'string' ? outlineObj.central_conflict : '';
          const outlineText =
            `${mainGoal} ${conflict}`.trim() || JSON.stringify(outlineObj).slice(0, 2000);
          if (outlineText) {
            if (filterItemPov('主大纲', outlineText)) {
              plotLines.push(`- **[outline]** ${outlineText.slice(0, 2400)}`);
              itemsCount += 1;
            } else {
              isolatedAuthorSecretCount += 1;
            }
          }
        }
      }

      if ((mode === 'episodes' || mode === 'bundle') && Array.isArray(doc.episode_outlines)) {
        for (const rawEp of doc.episode_outlines) {
          if (!rawEp || typeof rawEp !== 'object') continue;
          const rec = rawEp as Record<string, unknown>;
          const epId =
            readOptionalString(rec, 'id') ??
            readOptionalString(rec, 'episodeId') ??
            readOptionalString(rec, 'chapter_id');
          if (epId && !gate.isAllowedEpisode(epId)) {
            filteredFutureSpoilerCount += 1;
            continue;
          }
          const summary =
            readOptionalString(rec, 'summary') ??
            readOptionalString(rec, 'core_event') ??
            readOptionalString(rec, 'title') ??
            '';
          if (summary && !filterItemPov(epId ?? '集纲', summary)) {
            isolatedAuthorSecretCount += 1;
            continue;
          }
          if (epId || summary) {
            plotLines.push(`- **[episode_outline ${epId ?? '?'}]** ${summary.slice(0, 800)}`);
            itemsCount += 1;
          }
        }
      }

      if (
        (mode === 'scene_graph' || mode === 'bundle') &&
        doc.scene_graph &&
        typeof doc.scene_graph === 'object' &&
        !Array.isArray(doc.scene_graph)
      ) {
        const scenes =
          (doc.scene_graph as Record<string, unknown>).scenes ??
          (doc.scene_graph as Record<string, unknown>).nodes;
        if (Array.isArray(scenes)) {
          for (const rawScene of scenes) {
            if (!rawScene || typeof rawScene !== 'object') continue;
            const s = rawScene as Record<string, unknown>;
            const epId = readOptionalString(s, 'episodeId') ?? readOptionalString(s, 'episode_id');
            if (gate.hasGate && (!epId || !gate.isAllowedEpisode(epId))) {
              filteredFutureSpoilerCount += 1;
              continue;
            }
            const title = readOptionalString(s, 'title') ?? readOptionalString(s, 'summary') ?? '';
            if (title && !filterItemPov(epId ?? 'scene', title)) {
              isolatedAuthorSecretCount += 1;
              continue;
            }
            if (title) {
              plotLines.push(`- **[scene ${epId ?? 'unlinked'}]** ${title.slice(0, 600)}`);
              itemsCount += 1;
            }
          }
        }
      }

      if ((mode === 'decisions' || mode === 'bundle') && Array.isArray(doc.story_decisions)) {
        for (const rawDec of doc.story_decisions) {
          if (!rawDec || typeof rawDec !== 'object') continue;
          const text = JSON.stringify(rawDec);
          if (!filterItemPov('story_decision', text)) {
            isolatedAuthorSecretCount += 1;
            continue;
          }
          plotLines.push(`- **[story_decision]** ${text.slice(0, 800)}`);
          itemsCount += 1;
        }
      }

      if ((mode === 'promise' || mode === 'bundle') && doc.promise_registry) {
        const reg = doc.promise_registry as Record<string, unknown>;
        const promises = Array.isArray(reg)
          ? reg
          : [
              ...(Array.isArray(reg.promises) ? reg.promises : []),
              ...(Array.isArray(reg.beats) ? reg.beats : []),
              ...(Array.isArray(reg.arrangements) ? reg.arrangements : []),
            ];
        for (const p of promises) {
          if (!p || typeof p !== 'object') continue;
          const rec = p as Record<string, unknown>;
          const epId =
            readOptionalString(rec, 'episodeId') ?? readOptionalString(rec, 'plantedEpisodeId');
          if (epId && gate.hasGate && !gate.isAllowedEpisode(epId)) {
            filteredFutureSpoilerCount += 1;
            continue;
          }
          const text = JSON.stringify(rec);
          if (!filterItemPov('promise', text)) {
            isolatedAuthorSecretCount += 1;
            continue;
          }
          plotLines.push(`- **[promise]** ${text.slice(0, 600)}`);
          itemsCount += 1;
        }
      }

      if ((mode === 'arc' || mode === 'arc_summary' || mode === 'bundle') && doc.arc_registry) {
        const arcs = Array.isArray(doc.arc_registry) ? doc.arc_registry : [doc.arc_registry];
        for (const a of arcs) {
          if (!a || typeof a !== 'object') continue;
          const text = JSON.stringify(a);
          if (!filterItemPov('arc_registry', text)) {
            isolatedAuthorSecretCount += 1;
            continue;
          }
          plotLines.push(`- **[arc_registry]** ${text.slice(0, 800)}`);
          itemsCount += 1;
        }
      }
    }

    if (
      (mode === 'arc' || mode === 'arc_summary' || mode === 'bundle') &&
      projectId &&
      isDbOpen()
    ) {
      try {
        const arcSummaries = listLatestArcSummaries(projectId);
        for (const arcSum of arcSummaries.slice(0, limit)) {
          const text = JSON.stringify(arcSum);
          if (!filterItemPov(arcSum.arcRef ?? 'arc_summary', text)) {
            isolatedAuthorSecretCount += 1;
            continue;
          }
          plotLines.push(`- **[arc_summary ${arcSum.arcRef ?? ''}]** ${text.slice(0, 1000)}`);
          itemsCount += 1;
        }
      } catch {
        // Uninitialized arc summary table degrades cleanly.
      }
    }

    if ((mode === 'feedback_ledger' || mode === 'bundle') && projectId && isDbOpen()) {
      try {
        const candidateEpisodeIds = Array.from(
          new Set([
            ...(readOptionalString(params, 'episodeId')
              ? [readOptionalString(params, 'episodeId')!]
              : []),
            ...(effectiveAsOfEpisodeId ? [effectiveAsOfEpisodeId] : []),
            ...episodes
              .filter((ep) => gate.isAllowedEpisode(ep.episodeId))
              .slice(-4)
              .map((ep) => ep.episodeId),
          ]),
        );
        for (const epId of candidateEpisodeIds) {
          const row = readFeedbackLedger(projectId, epId, 'review.latest');
          if (!row) continue;
          const text = JSON.stringify(row);
          if (!filterItemPov(`feedback_ledger:${epId}`, text)) {
            isolatedAuthorSecretCount += 1;
            continue;
          }
          plotLines.push(`- **[feedback_ledger ${epId}]** ${text.slice(0, 1000)}`);
          itemsCount += 1;
          if (itemsCount >= limit * 2) break;
        }
      } catch {
        // Uninitialized feedback ledger degrades cleanly.
      }
    }

    for (const [idx, item] of curvesCtx.items.entries()) {
      if (mode === 'emotion_curve' && !item.entryId.includes('emotion')) continue;
      if (mode === 'growth_curve' && !item.entryId.includes('growth')) continue;
      if (mode === 'pacing_curve' && !item.entryId.includes('pacing')) continue;
      if (!filterItemPov(item.title, item.excerpt)) {
        isolatedAuthorSecretCount += 1;
        continue;
      }
      if (curvesCtx.lines[idx]) {
        plotLines.push(curvesCtx.lines[idx]!);
        itemsCount += 1;
      }
    }

    return {
      ok: true,
      toolId,
      mode,
      title: `inspect_plot(${mode})`,
      output: plotLines.join('\n') || '（当前 H 边界下暂无可用大纲/场图/三曲线/伏笔/决策条目）',
      itemsCount,
      filteredFutureSpoilerCount,
      isolatedDualTrackCount: isolatedChapterIdSet.size,
      isolatedAuthorSecretCount,
      filteredAdultCount: 0,
      readContextApplied: baseAudit,
      metadata: { hasProjectYaml: Boolean(doc) },
    };
  }

  if (toolId === 'inspect_atlas') {
    const mode = readOptionalString(params, 'mode') ?? 'read';
    const atlasGate = createTemporalGate({
      allowedChapterIds: allowedIds,
      cutoffOrder,
      isolatedChapterIds: isolatedChapterIdSet,
    });
    const isAtlasEpisodeUnlocked = (epId: string): boolean => {
      if (resolved.hUnavailable) return false;
      if (atlasGate.hasGate) return atlasGate.isAllowedEpisode(epId);
      // Fail-closed: without an explicit H horizon, unrevealed secret passages are NOT unlocked by episode ID alone.
      return false;
    };
    const temporaryBlockedConnectionIds =
      readOptionalStringList(params, 'temporaryBlockedConnectionIds') ??
      readOptionalStringList(params, 'blockedConnectionIds') ??
      [];
    const rawSpeedProfile = params.speedProfile ?? params.travelMode;
    const speedProfile: TravelSpeedProfile | string | undefined =
      typeof rawSpeedProfile === 'string' && rawSpeedProfile.trim()
        ? rawSpeedProfile.trim()
        : rawSpeedProfile && typeof rawSpeedProfile === 'object' && !Array.isArray(rawSpeedProfile)
          ? (rawSpeedProfile as TravelSpeedProfile)
          : undefined;
    const rawConditionFacts =
      params.conditionFacts &&
      typeof params.conditionFacts === 'object' &&
      !Array.isArray(params.conditionFacts)
        ? (params.conditionFacts as Record<string, JsonValue>)
        : undefined;
    const domainId = readOptionalString(params, 'domainId');
    const scopedObjectIds = readOptionalStringList(params, 'objectIds');

    const topoScope: TopologyVisibilityScope = {
      viewpointMode: restrictToPublicCanonOnly || !effectivePovCharacterId ? 'reader' : 'character',
      ...(effectivePovCharacterId ? { viewpointCharacterId: effectivePovCharacterId } : {}),
      ...(povAliases.length > 0 ? { viewpointAliases: povAliases } : {}),
      ...(effectiveAsOfEpisodeId ? { horizonEpisodeId: effectiveAsOfEpisodeId } : {}),
      isEpisodeUnlocked: isAtlasEpisodeUnlocked,
      ...(storyTimeCeiling !== undefined ? { storyTimeCeiling } : {}),
      ...(temporaryBlockedConnectionIds.length > 0
        ? { blockedConnectionIds: temporaryBlockedConnectionIds }
        : {}),
      ...(domainId ? { domainId } : {}),
      ...(scopedObjectIds?.length ? { objectIds: scopedObjectIds } : {}),
      ...(speedProfile !== undefined ? { speedProfile } : {}),
      ...(rawConditionFacts ? { conditionContext: { facts: rawConditionFacts } } : {}),
      ensureLegacyFiniteRoute: true,
    };

    const resolveVisibleObjectId = (
      ws: AtlasWorkspace,
      ref: string | undefined,
    ): string | undefined => {
      const clean = ref?.trim();
      if (!clean) return undefined;
      if (Object.hasOwn(ws.objects, clean)) return clean;
      const lower = clean.toLowerCase();
      const matched = Object.values(ws.objects).find((o) => o.title.trim().toLowerCase() === lower);
      return matched?.objectId;
    };

    if (mode === 'route_sim' || mode === 'chokepoints' || mode === 'envelopment_radar') {
      let rawWs: AtlasWorkspace | null = null;
      try {
        rawWs = loadDeepInquiryAtlasWorkspace(root);
      } catch {
        rawWs = null;
      }
      if (!rawWs) {
        return {
          ok: true,
          toolId,
          mode,
          title: `inspect_atlas(${mode})`,
          output: '（当前项目未初始化地图图谱 maps/atlas.json，无法执行拓扑推演）',
          itemsCount: 0,
          filteredFutureSpoilerCount: 0,
          isolatedDualTrackCount: 0,
          isolatedAuthorSecretCount: 0,
          filteredAdultCount: 0,
          readContextApplied: baseAudit,
          metadata: { hasAtlas: false },
        };
      }

      const inquiryWs = maskUnrevealedRumoredAtlasWorkspaceForInquiry(rawWs, {
        ...(effectivePovCharacterId ? { povCharacterId: effectivePovCharacterId } : {}),
        ...(povAliases.length > 0 ? { povAliases } : {}),
        restrictToPublicCanonOnly,
        ...(effectiveAsOfEpisodeId ? { horizonEpisodeId: effectiveAsOfEpisodeId } : {}),
        isEpisodeUnlocked: isAtlasEpisodeUnlocked,
      });

      if (mode === 'chokepoints') {
        const analysis = analyzeAtlasTopologyChokepoints(inquiryWs, topoScope);
        return {
          ok: true,
          toolId,
          mode,
          title: `inspect_atlas(${mode})`,
          output: analysis.summaryMarkdown,
          itemsCount: analysis.articulationPoints.length + analysis.bridges.length,
          filteredFutureSpoilerCount: analysis.excludedByQualificationCount,
          isolatedDualTrackCount: 0,
          isolatedAuthorSecretCount:
            analysis.hiddenSecretObjectCount + analysis.hiddenSecretConnectionCount,
          filteredAdultCount: 0,
          readContextApplied: baseAudit,
          metadata: {
            hasAtlas: true,
            status: analysis.status,
            visibleObjectCount: analysis.visibleObjectCount,
            visibleConnectionCount: analysis.visibleConnectionCount,
            connectedComponentCount: analysis.connectedComponentCount,
            blockedConnectionCount: analysis.blockedConnectionCount,
            articulationPoints: analysis.articulationPoints,
            bridges: analysis.bridges,
          },
        };
      }

      if (mode === 'route_sim') {
        const filtered = filterAtlasWorkspaceForTopology(inquiryWs, {
          ...topoScope,
          // Keep teleport edges available to computeCalibratedTravelRoute so speedProfile governs them accurately
          speedProfile: undefined,
          allowTeleport: true,
        });
        const visibleWs = filtered.workspace;
        const rawFrom =
          readOptionalString(params, 'fromObjectId') ??
          readOptionalString(params, 'from') ??
          readOptionalString(params, 'fromTitle');
        const rawTo =
          readOptionalString(params, 'toObjectId') ??
          readOptionalString(params, 'to') ??
          readOptionalString(params, 'toTitle');
        const fromObjectId = resolveVisibleObjectId(visibleWs, rawFrom);
        const toObjectId = resolveVisibleObjectId(visibleWs, rawTo);
        const isolatedSecrets =
          filtered.hiddenSecretObjectCount + filtered.hiddenSecretConnectionCount;

        if (!fromObjectId || !toObjectId) {
          return {
            ok: true,
            toolId,
            mode,
            title: `inspect_atlas(${mode})`,
            output: '（沙盘行军推演需要当前视角可见的起点与终点：fromObjectId / toObjectId）',
            itemsCount: 0,
            filteredFutureSpoilerCount: filtered.excludedByQualificationCount,
            isolatedDualTrackCount: 0,
            isolatedAuthorSecretCount: isolatedSecrets,
            filteredAdultCount: 0,
            readContextApplied: baseAudit,
            metadata: {
              hasAtlas: true,
              missingEndpoint: true,
              temporaryBlockedConnectionIds,
            },
          };
        }

        const route = computeCalibratedTravelRoute(visibleWs, {
          fromObjectId,
          toObjectId,
          speedProfile,
          blockedConnectionIds: temporaryBlockedConnectionIds,
          ...(rawConditionFacts ? { context: { facts: rawConditionFacts } } : {}),
          ensureLegacyFiniteRoute: true,
        });
        const titleOf = (id: string) => visibleWs.objects[id]?.title ?? id;
        const pathLabels = route.objectIds.map(titleOf).join(' → ');
        const lines: string[] = [
          `沙盘行军推演（${route.profileLabel}）：「${titleOf(fromObjectId)}」→「${titleOf(toObjectId)}」`,
          `- 可达性：${route.reachable}｜耗时判定：${route.durationQualification}｜摘要：${route.summaryText}`,
        ];
        if (route.objectIds.length > 0) {
          lines.push(`- 推荐路线（${route.hops} 跳）：${pathLabels}`);
        }
        if (route.durationQualification === 'resolved' && route.estimatedHours !== undefined) {
          lines.push(
            `- 预计耗时：${formatTravelDurationHours(route.estimatedHours)}（${route.estimatedHours.toFixed(2)}h）`,
          );
        }
        if (temporaryBlockedConnectionIds.length > 0) {
          lines.push(`- 沙盘临时封锁通道：${temporaryBlockedConnectionIds.length} 条`);
        }
        if (isolatedSecrets > 0) {
          lines.push(
            `- 视角迷雾隔离：已屏蔽 ${filtered.hiddenSecretObjectCount} 处隐藏地标与 ${filtered.hiddenSecretConnectionCount} 条未揭晓密道`,
          );
        }
        return {
          ok: true,
          toolId,
          mode,
          title: `inspect_atlas(${mode})`,
          output: lines.join('\n'),
          itemsCount: route.reachable === 'true' ? Math.max(1, route.objectIds.length) : 0,
          filteredFutureSpoilerCount: filtered.excludedByQualificationCount,
          isolatedDualTrackCount: 0,
          isolatedAuthorSecretCount: isolatedSecrets,
          filteredAdultCount: 0,
          readContextApplied: baseAudit,
          metadata: {
            hasAtlas: true,
            fromObjectId,
            toObjectId,
            temporaryBlockedConnectionIds,
            route,
          },
        };
      }

      // mode === 'envelopment_radar'
      const previewFiltered = filterAtlasWorkspaceForTopology(inquiryWs, {
        ...topoScope,
        speedProfile: undefined,
        allowTeleport: true,
      });
      const visibleWs = previewFiltered.workspace;
      const parseActor = (
        raw: unknown,
        fallbackId: string,
        fallbackSpeed?: TravelSpeedProfile | string,
      ): EnvelopmentActorInput | null => {
        if (typeof raw === 'string') {
          const resolvedId = resolveVisibleObjectId(visibleWs, raw);
          return resolvedId
            ? {
                actorId: fallbackId,
                startObjectId: resolvedId,
                ...(fallbackSpeed !== undefined ? { speedProfile: fallbackSpeed } : {}),
              }
            : null;
        }
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
        const rec = raw as Record<string, unknown>;
        const startRef =
          readOptionalString(rec, 'startObjectId') ??
          readOptionalString(rec, 'objectId') ??
          readOptionalString(rec, 'location');
        const resolvedId = resolveVisibleObjectId(visibleWs, startRef);
        if (!resolvedId) return null;
        const actorId =
          readOptionalString(rec, 'actorId') ?? readOptionalString(rec, 'id') ?? fallbackId;
        const label = readOptionalString(rec, 'label') ?? readOptionalString(rec, 'name');
        const actorSpeed = (rec.speedProfile ?? rec.travelMode ?? fallbackSpeed) as
          | TravelSpeedProfile
          | string
          | undefined;
        const delay =
          typeof rec.departureDelayHours === 'number' && Number.isFinite(rec.departureDelayHours)
            ? rec.departureDelayHours
            : undefined;
        const facts =
          rec.conditionFacts &&
          typeof rec.conditionFacts === 'object' &&
          !Array.isArray(rec.conditionFacts)
            ? (rec.conditionFacts as Record<string, JsonValue>)
            : undefined;
        return {
          actorId,
          ...(label ? { label } : {}),
          startObjectId: resolvedId,
          ...(actorSpeed !== undefined ? { speedProfile: actorSpeed } : {}),
          ...(delay !== undefined ? { departureDelayHours: delay } : {}),
          ...(facts ? { conditionFacts: facts } : {}),
        };
      };

      const targetSpeed = (params.targetSpeedProfile ?? speedProfile) as
        | TravelSpeedProfile
        | string
        | undefined;
      const targetActor =
        parseActor(params.target, 'target', targetSpeed) ??
        parseActor(
          readOptionalString(params, 'targetObjectId') ??
            readOptionalString(params, 'fromObjectId'),
          'target',
          targetSpeed,
        );

      const rawPursuers = Array.isArray(params.pursuers) ? params.pursuers : [];
      const pursuers: EnvelopmentActorInput[] = [];
      rawPursuers.forEach((rawP, idx) => {
        const parsed = parseActor(rawP, `pursuer-${idx + 1}`, speedProfile);
        if (parsed) pursuers.push(parsed);
      });

      const rawExitRefs =
        readOptionalStringList(params, 'exitObjectIds') ?? readOptionalStringList(params, 'exits');
      const resolvedExitIds = rawExitRefs
        ?.map((ref) => resolveVisibleObjectId(visibleWs, ref))
        .filter((id): id is string => Boolean(id));

      if (!targetActor) {
        return {
          ok: true,
          toolId,
          mode,
          title: `inspect_atlas(${mode})`,
          output: '（多源追逃包围雷达需要当前视角可见的目标起点：target / targetObjectId）',
          itemsCount: 0,
          filteredFutureSpoilerCount: previewFiltered.excludedByQualificationCount,
          isolatedDualTrackCount: 0,
          isolatedAuthorSecretCount:
            previewFiltered.hiddenSecretObjectCount + previewFiltered.hiddenSecretConnectionCount,
          filteredAdultCount: 0,
          readContextApplied: baseAudit,
          metadata: { hasAtlas: true, missingTarget: true },
        };
      }

      const envelopment = computeEnvelopmentTimeDeltas(inquiryWs, {
        target: targetActor,
        pursuers,
        ...(resolvedExitIds && resolvedExitIds.length > 0
          ? { exitObjectIds: resolvedExitIds }
          : {}),
        scope: topoScope,
      });

      return {
        ok: true,
        toolId,
        mode,
        title: `inspect_atlas(${mode})`,
        output: envelopment.summaryMarkdown,
        itemsCount: envelopment.exits.length,
        filteredFutureSpoilerCount: previewFiltered.excludedByQualificationCount,
        isolatedDualTrackCount: 0,
        isolatedAuthorSecretCount:
          envelopment.hiddenSecretObjectCount + envelopment.hiddenSecretConnectionCount,
        filteredAdultCount: 0,
        readContextApplied: baseAudit,
        metadata: {
          hasAtlas: true,
          envelopment,
        },
      };
    }

    const atlasCtx = queryDeepInquiryAtlasContext(root, {
      ...(effectivePovCharacterId ? { povCharacterId: effectivePovCharacterId } : {}),
      ...(povAliases.length > 0 ? { povAliases } : {}),
      restrictToPublicCanonOnly,
      ...(effectiveAsOfEpisodeId ? { horizonEpisodeId: effectiveAsOfEpisodeId } : {}),
      isEpisodeUnlocked: isAtlasEpisodeUnlocked,
      ...(storyTimeCeiling !== undefined ? { storyTimeCeiling } : {}),
      ...(readOptionalString(params, 'query')
        ? { query: readOptionalString(params, 'query') }
        : {}),
      maxItems: limit,
    });
    let isolatedAuthorSecretCount = atlasCtx.isolatedCount;
    const visibleLines: string[] = [];
    const visibleIds: string[] = [];
    atlasCtx.items.forEach((item, idx) => {
      if (!filterItemPov(item.title, item.excerpt)) {
        isolatedAuthorSecretCount += 1;
        return;
      }
      visibleIds.push(item.entryId);
      if (atlasCtx.lines[idx]) visibleLines.push(atlasCtx.lines[idx]!);
    });
    return {
      ok: true,
      toolId,
      mode,
      title: `inspect_atlas(${mode})`,
      output: visibleLines.join('\n') || '（未发现地图图谱或所有隐藏地标已被视角隔离）',
      itemsCount: visibleIds.length,
      filteredFutureSpoilerCount: atlasCtx.filteredFutureCount,
      isolatedDualTrackCount: 0,
      isolatedAuthorSecretCount,
      filteredAdultCount: 0,
      readContextApplied: baseAudit,
      metadata: { visibleIds },
    };
  }

  // search_craft (strictly enforces allowAdult isolation across craft cards, terms, decon canon, and bundled craft-kb catalog/read)
  const mode = readOptionalString(params, 'mode') ?? 'all';
  const query = readOptionalString(params, 'query') ?? '';
  const tags = readOptionalStringList(params, 'tags');
  const craftType =
    readOptionalString(params, 'craftType') ?? readOptionalString(params, 'craft_type');

  if (mode === 'catalog') {
    const res = await craftCatalogReadHandler({
      sessionId: 'deep-inquiry',
      projectDir: root,
      params: {
        ...(query ? { query } : {}),
        ...(craftType ? { craftType } : {}),
        ...(tags ? { tags } : {}),
        ...(readOptionalString(params, 'locale')
          ? { locale: readOptionalString(params, 'locale') }
          : {}),
        limit,
      },
      abort: req.signal ?? new AbortController().signal,
      readContext: req.readContext,
    });
    const meta = (res.metadata ?? {}) as { count?: number };
    return {
      ok: true,
      toolId,
      mode,
      title: `search_craft(${mode})`,
      output: res.output,
      itemsCount: typeof meta.count === 'number' ? meta.count : 0,
      filteredFutureSpoilerCount: 0,
      isolatedDualTrackCount: 0,
      isolatedAuthorSecretCount: 0,
      filteredAdultCount: 0,
      readContextApplied: baseAudit,
      metadata: { ...(res.metadata ?? {}), allowAdult },
    };
  }

  if (mode === 'read') {
    const res = await craftDocReadHandler({
      sessionId: 'deep-inquiry',
      projectDir: root,
      params: {
        ...(readOptionalString(params, 'docId')
          ? { docId: readOptionalString(params, 'docId') }
          : {}),
        ...(readOptionalString(params, 'slug') ? { slug: readOptionalString(params, 'slug') } : {}),
        ...(readOptionalString(params, 'locale')
          ? { locale: readOptionalString(params, 'locale') }
          : {}),
      },
      abort: req.signal ?? new AbortController().signal,
      readContext: req.readContext,
    });
    const meta = (res.metadata ?? {}) as { found?: boolean };
    return {
      ok: meta.found === true,
      toolId,
      mode,
      title: `search_craft(${mode})`,
      output: res.output,
      itemsCount: meta.found === true ? 1 : 0,
      filteredFutureSpoilerCount: 0,
      isolatedDualTrackCount: 0,
      isolatedAuthorSecretCount: 0,
      filteredAdultCount: 0,
      readContextApplied: baseAudit,
      metadata: { ...(res.metadata ?? {}), allowAdult },
    };
  }

  const lines: string[] = [];
  let itemsCount = 0;
  const filteredAdultCount = 0;

  if (
    (mode === 'all' || mode === 'craft') &&
    (query || tags) &&
    (isDbOpen() || Boolean(req.retrievalDeps))
  ) {
    try {
      const registeredProjectId = (() => {
        try {
          return getProject(root)?.projectId;
        } catch {
          return undefined;
        }
      })();
      const craftRequestId = `deep-inquiry-craft:${randomUUID()}`;
      const rerankIdentity = {
        projectId: registeredProjectId || 'global-craft',
        requestId: craftRequestId,
        logicalQueryId: craftRequestId,
        priority: 'background' as const,
        ...(req.signal ? { signal: req.signal } : {}),
      };
      const hits = await searchCraft(
        query,
        {
          ...(craftType ? { craftType } : {}),
          ...(tags ? { tags } : {}),
          allowAdult,
          k: limit,
          signal: req.signal,
          mediaProjectDir: root,
          rerankIdentity,
        },
        req.retrievalDeps,
      );
      for (const hit of hits.slice(0, limit)) {
        lines.push(
          `- **[craft:${hit.craftType}] ${hit.name}**：${hit.bodyText.slice(0, 1200).trim()}`,
        );
        itemsCount += 1;
      }
    } catch {
      // Uninitialized craft KB degrades gracefully in isolated tests.
    }
  }

  if ((mode === 'all' || mode === 'terms') && isDbOpen()) {
    try {
      const termsRes = queryApprovedCraftTerms({
        query: query || undefined,
        allowAdult,
        limit,
      });
      for (const t of termsRes.terms.slice(0, limit)) {
        lines.push(`- **[term:${t.category}] ${t.name}**${t.note ? `：${t.note}` : ''}`);
        itemsCount += 1;
      }
    } catch {
      // Uninitialized craft terms table degrades cleanly.
    }
  }

  if ((mode === 'all' || mode === 'canon') && isDbOpen()) {
    try {
      const registeredId = getProject(root)?.projectId;
      const allowedProjectId = registeredId && registeredId !== '00000' ? registeredId : null;
      const deconRes = queryDeconReportSummaries({
        allowedProjectId,
        query: query || undefined,
        allowAdult,
        limit,
      });
      for (const rep of deconRes.reports.slice(0, limit)) {
        lines.push(`- **[decon:${rep.kind}/${rep.unit}]** ${rep.summary}`);
        itemsCount += 1;
      }
    } catch {
      // Uninitialized decon table degrades cleanly.
    }
  }

  return {
    ok: true,
    toolId,
    mode,
    title: `search_craft(${mode})`,
    output: lines.join('\n') || '（当前分级下未命中技法库或拆书词条）',
    itemsCount,
    filteredFutureSpoilerCount: 0,
    isolatedDualTrackCount: 0,
    isolatedAuthorSecretCount: 0,
    filteredAdultCount,
    readContextApplied: baseAudit,
    metadata: { allowAdult },
  };
}

export interface DeepInquiryAtlasTopologyBundleParams {
  readonly fromObjectId?: string;
  readonly toObjectId?: string;
  readonly targetObjectId?: string;
  readonly pursuers?: readonly unknown[];
  readonly exitObjectIds?: readonly string[];
  readonly temporaryBlockedConnectionIds?: readonly string[];
  readonly speedProfile?: TravelSpeedProfile | string;
}

export interface DeepInquiryUnifiedRetrievalBundleInput {
  readonly projectPath: string;
  readonly query: string;
  readonly asOfEpisodeId?: string;
  readonly povCharacterId?: string;
  readonly readContext?: NativeReadContext;
  readonly validateReadContext?: () => Promise<void>;
  readonly nativeTurnReference?: ToolHandlerContext['nativeTurnReference'];
  readonly retrievalDeps?: RetrievalDeps;
  readonly signal?: AbortSignal;
  readonly allowAdult?: boolean;
  readonly toolIds?: readonly string[];
  readonly limitPerTool?: number;
  readonly atlasTopologyParams?: DeepInquiryAtlasTopologyBundleParams;
}

export interface DeepInquiryUnifiedRetrievalBundleResult {
  readonly toolIds: readonly DeepInquiryReadonlyToolId[];
  readonly results: readonly DeepInquiryReadonlyToolResult[];
  readonly formattedMarkdown: string;
  readonly filteredFutureSpoilerCount: number;
  readonly isolatedDualTrackCount: number;
  readonly isolatedAuthorSecretCount: number;
  readonly filteredAdultCount: number;
}

const STRATEGIC_ATLAS_QUERY_RE =
  /(路线|行军|路径|通行|耗时|距离|包围|追击|追逃|截断|封锁|要道|关卡|咽喉|桥梁|战略|军事|战役|调兵|补给|伏击|突围|route|march|chokepoint|siege|envelop|supply|pursuit)/i;

/**
 * Runs a full read-only bundle of admitted DeepInquiry retrieval tools under the
 * caller's temporal/POV `NativeReadContext`, including automatic Atlas strategic
 * topology analysis (`chokepoints`, `route_sim`, `envelopment_radar`) whenever
 * `maps/atlas.json` exists!
 */
export async function queryDeepInquiryUnifiedRetrievalBundle(
  input: DeepInquiryUnifiedRetrievalBundleInput,
): Promise<DeepInquiryUnifiedRetrievalBundleResult> {
  const defaultTools: readonly DeepInquiryReadonlyToolId[] = [
    'recall_story',
    'read_chapters',
    'inspect_world',
    'inspect_plot',
    'inspect_atlas',
    'search_craft',
  ];
  const requestedToolIds = input.toolIds
    ? assertDeepInquiryReadonlyToolPolicy(input.toolIds)
    : defaultTools;
  const limitPerTool = Math.max(1, Math.min(40, input.limitPerTool ?? 10));
  let readContextValidated = false;
  const validateOnce = input.validateReadContext
    ? async () => {
        if (readContextValidated) return;
        readContextValidated = true;
        await input.validateReadContext!();
      }
    : undefined;

  const toolParams = (toolId: DeepInquiryReadonlyToolId): Record<string, unknown> => {
    switch (toolId) {
      case 'recall_story':
        return { mode: 'search', query: input.query, k: limitPerTool };
      case 'read_chapters':
        return { mode: 'summaries' };
      case 'inspect_world':
        return { mode: 'bundle' };
      case 'inspect_plot':
        return { mode: 'bundle' };
      case 'inspect_atlas':
        return { mode: 'read', query: input.query };
      case 'search_craft':
        return { mode: 'all', query: input.query, k: limitPerTool };
      case 'query_world_tables':
        return { query: input.query };
      case 'card_schema_read':
        return {};
      case 'wiki_search':
      case 'web_search':
        return { query: input.query };
      case 'wiki_read':
      case 'web_fetch':
        return { url: input.query };
      case 'parse_document':
      case 'analyze_image':
        return { query: input.query };
    }
  };

  const results: DeepInquiryReadonlyToolResult[] = [];
  for (const toolId of requestedToolIds) {
    // Skip direct web/wiki/doc tools during passive bundle unless explicitly invoked with URLs/docIds
    if (
      toolId === 'wiki_search' ||
      toolId === 'web_search' ||
      toolId === 'wiki_read' ||
      toolId === 'web_fetch' ||
      toolId === 'parse_document' ||
      toolId === 'analyze_image'
    ) {
      continue;
    }
    const res = await executeDeepInquiryReadonlyRetrievalTool({
      projectPath: input.projectPath,
      toolId,
      params: toolParams(toolId),
      asOfEpisodeId: input.asOfEpisodeId,
      povCharacterId: input.povCharacterId,
      readContext: input.readContext,
      validateReadContext: validateOnce,
      nativeTurnReference: input.nativeTurnReference,
      retrievalDeps: input.retrievalDeps,
      signal: input.signal,
      allowAdult: input.allowAdult,
      limit: limitPerTool,
    });
    results.push(res);

    // Automatically wire `chokepoints`, `route_sim`, and `envelopment_radar` when Atlas exists!
    if (toolId === 'inspect_atlas') {
      let atlasWs: AtlasWorkspace | null = null;
      try {
        atlasWs = loadDeepInquiryAtlasWorkspace(path.resolve(input.projectPath));
      } catch {
        atlasWs = null;
      }
      if (atlasWs && Object.keys(atlasWs.objects).length > 0) {
        const topoParams = input.atlasTopologyParams;
        const isStrategicQuery = Boolean(topoParams) || STRATEGIC_ATLAS_QUERY_RE.test(input.query);

        // Always compute strategic chokepoints when Atlas has connections
        if (Object.keys(atlasWs.connections ?? {}).length > 0) {
          const chokeRes = await executeDeepInquiryReadonlyRetrievalTool({
            projectPath: input.projectPath,
            toolId: 'inspect_atlas',
            params: {
              mode: 'chokepoints',
              ...(topoParams?.temporaryBlockedConnectionIds
                ? { temporaryBlockedConnectionIds: [...topoParams.temporaryBlockedConnectionIds] }
                : {}),
              ...(topoParams?.speedProfile ? { speedProfile: topoParams.speedProfile } : {}),
            },
            asOfEpisodeId: input.asOfEpisodeId,
            povCharacterId: input.povCharacterId,
            readContext: input.readContext,
            validateReadContext: validateOnce,
            nativeTurnReference: input.nativeTurnReference,
            signal: input.signal,
            allowAdult: input.allowAdult,
            limit: limitPerTool,
          });
          if (chokeRes.itemsCount > 0 || chokeRes.output.trim()) {
            results.push(chokeRes);
          }
        }

        // Run `route_sim` when explicit endpoints are passed OR two atlas object titles appear in strategic query
        let fromId = topoParams?.fromObjectId;
        let toId = topoParams?.toObjectId;
        if ((!fromId || !toId) && isStrategicQuery) {
          const lowerQ = input.query.toLowerCase();
          const mentioned = Object.values(atlasWs.objects).filter(
            (obj) =>
              obj.title.trim().length >= 2 && lowerQ.includes(obj.title.trim().toLowerCase()),
          );
          if (mentioned.length >= 2) {
            fromId = fromId ?? mentioned[0]!.objectId;
            toId = toId ?? mentioned[1]!.objectId;
          }
        }
        if (fromId && toId) {
          const routeRes = await executeDeepInquiryReadonlyRetrievalTool({
            projectPath: input.projectPath,
            toolId: 'inspect_atlas',
            params: {
              mode: 'route_sim',
              fromObjectId: fromId,
              toObjectId: toId,
              ...(topoParams?.temporaryBlockedConnectionIds
                ? { temporaryBlockedConnectionIds: [...topoParams.temporaryBlockedConnectionIds] }
                : {}),
              ...(topoParams?.speedProfile ? { speedProfile: topoParams.speedProfile } : {}),
            },
            asOfEpisodeId: input.asOfEpisodeId,
            povCharacterId: input.povCharacterId,
            readContext: input.readContext,
            validateReadContext: validateOnce,
            nativeTurnReference: input.nativeTurnReference,
            signal: input.signal,
            allowAdult: input.allowAdult,
            limit: limitPerTool,
          });
          results.push(routeRes);
        }

        // Run `envelopment_radar` when explicit target/pursuers are provided OR pursuit/envelopment query matches atlas objects
        const targetId =
          topoParams?.targetObjectId ??
          (/(包围|追击|追逃|突围|截断|envelop|pursuit)/i.test(input.query) ? fromId : undefined);
        const pursuerRefs =
          topoParams?.pursuers ?? (targetId && toId && toId !== targetId ? [toId] : undefined);
        if (targetId && pursuerRefs && pursuerRefs.length > 0) {
          const envRes = await executeDeepInquiryReadonlyRetrievalTool({
            projectPath: input.projectPath,
            toolId: 'inspect_atlas',
            params: {
              mode: 'envelopment_radar',
              targetObjectId: targetId,
              pursuers: [...pursuerRefs],
              ...(topoParams?.exitObjectIds
                ? { exitObjectIds: [...topoParams.exitObjectIds] }
                : {}),
              ...(topoParams?.temporaryBlockedConnectionIds
                ? { temporaryBlockedConnectionIds: [...topoParams.temporaryBlockedConnectionIds] }
                : {}),
              ...(topoParams?.speedProfile ? { speedProfile: topoParams.speedProfile } : {}),
            },
            asOfEpisodeId: input.asOfEpisodeId,
            povCharacterId: input.povCharacterId,
            readContext: input.readContext,
            validateReadContext: validateOnce,
            nativeTurnReference: input.nativeTurnReference,
            signal: input.signal,
            allowAdult: input.allowAdult,
            limit: limitPerTool,
          });
          results.push(envRes);
        }
      }
    }
  }

  const sections = results
    .filter((r) => r.itemsCount > 0)
    .map((r) => `### ${r.title}\n${r.output}`);

  return {
    toolIds: requestedToolIds,
    results,
    formattedMarkdown: sections.join('\n\n'),
    filteredFutureSpoilerCount: results.reduce((acc, r) => acc + r.filteredFutureSpoilerCount, 0),
    isolatedDualTrackCount: results.reduce((acc, r) => acc + r.isolatedDualTrackCount, 0),
    isolatedAuthorSecretCount: results.reduce((acc, r) => acc + r.isolatedAuthorSecretCount, 0),
    filteredAdultCount: results.reduce((acc, r) => acc + r.filteredAdultCount, 0),
  };
}

// ── M1 LiveStoryRadar Summary ──

export interface DeepInquiryRadarRunSummary {
  readonly runId: string;
  readonly title: string;
  readonly rootQuestion: string;
  readonly status: string;
  readonly currentPhase: string;
  readonly asOfEpisodeId?: string;
  readonly povCharacterId?: string;
  readonly pendingAuthorDecisionCount: number;
  readonly appliedDomainsCount: number;
  readonly updatedAtMs: number;
}

export interface DeepInquiryRadarPendingDecision {
  readonly runId: string;
  readonly runTitle: string;
  readonly kind: 'contradiction' | 'divergence' | 'awaiting-author';
  readonly itemId: string;
  readonly title: string;
  readonly detail: string;
  readonly updatedAtMs: number;
}

export interface DeepInquiryRadarInsight {
  readonly runId: string;
  readonly runTitle: string;
  readonly kind: 'applied' | 'candidate' | 'report-summary';
  readonly targetKind?: string;
  readonly title: string;
  readonly summary: string;
  readonly updatedAtMs: number;
}

export interface DeepInquiryRadarSummary {
  readonly hasStore: boolean;
  readonly totalRuns: number;
  readonly activeRuns: DeepInquiryRadarRunSummary[];
  readonly completedRuns: DeepInquiryRadarRunSummary[];
  readonly pendingDecisions: DeepInquiryRadarPendingDecision[];
  readonly keyAppliedInsights: DeepInquiryRadarInsight[];
  readonly activeReadingSessions: Array<{
    readonly sessionId: string;
    readonly title: string;
    readonly status: string;
    readonly currentAction?: string;
    readonly turnCount: number;
    readonly updatedAtMs: number;
  }>;
}

const ACTIVE_INQUIRY_STATUSES = new Set<string>([
  'pending',
  'running',
  'awaiting-author',
  'paused',
]);
const ACTIVE_READING_STATUSES = new Set<string>(['active', 'running', 'paused']);

function compactSingleLine(text: string, maxChars = 200): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > maxChars ? `${clean.slice(0, maxChars - 1)}…` : clean;
}

/**
 * Summarizes DeepInquiry runs, pending author questions/decisions, key applied
 * insights, and active co-reading sessions for M1 LiveStoryRadar without
 * creating a SQLite store if none exists on disk.
 */
const DEEP_INQUIRY_RADAR_ADULT_PRUNE = { stripAuthorOnly: false, stripAdultOnly: true } as const;

export function summarizeDeepInquiryForRadar(
  projectPath: string,
  options?: {
    runLimit?: number;
    decisionLimit?: number;
    insightLimit?: number;
    readingLimit?: number;
    allowAdult?: boolean;
  },
): DeepInquiryRadarSummary {
  const empty: DeepInquiryRadarSummary = {
    hasStore: false,
    totalRuns: 0,
    activeRuns: [],
    completedRuns: [],
    pendingDecisions: [],
    keyAppliedInsights: [],
    activeReadingSessions: [],
  };
  if (typeof projectPath !== 'string' || !projectPath.trim()) return empty;
  const root = path.resolve(projectPath);
  const alreadyOpen = isDeepInquiryStoreOpen(root);
  if (!alreadyOpen && !hasInquiryDbOnDisk(root)) return empty;

  const runLimit = Math.max(1, Math.min(20, Math.floor(options?.runLimit ?? 8)));
  const decisionLimit = Math.max(1, Math.min(24, Math.floor(options?.decisionLimit ?? 10)));
  const insightLimit = Math.max(1, Math.min(24, Math.floor(options?.insightLimit ?? 10)));
  const readingLimit = Math.max(1, Math.min(12, Math.floor(options?.readingLimit ?? 5)));
  const allowAdult =
    options?.allowAdult !== undefined
      ? options.allowAdult && !isShowcaseSandboxTarget({ projectPath: root })
      : !isShowcaseSandboxTarget({ projectPath: root }) &&
        resolveProjectEffectiveRatingTrack(root).allowAdult;
  const adultEpisodeIds = allowAdult ? new Set<string>() : collectAdultProjectEpisodeIds(root);
  const stripAdult = (text: string): string =>
    allowAdult ? text : stripRestrictedTextBlocks(text, DEEP_INQUIRY_RADAR_ADULT_PRUNE);
  const isAdultOnlyText = (text: string | null | undefined): boolean => {
    if (allowAdult || !text) return false;
    const cleaned = stripAdult(text);
    return cleaned !== text && cleaned.trim().length === 0;
  };
  const isAdultRec = (rec: unknown): boolean =>
    !allowAdult &&
    Boolean(
      rec &&
        typeof rec === 'object' &&
        !Array.isArray(rec) &&
        isRestrictedJsonRecord(rec as Record<string, unknown>, DEEP_INQUIRY_RADAR_ADULT_PRUNE),
    );

  const store = alreadyOpen
    ? getDeepInquiryStore(root)
    : new DeepInquirySqliteStore(root, { reconcileOrphansOnOpen: false });

  try {
    const runs = store.listRuns();
    const activeRuns: DeepInquiryRadarRunSummary[] = [];
    const completedRuns: DeepInquiryRadarRunSummary[] = [];
    const pendingDecisions: DeepInquiryRadarPendingDecision[] = [];
    const keyAppliedInsights: DeepInquiryRadarInsight[] = [];
    let visibleRunsCount = 0;

    for (const run of runs) {
      const config = store.getRunConfig(run.runId);
      if (
        !allowAdult &&
        ((config?.asOfEpisodeId && adultEpisodeIds.has(config.asOfEpisodeId)) ||
          isAdultRec(run) ||
          isAdultRec(config) ||
          isAdultOnlyText(run.title) ||
          isAdultOnlyText(run.rootQuestion) ||
          isAdultOnlyText(config?.authorNote))
      ) {
        continue;
      }
      visibleRunsCount += 1;
      const reports = store.getRunReports(run.runId);
      const appliedDomains = reports.landingExecutionReport?.appliedDomains ?? [];
      const cleanTitle = stripAdult(run.title).trim() || run.runId;
      const cleanRootQuestion = compactSingleLine(stripAdult(run.rootQuestion), 160);

      const runCard: DeepInquiryRadarRunSummary = {
        runId: run.runId,
        title: cleanTitle,
        rootQuestion: cleanRootQuestion,
        status: run.status,
        currentPhase: run.currentPhase,
        ...(config?.asOfEpisodeId ? { asOfEpisodeId: config.asOfEpisodeId } : {}),
        ...(config?.povCharacterId ? { povCharacterId: config.povCharacterId } : {}),
        pendingAuthorDecisionCount: run.pendingAuthorDecisionCount,
        appliedDomainsCount: appliedDomains.length,
        updatedAtMs: run.updatedAtMs,
      };
      if (ACTIVE_INQUIRY_STATUSES.has(run.status) && activeRuns.length < runLimit)
        activeRuns.push(runCard);
      else if (run.status === 'completed' && completedRuns.length < runLimit)
        completedRuns.push(runCard);

      if (pendingDecisions.length < decisionLimit) {
        const contradictions = store.listContradictions(run.runId);
        let runAddedDecision = false;
        for (const c of contradictions) {
          if (pendingDecisions.length >= decisionLimit) break;
          if (c.authorRuling || isAdultRec(c) || isAdultOnlyText(c.title)) continue;
          const cleanClaimA = stripAdult(c.claimA.text).trim();
          const cleanClaimB = stripAdult(c.claimB.text).trim();
          if (
            !allowAdult &&
            !cleanClaimA &&
            !cleanClaimB &&
            (c.claimA.text.trim() || c.claimB.text.trim())
          )
            continue;
          pendingDecisions.push({
            runId: run.runId,
            runTitle: cleanTitle,
            kind: 'contradiction',
            itemId: c.contradictionId,
            title: stripAdult(c.title).trim() || c.contradictionId,
            detail: compactSingleLine(`${cleanClaimA} vs ${cleanClaimB}`, 180),
            updatedAtMs: run.updatedAtMs,
          });
          runAddedDecision = true;
        }
        const divergences = store.listDivergenceOptions(run.runId);
        const selectedSet = new Set(config?.selectedOptionIds ?? []);
        const hasPendingDivergence =
          divergences.length > 0 &&
          !divergences.some((d) => selectedSet.has(d.optionId)) &&
          (run.status === 'awaiting-author' ||
            run.pendingAuthorDecisionCount > 0 ||
            run.currentPhase === 'divergence' ||
            run.currentPhase === 'decision');
        if (hasPendingDivergence) {
          for (const d of divergences) {
            if (pendingDecisions.length >= decisionLimit) break;
            if (isAdultRec(d) || isAdultOnlyText(d.title) || isAdultOnlyText(d.summary)) continue;
            pendingDecisions.push({
              runId: run.runId,
              runTitle: cleanTitle,
              kind: 'divergence',
              itemId: d.optionId,
              title: stripAdult(d.title).trim() || d.optionId,
              detail: compactSingleLine(stripAdult(d.summary), 180),
              updatedAtMs: run.updatedAtMs,
            });
            runAddedDecision = true;
          }
        }
        if (
          !runAddedDecision &&
          pendingDecisions.length < decisionLimit &&
          (run.status === 'awaiting-author' || run.pendingAuthorDecisionCount > 0)
        ) {
          pendingDecisions.push({
            runId: run.runId,
            runTitle: cleanTitle,
            kind: 'awaiting-author',
            itemId: run.runId,
            title: cleanTitle,
            detail: compactSingleLine(cleanRootQuestion, 180),
            updatedAtMs: run.updatedAtMs,
          });
        }
      }

      if (keyAppliedInsights.length < insightLimit) {
        if (appliedDomains.length > 0) {
          for (const dom of appliedDomains) {
            if (keyAppliedInsights.length >= insightLimit) break;
            if (isAdultRec(dom) || isAdultOnlyText(dom.summary)) continue;
            const cleanSum = compactSingleLine(stripAdult(dom.summary), 200);
            if (!cleanSum) continue;
            keyAppliedInsights.push({
              runId: run.runId,
              runTitle: cleanTitle,
              kind: 'applied',
              targetKind: dom.domain,
              title: `${cleanTitle} · ${dom.domain}`,
              summary: cleanSum,
              updatedAtMs: reports.landingExecutionReport?.appliedAtMs ?? run.updatedAtMs,
            });
          }
        } else if (reports.landingExecutionReport?.diffSummaryMarkdown) {
          const cleanDiff = compactSingleLine(
            stripAdult(reports.landingExecutionReport.diffSummaryMarkdown),
            200,
          );
          if (cleanDiff) {
            keyAppliedInsights.push({
              runId: run.runId,
              runTitle: cleanTitle,
              kind: 'applied',
              title: cleanTitle,
              summary: cleanDiff,
              updatedAtMs: reports.landingExecutionReport.appliedAtMs,
            });
          }
        } else if (reports.applyPlanCandidates.length > 0) {
          for (const cand of reports.applyPlanCandidates.slice(0, 2)) {
            if (keyAppliedInsights.length >= insightLimit) break;
            if (isAdultRec(cand) || isAdultOnlyText(cand.title) || isAdultOnlyText(cand.summary))
              continue;
            const cleanSum = compactSingleLine(stripAdult(cand.summary), 200);
            if (!cleanSum) continue;
            keyAppliedInsights.push({
              runId: run.runId,
              runTitle: cleanTitle,
              kind: 'candidate',
              targetKind: cand.targetKind,
              title: stripAdult(cand.title).trim() || cand.candidateId,
              summary: cleanSum,
              updatedAtMs: run.updatedAtMs,
            });
          }
        } else if (reports.narrativeReportMarkdown?.trim()) {
          const cleanNarrative = compactSingleLine(
            stripAdult(reports.narrativeReportMarkdown).replace(/^#+\s*/gm, ''),
            200,
          );
          if (cleanNarrative) {
            keyAppliedInsights.push({
              runId: run.runId,
              runTitle: cleanTitle,
              kind: 'report-summary',
              title: cleanTitle,
              summary: cleanNarrative,
              updatedAtMs: run.updatedAtMs,
            });
          }
        }
      }
    }

    const hasAdultReadingDoc = (docIds: readonly string[] | undefined): boolean =>
      !allowAdult &&
      Array.isArray(docIds) &&
      docIds.some((d) => {
        const clean = d.trim();
        if (!clean) return false;
        return (
          adultEpisodeIds.has(clean) ||
          adultEpisodeIds.has(path.basename(clean, path.extname(clean)))
        );
      });
    const activeReadingSessions = store
      .listReadingSessions()
      .filter(
        (s) =>
          ACTIVE_READING_STATUSES.has(s.status) &&
          !isAdultRec(s) &&
          !hasAdultReadingDoc(s.docIds) &&
          !isAdultOnlyText(s.title) &&
          !isAdultOnlyText(s.currentAction),
      )
      .slice(0, readingLimit)
      .map((s) => ({
        sessionId: s.sessionId,
        title: stripAdult(s.title).trim() || s.sessionId,
        status: s.status,
        ...(s.currentAction && stripAdult(s.currentAction).trim()
          ? { currentAction: stripAdult(s.currentAction).trim() }
          : {}),
        turnCount: s.turnCount,
        updatedAtMs: s.updatedAtMs,
      }));

    return {
      hasStore: true,
      totalRuns: visibleRunsCount,
      activeRuns,
      completedRuns,
      pendingDecisions,
      keyAppliedInsights,
      activeReadingSessions,
    };
  } finally {
    if (!alreadyOpen) store.close();
  }
}
