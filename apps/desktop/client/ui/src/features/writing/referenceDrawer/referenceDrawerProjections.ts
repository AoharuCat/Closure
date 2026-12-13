import type {
  ActorAgendaClock,
  AtlasSourceNavigationSelector,
  BookDistributionProfile,
  CameraDistanceTier,
  CanonMemoryPolicy,
  ChapterEndingDiscipline,
  ChapterKind,
  ChapterRuleOverrides,
  DistributionMode,
  FiveStageStyleConfig,
  GraphContext,
  GraphEvidence,
  PacingEventSpeed,
  PacingExpansionMode,
  PovDisciplineMode,
  SceneAgendaSubtextItem,
  WritingRulesConfig,
} from '@closure/shared-contracts';
import type { NovelChapterMeta } from '../../../shared/store/novelChapterSlice';

export type ReferenceHorizonMode = 'pre_chapter_baseline' | 'include_current_chapter';

export type ExtendedNovelChapterMeta = NovelChapterMeta & {
  episodeId?: string;
  chapterKind?: ChapterKind;
  displayNumber?: string;
  distributionMode?: DistributionMode;
  canonMemoryPolicy?: CanonMemoryPolicy;
  unlockedRatingCeiling?: { sex?: string; violence?: string };
  sourceMainlineChapterId?: string;
  candidateTitles?: string[];
  alternativeTitles?: string[];
  ruleOverrides?: ChapterRuleOverrides;
};

export interface ChapterPositionInfo {
  chapterId: string;
  mainlineOrdinal: number;
  timelinePosition: number;
  displayNumber: string;
  chapterKind: ChapterKind;
  distributionMode: DistributionMode;
  canonMemoryPolicy: CanonMemoryPolicy;
}

export interface AlignedMasqueradeView {
  id: string;
  codename: string;
  publicPersona: string;
  isExposedAtHorizon: boolean;
  exposedChapterOrdinal?: number;
  knownByNames: string[];
  unknownToNames: string[];
}

export interface AlignedActorSubtextView {
  tier: 'S' | 'A';
  publicStance: string;
  privateScheme: string;
  blindSpots: string[];
  localSuperiorityCards: string[];
  dramaticMisalignmentCue?: string;
}

export interface AlignedCharacterCardView {
  id: string;
  name: string;
  roleType?: string;
  lockMode: 'unlocked' | 'core_identity' | 'full_card';
  inText: boolean;
  inOutline: boolean;
  matchedTerms: string[];
  stateAtHorizon: string;
  stateSourceChapter?: string;
  isSanitizedFromInterlude: boolean;
  speechAndBottomLine?: string;
  masquerades: AlignedMasqueradeView[];
  agendaSubtext?: AlignedActorSubtextView;
}

export interface AlignedRelationshipView {
  id: string;
  fromName: string;
  toName: string;
  relationLabel: string;
  summary: string;
  chapterOrdinal?: number;
  chapterDisplay?: string;
  isSanitizedFromInterlude: boolean;
  navigationRef?: AtlasSourceNavigationSelector;
  sourceChapterId?: string;
  graphContext?: GraphContext;
  graphEvidence?: GraphEvidence;
}

export interface ActiveSuppressionAlert {
  id: string;
  cardId: string;
  cardName: string;
  arcName: string;
  reason: string;
  rangeLabel: string;
  recoveryCondition: string;
}

export interface AlignedPropOrLocationView {
  id: string;
  name: string;
  cardType: string;
  inText: boolean;
  inOutline: boolean;
  stateSummary: string;
}

export interface AlignedPromiseItemView {
  id: string;
  content: string;
  kind: 'planted' | 'payoff_due';
  sourceLabel?: string;
}

export interface ActiveWorldGuardrailView {
  id: string;
  title: string;
  description: string;
  severity: 'hard_gate' | 'warn';
  category?: string;
}

export interface EffectiveChapterRulesSummary {
  bookDistributionProfile: BookDistributionProfile;
  povMode: PovDisciplineMode;
  cameraDistance: CameraDistanceTier;
  eventSpeed: PacingEventSpeed;
  expansion: PacingExpansionMode;
  endingDiscipline: ChapterEndingDiscipline;
  fiveStageStyle: FiveStageStyleConfig;
  hasChapterOverrides: boolean;
  overrideCount: number;
}

export interface RawAssetCard {
  id?: string;
  cardId?: string;
  name?: string;
  title?: string;
  cardType?: string;
  type?: string;
  visibility?: string;
  roleType?: string;
  status?: string;
  currentState?: string;
  summary?: string;
  description?: string;
  speechStyle?: string;
  dialogueStyle?: string;
  bottomLine?: string;
  locked?: boolean;
  lockScope?: 'core_identity' | 'full_card';
  details?: Record<string, unknown>;
  basics?: {
    aliases?: string[];
    roleType?: string;
    identity?: string;
    status?: string;
    occupation?: string;
    faction?: string;
  };
  identity?: { aliases?: string[] };
  personality?: {
    traits?: string[] | string;
    coreTraits?: string[];
    surface?: string;
    speechStyle?: string;
    bottomLine?: string;
  };
  voice?: { speechStyle?: string; behaviorStyle?: string };
  desireAndBottomline?: { coreDesire?: string; coreFear?: string; oocAnchors?: string[] };
  cardLock?: { mode?: 'unlocked' | 'core_identity' | 'full_card' };
  lockMode?: 'unlocked' | 'core_identity' | 'full_card';
  characterTier?: 'S' | 'A' | 'B' | 'C';
  tier?: string;
  npcAutonomy?: {
    independentAgenda?: string;
    localSuperiority?: string;
    resourceCeiling?: string;
    flipPrerequisites?: string;
  };
  dramaticMisalignment?: {
    kind?: string;
    innerTraitOrSkill?: string;
    outerRoleOrContext?: string;
    triggerSceneCues?: string[];
    expectedIronyPayoff?: string;
  };
  masqueradeIdentities?: Array<{
    id?: string;
    personaId?: string;
    codename?: string;
    publicPersona?: string;
    publicMask?: string;
    knownByCharacterRefs?: string[];
    knownByCharacterIds?: string[];
    status?: string;
    plannedRevealEpisodeRef?: string;
    revealedAtChapter?: number | string;
  }>;
  suppressionArcs?: Array<{
    id?: string;
    arcId?: string;
    name?: string;
    title?: string;
    reason?: string;
    triggerCondition?: string;
    forbiddenCapabilities?: string[];
    protagonistFallbackMeans?: string;
    suppressedAtEpisodeRange?: string;
    fromEpisodeId?: string;
    toEpisodeId?: string;
    recoveryCondition?: string;
    breakthroughCondition?: string;
    currentlyActive?: boolean;
    active?: boolean;
  }>;
  temporalStates?: Array<{
    chapter?: number | string;
    state?: string;
    sanitizedState?: string;
    distributionMode?: DistributionMode;
    canonMemoryPolicy?: CanonMemoryPolicy;
  }>;
}

export interface HorizonProjectionContext {
  chapterInfo: ChapterPositionInfo | null;
  positionMap: ReadonlyMap<string, ChapterPositionInfo>;
  episodeIdToOrdinal: ReadonlyMap<string, number>;
  maxTimelinePosition: number;
  fullCanonMergeActive: boolean;
}

// ── Shared Card / Episode / Policy Normalization Helpers ──

export function pickText(...candidates: unknown[]): string {
  for (const value of candidates) {
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return '';
}

export function unwrapCollection<T>(raw: unknown, nestedKeys: readonly string[]): T[] {
  if (Array.isArray(raw)) return raw as T[];
  if (raw && typeof raw === 'object') {
    const rec = raw as Record<string, unknown>;
    for (const key of nestedKeys) {
      if (Array.isArray(rec[key])) return rec[key] as T[];
    }
  }
  return [];
}

export function normalizeCardIdentity(card: RawAssetCard) {
  const name = pickText(card.name, card.title);
  const strictId = pickText(card.id, card.cardId);
  const rawCardType = pickText(card.cardType, card.type);
  return { id: strictId || name, strictId, name, cardType: rawCardType.toLowerCase(), rawCardType };
}

export function resolveEpisodeId(ep: Record<string, unknown>): string {
  return pickText(ep.id, ep.episode_id);
}

export function resolveEpisodeOrdinal(ep: Record<string, unknown>, fallbackIndex: number): number {
  if (typeof ep.episode_number === 'number') return ep.episode_number;
  if (typeof ep.ordinal === 'number') return ep.ordinal;
  if (typeof ep.index === 'number') return ep.index + 1;
  return fallbackIndex + 1;
}

function resolveCardLockMode(card: RawAssetCard): 'unlocked' | 'core_identity' | 'full_card' {
  const canonicalLocked =
    card.locked === true || (card.locked !== false && card.status === 'locked');
  const rawLock = canonicalLocked
    ? (card.lockScope ?? 'core_identity')
    : (card.cardLock?.mode ?? card.lockMode ?? 'unlocked');
  return rawLock === 'full_card' || rawLock === 'core_identity' ? rawLock : 'unlocked';
}

const HIDDEN_CARD_VISIBILITIES = new Set([
  'hidden',
  'secret',
  'author_only',
  'author',
  'foreshadow',
]);

function isCardVisibleToPov(
  card: RawAssetCard,
  pov: 'author' | 'chapter' | 'reader' = 'chapter',
): boolean {
  if (pov === 'author') return true;
  const rawVis = pickText(card.visibility, card.details?.visibility).toLowerCase();
  return !rawVis || !HIDDEN_CARD_VISIBILITIES.has(rawVis);
}

const LEADING_INTERLUDE_TITLE_RE =
  /^\s*(?:第\s*\d+\.\d+\s*章|\d+\.\d+(?:\s|$|[：:\-—·])|(?:番外|特典|内部福利|interlude|bonus))/i;

function isInterludeOrSideChapter(ch: ExtendedNovelChapterMeta): boolean {
  if (ch.chapterKind === 'mainline') return false;
  if (ch.chapterKind === 'interlude_bonus' || ch.chapterKind === 'side_story') return true;
  if (typeof ch.displayNumber === 'string' && /^\d+\.\d+$/.test(ch.displayNumber.trim()))
    return true;
  return LEADING_INTERLUDE_TITLE_RE.test(ch.title);
}

// ── Pure Timeline & Sanitization Primitives ──

export function computeChapterPositionMap(
  chapters: readonly ExtendedNovelChapterMeta[],
  bookProfile: BookDistributionProfile = 'public_serialized',
): Map<string, ChapterPositionInfo> {
  const sorted = [...chapters].sort((a, b) =>
    a.sortOrder !== b.sortOrder ? a.sortOrder - b.sortOrder : a.id.localeCompare(b.id),
  );
  const hasAnyInterlude = sorted.some(isInterludeOrSideChapter);
  const result = new Map<string, ChapterPositionInfo>();
  const mainlineOrdinalById = new Map<string, number>();
  const subCountByMainline = new Map<number, number>();
  let mainlineCount = 0;

  for (const ch of sorted) {
    const inferredInterlude = isInterludeOrSideChapter(ch);
    const kind: ChapterKind =
      ch.chapterKind ?? (inferredInterlude ? 'interlude_bonus' : 'mainline');

    if (kind === 'mainline') {
      const derivedOrdinal =
        !hasAnyInterlude && Number.isFinite(ch.sortOrder) && ch.sortOrder >= 0
          ? Math.floor(ch.sortOrder) + 1
          : mainlineCount === 0 && Number.isFinite(ch.sortOrder) && ch.sortOrder >= 0
            ? Math.floor(ch.sortOrder) + 1
            : mainlineCount + 1;
      mainlineCount = derivedOrdinal;
      mainlineOrdinalById.set(ch.id, derivedOrdinal);
      result.set(ch.id, {
        chapterId: ch.id,
        mainlineOrdinal: derivedOrdinal,
        timelinePosition: derivedOrdinal,
        displayNumber: ch.displayNumber?.trim() || String(derivedOrdinal),
        chapterKind: 'mainline',
        distributionMode:
          ch.distributionMode ??
          (bookProfile === 'adult_native_r18' ? 'internal_unlocked' : 'public_platform'),
        canonMemoryPolicy: ch.canonMemoryPolicy ?? 'full_canon_merge',
      });
      continue;
    }

    let anchorOrdinal = mainlineCount;
    if (ch.sourceMainlineChapterId && mainlineOrdinalById.has(ch.sourceMainlineChapterId)) {
      anchorOrdinal = mainlineOrdinalById.get(ch.sourceMainlineChapterId)!;
    } else if (typeof ch.displayNumber === 'string') {
      const m = ch.displayNumber.trim().match(/^(\d+)\.(\d+)$/);
      if (m) anchorOrdinal = Number(m[1]);
    } else {
      const titleMatch = ch.title.match(/^\s*(?:第\s*)?(\d+)\.(\d+)/);
      if (titleMatch) anchorOrdinal = Number(titleMatch[1]);
    }
    anchorOrdinal = Math.max(0, anchorOrdinal);
    const nextSub = (subCountByMainline.get(anchorOrdinal) ?? 0) + 1;
    subCountByMainline.set(anchorOrdinal, nextSub);
    const defaultDisplay =
      nextSub === 1 ? `${anchorOrdinal}.5` : `${anchorOrdinal}.${5 + nextSub - 1}`;
    const displayNumber = ch.displayNumber?.trim() || defaultDisplay;
    const explicitDecimal = displayNumber.match(/^(\d+)\.(\d+)$/);
    const fraction = explicitDecimal
      ? Math.min(0.95, Number(`0.${explicitDecimal[2]}`))
      : Math.min(0.95, 0.5 + (nextSub - 1) * 0.1);

    result.set(ch.id, {
      chapterId: ch.id,
      mainlineOrdinal: Math.max(1, anchorOrdinal),
      timelinePosition: anchorOrdinal + fraction,
      displayNumber,
      chapterKind: kind,
      distributionMode: ch.distributionMode ?? 'internal_unlocked',
      canonMemoryPolicy:
        ch.canonMemoryPolicy ??
        (bookProfile === 'adult_native_r18' ? 'full_canon_merge' : 'facts_only_sanitized'),
    });
  }

  return result;
}

export function resolveChapterPositionInfo(
  activeChapter: ExtendedNovelChapterMeta | null,
  positionMap: ReadonlyMap<string, ChapterPositionInfo>,
): ChapterPositionInfo | null {
  if (!activeChapter) return null;
  return (
    positionMap.get(activeChapter.id) ?? {
      chapterId: activeChapter.id,
      mainlineOrdinal: activeChapter.sortOrder + 1,
      timelinePosition: activeChapter.sortOrder + 1,
      displayNumber: activeChapter.displayNumber || String(activeChapter.sortOrder + 1),
      chapterKind: activeChapter.chapterKind ?? 'mainline',
      distributionMode: activeChapter.distributionMode ?? 'public_platform',
      canonMemoryPolicy: activeChapter.canonMemoryPolicy ?? 'full_canon_merge',
    }
  );
}

export function computeHorizonBounds(
  chapterInfo: ChapterPositionInfo | null,
  horizonMode: ReferenceHorizonMode,
): { maxChapterOrdinal: number; maxTimelinePosition: number } {
  if (!chapterInfo) return { maxChapterOrdinal: 0, maxTimelinePosition: 0 };
  const k = chapterInfo.mainlineOrdinal;
  if (chapterInfo.chapterKind === 'mainline') {
    return horizonMode === 'pre_chapter_baseline'
      ? { maxChapterOrdinal: Math.max(0, k - 1), maxTimelinePosition: k > 1 ? k - 0.001 : 0 }
      : { maxChapterOrdinal: k, maxTimelinePosition: k };
  }
  return horizonMode === 'pre_chapter_baseline'
    ? {
        maxChapterOrdinal: k,
        maxTimelinePosition: Math.max(0, chapterInfo.timelinePosition - 0.001),
      }
    : { maxChapterOrdinal: k, maxTimelinePosition: chapterInfo.timelinePosition };
}

export function parseChapterTimelinePosition(
  raw: unknown,
  positionByChapterId?: ReadonlyMap<string, ChapterPositionInfo>,
  episodeIdToOrdinal?: ReadonlyMap<string, number>,
): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (positionByChapterId?.has(trimmed)) return positionByChapterId.get(trimmed)!.timelinePosition;
  if (episodeIdToOrdinal?.has(trimmed)) return episodeIdToOrdinal.get(trimmed)!;

  const decimalMatch = trimmed.match(/(?:第|ch|chapter|ep|episode)?\s*[-_#]?\s*(\d+\.\d+)\s*章?/i);
  if (decimalMatch) {
    const val = Number(decimalMatch[1]);
    if (Number.isFinite(val)) return val;
  }
  const intMatch = trimmed.match(
    /(?:第\s*(\d+)\s*[章集回]|(?:^|\b)(?:ch|chapter|ep|episode)\s*[-_#]?\s*(\d+)(?:\b|$)|^#?(\d+)$)/i,
  );
  if (intMatch) {
    const val = Number(intMatch[1] ?? intMatch[2] ?? intMatch[3]);
    if (Number.isFinite(val)) return val;
  }
  return null;
}

export function parseEpisodeRangeBounds(
  rangeStr: string | undefined,
  episodeIdToOrdinal?: ReadonlyMap<string, number>,
): { start: number; end: number } | null {
  if (!rangeStr || !rangeStr.trim()) return null;
  const text = rangeStr.trim();
  if (episodeIdToOrdinal?.has(text)) {
    const ord = episodeIdToOrdinal.get(text)!;
    return { start: ord, end: ord };
  }
  const rangeMatch = text.match(/(\d+(?:\.\d+)?)\s*(?:[-~～至到—–]+)\s*(\d+(?:\.\d+)?)/);
  if (rangeMatch) {
    const a = Number(rangeMatch[1]);
    const b = Number(rangeMatch[2]);
    if (Number.isFinite(a) && Number.isFinite(b))
      return { start: Math.min(a, b), end: Math.max(a, b) };
  }
  const single = parseChapterTimelinePosition(text, undefined, episodeIdToOrdinal);
  return single !== null ? { start: single, end: single } : null;
}

const RAW_SENSORY_PATTERNS = [
  /滚烫[^，。；！？\n]*/g,
  /喘息[^，。；！？\n]*/g,
  /撕扯[^，。；！？\n]*/g,
  /交缠[^，。；！？\n]*/g,
  /贴合[^，。；！？\n]*/g,
  /赤裸[^，。；！？\n]*/g,
  /纠缠一整夜/g,
  /衣衫尽褪[^，。；！？\n]*/g,
];

export function sanitizeInterludeFactSummary(
  rawText: string,
  explicitSanitizedSummary?: string,
): string {
  if (explicitSanitizedSummary && explicitSanitizedSummary.trim())
    return explicitSanitizedSummary.trim();
  let cleaned = rawText.trim();
  for (const pat of RAW_SENSORY_PATTERNS) cleaned = cleaned.replace(pat, '');
  cleaned = cleaned.replace(/[，、；]{2,}/g, '，').replace(/^[，、；\s]+|[，、；\s]+$/g, '');
  return cleaned || '关系与信任阶段推进（已按双轨策略脱敏感官细节）';
}

function projectTemporalRecordText(params: {
  pos: number;
  chapterId?: unknown;
  distributionMode?: unknown;
  canonMemoryPolicy?: unknown;
  rawText: string;
  sanitizedText?: unknown;
  fallbackText?: string;
  positionMap: ReadonlyMap<string, ChapterPositionInfo>;
  fullCanonMergeActive: boolean;
}):
  | { skipped: true }
  | { skipped: false; text: string; isSanitized: boolean; srcInfo?: ChapterPositionInfo } {
  const srcInfo =
    typeof params.chapterId === 'string' ? params.positionMap.get(params.chapterId) : undefined;
  const isInternalSource =
    params.distributionMode === 'internal_unlocked' ||
    srcInfo?.distributionMode === 'internal_unlocked' ||
    params.pos % 1 !== 0;
  const policy: CanonMemoryPolicy =
    (params.canonMemoryPolicy as CanonMemoryPolicy | undefined) ??
    srcInfo?.canonMemoryPolicy ??
    (params.fullCanonMergeActive ? 'full_canon_merge' : 'facts_only_sanitized');

  if (!params.fullCanonMergeActive && isInternalSource && policy === 'isolated_if_branch') {
    return { skipped: true };
  }
  const explicitSanitized =
    typeof params.sanitizedText === 'string' ? params.sanitizedText : undefined;
  if (!params.fullCanonMergeActive && isInternalSource && policy === 'facts_only_sanitized') {
    return {
      skipped: false,
      text: sanitizeInterludeFactSummary(params.rawText, explicitSanitized),
      isSanitized: true,
      srcInfo,
    };
  }
  return {
    skipped: false,
    text: pickText(params.rawText, explicitSanitized, params.fallbackText),
    isSanitized: false,
    srcInfo,
  };
}

export function scanEntitiesInManuscript(
  text: string,
  cards: readonly RawAssetCard[],
): Map<string, string[]> {
  const hits = new Map<string, string[]>();
  if (!text || !text.trim()) return hits;
  const lowerText = text.toLowerCase();

  for (const card of cards) {
    const { id, name: primaryName } = normalizeCardIdentity(card);
    if (!id || !primaryName) continue;
    const terms = new Set<string>();
    if (primaryName.length >= 2) terms.add(primaryName);
    for (const alias of [...(card.basics?.aliases ?? []), ...(card.identity?.aliases ?? [])]) {
      if (typeof alias === 'string' && alias.trim().length >= 2) terms.add(alias.trim());
    }
    for (const masq of card.masqueradeIdentities ?? []) {
      if (typeof masq.codename === 'string' && masq.codename.trim().length >= 2)
        terms.add(masq.codename.trim());
    }
    const matched = Array.from(terms).filter((term) =>
      /^[\x00-\x7F]+$/.test(term) ? lowerText.includes(term.toLowerCase()) : text.includes(term),
    );
    if (matched.length > 0) hits.set(id, matched);
  }
  return hits;
}

export function buildEpisodeIdToOrdinalMap(
  rawEpisodes: readonly Record<string, unknown>[],
): Map<string, number> {
  const map = new Map<string, number>();
  rawEpisodes.forEach((ep, idx) => {
    const id = resolveEpisodeId(ep);
    if (id) map.set(id, resolveEpisodeOrdinal(ep, idx));
  });
  return map;
}

export function findActiveEpisode(
  activeChapter: ExtendedNovelChapterMeta | null,
  chapterInfo: ChapterPositionInfo | null,
  rawEpisodes: readonly Record<string, unknown>[],
): Record<string, unknown> | null {
  if (!activeChapter || !chapterInfo) return null;
  if (activeChapter.episodeId) {
    const byId = rawEpisodes.find((ep) => resolveEpisodeId(ep) === activeChapter.episodeId);
    if (byId) return byId;
  }
  if (chapterInfo.chapterKind === 'mainline') {
    return (
      rawEpisodes.find(
        (ep, idx) => resolveEpisodeOrdinal(ep, idx) === chapterInfo.mainlineOrdinal,
      ) ?? null
    );
  }
  return null;
}

export function buildCharacterNameByIdMap(cards: readonly RawAssetCard[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const card of cards) {
    const { strictId, name } = normalizeCardIdentity(card);
    if (strictId && name) map.set(strictId, name);
    if (name) map.set(name, name);
  }
  return map;
}

// ── 6 Pure Card Projections + Effective Rule Summary ──

export function projectAlignedCharacters(
  ctx: HorizonProjectionContext,
  params: {
    activeEpisode: Record<string, unknown> | null;
    rawAssetCards: readonly RawAssetCard[];
    textEntityHits: ReadonlyMap<string, string[]>;
    rawEpisodes: readonly Record<string, unknown>[];
    memoryEntries: readonly Record<string, unknown>[];
    ipcStateByCardName: Record<string, { state: string; chapterLabel?: string }>;
    characterNameById: ReadonlyMap<string, string>;
    pov?: 'author' | 'chapter' | 'reader';
    sceneAgendaSubtexts?: readonly SceneAgendaSubtextItem[];
    activeActorClocks?: readonly ActorAgendaClock[];
  },
): AlignedCharacterCardView[] {
  const {
    chapterInfo,
    positionMap,
    episodeIdToOrdinal,
    maxTimelinePosition,
    fullCanonMergeActive,
  } = ctx;
  const {
    activeEpisode,
    rawAssetCards,
    textEntityHits,
    rawEpisodes,
    memoryEntries,
    ipcStateByCardName,
    characterNameById,
    pov = 'chapter',
    sceneAgendaSubtexts,
    activeActorClocks,
  } = params;
  if (!chapterInfo) return [];
  const outlineTextBlob = activeEpisode ? JSON.stringify(activeEpisode) : '';

  const charCards = rawAssetCards.filter((c) => {
    if (!isCardVisibleToPov(c, pov)) return false;
    const t = normalizeCardIdentity(c).cardType || 'character';
    return t === 'character' || t === 'persona' || t === 'npc' || Boolean(c.masqueradeIdentities);
  });

  const presentPreliminary: Array<{
    card: RawAssetCard;
    id: string;
    name: string;
    inText: boolean;
    inOutline: boolean;
    matchedTerms: string[];
  }> = [];

  for (const card of charCards) {
    const { id, name } = normalizeCardIdentity(card);
    if (!id || !name) continue;
    const matchedTerms = textEntityHits.get(id) ?? [];
    const inText = matchedTerms.length > 0;
    const inOutline =
      outlineTextBlob.length > 0 &&
      (outlineTextBlob.includes(name) || outlineTextBlob.includes(id));
    if (inText || inOutline)
      presentPreliminary.push({ card, id, name, inText, inOutline, matchedTerms });
  }

  if (presentPreliminary.length === 0 && charCards.length > 0) {
    const leads = charCards.filter((c) =>
      ['protagonist', 'lead', 'deuteragonist', '女主', '男主'].includes(
        pickText(c.roleType, c.basics?.roleType).toLowerCase(),
      ),
    );
    for (const card of leads.length > 0 ? leads.slice(0, 3) : charCards.slice(0, 2)) {
      const { id, name } = normalizeCardIdentity(card);
      if (id && name)
        presentPreliminary.push({
          card,
          id,
          name,
          inText: false,
          inOutline: false,
          matchedTerms: [],
        });
    }
  }

  const presentNames = presentPreliminary.map((p) => p.name);

  return presentPreliminary.map(({ card, id, name, inText, inOutline, matchedTerms }) => {
    const nonMetaStatus =
      card.status && !['draft', 'active', 'locked', 'deprecated'].includes(card.status)
        ? card.status
        : undefined;
    let latestState = pickText(
      card.currentState,
      nonMetaStatus,
      card.basics?.status,
      card.details?.recentState,
      card.details?.currentState,
      card.summary,
      card.description,
      card.personality?.surface,
    );
    let latestChapterLabel: string | undefined;
    let latestPos = 0;
    let latestSanitized = false;

    rawEpisodes.forEach((ep, idx) => {
      const epOrd = resolveEpisodeOrdinal(ep, idx);
      if (epOrd > maxTimelinePosition) return;
      const progs = Array.isArray(ep.character_progressions)
        ? (ep.character_progressions as Array<Record<string, unknown>>)
        : [];
      for (const p of progs) {
        const target = pickText(p.character, p.characterId, p.character_id, p.name);
        const stateDesc = pickText(p.end_state, p.to, p.progression, p.change, p.arc);
        if ((target === name || target === id) && stateDesc && epOrd >= latestPos) {
          latestPos = epOrd;
          latestState = stateDesc;
          latestChapterLabel = String(epOrd);
          latestSanitized = false;
        }
      }
    });

    for (const ts of card.temporalStates ?? []) {
      const pos = parseChapterTimelinePosition(ts.chapter, positionMap, episodeIdToOrdinal);
      if (pos === null || pos > maxTimelinePosition) continue;
      const projected = projectTemporalRecordText({
        pos,
        distributionMode: ts.distributionMode,
        canonMemoryPolicy: ts.canonMemoryPolicy,
        rawText: ts.state ?? '',
        sanitizedText: ts.sanitizedState,
        fallbackText: latestState,
        positionMap,
        fullCanonMergeActive,
      });
      if (!projected.skipped && pos >= latestPos) {
        latestPos = pos;
        latestState = projected.text || latestState;
        latestSanitized = projected.isSanitized;
        latestChapterLabel = String(pos);
      }
    }

    for (const rawMem of memoryEntries) {
      const memText = pickText(rawMem.content, rawMem.summary);
      if (!memText || (!memText.includes(name) && rawMem.entityId !== id)) continue;
      const pos = parseChapterTimelinePosition(
        rawMem.chapterId ?? rawMem.chapter ?? rawMem.episodeRef ?? rawMem.sourceChapter,
        positionMap,
        episodeIdToOrdinal,
      );
      if (pos === null || pos > maxTimelinePosition) continue;
      const projected = projectTemporalRecordText({
        pos,
        chapterId: rawMem.chapterId,
        distributionMode: rawMem.distributionMode,
        canonMemoryPolicy: rawMem.canonMemoryPolicy,
        rawText: memText,
        sanitizedText: rawMem.sanitizedSummary,
        positionMap,
        fullCanonMergeActive,
      });
      if (!projected.skipped && pos >= latestPos) {
        latestPos = pos;
        latestState = projected.text;
        latestSanitized = projected.isSanitized;
        latestChapterLabel = projected.srcInfo?.displayNumber ?? String(pos);
      }
    }

    const ipcHit = ipcStateByCardName[name];
    if (ipcHit?.state) {
      const ipcPos = parseChapterTimelinePosition(
        ipcHit.chapterLabel,
        positionMap,
        episodeIdToOrdinal,
      );
      if (ipcPos === null || (ipcPos <= maxTimelinePosition && ipcPos >= latestPos)) {
        latestState = ipcHit.state;
        latestChapterLabel = ipcHit.chapterLabel ?? latestChapterLabel;
      }
    }

    const masquerades: AlignedMasqueradeView[] = (card.masqueradeIdentities ?? [])
      .filter((m) => typeof m.codename === 'string' && m.codename.trim().length > 0)
      .map((m, mIdx) => {
        const revealPos = parseChapterTimelinePosition(
          m.revealedAtChapter ?? m.plannedRevealEpisodeRef,
          positionMap,
          episodeIdToOrdinal,
        );
        const rawExposed =
          m.status === 'exposed' || m.status === 'revealed' || m.status === 'publicly_revealed';
        const isExposedAtHorizon =
          revealPos !== null
            ? revealPos <= maxTimelinePosition && (rawExposed || m.revealedAtChapter !== undefined)
            : false;

        const explicitKnown = new Set<string>(
          (m.knownByCharacterRefs ?? m.knownByCharacterIds ?? [])
            .map((ref) => characterNameById.get(ref) ?? ref)
            .filter((n) => n && n !== name),
        );
        const explicitUnknown = new Set<string>();

        if (isExposedAtHorizon) {
          for (const pName of presentNames) if (pName !== name) explicitKnown.add(pName);
          explicitUnknown.clear();
        } else {
          for (const pName of presentNames)
            if (pName !== name && !explicitKnown.has(pName)) explicitUnknown.add(pName);
        }

        return {
          id: pickText(m.id, m.personaId) || `${id}-masq-${mIdx}`,
          codename: String(m.codename).trim(),
          publicPersona: pickText(m.publicPersona, m.publicMask),
          isExposedAtHorizon,
          exposedChapterOrdinal:
            isExposedAtHorizon && revealPos !== null ? Math.floor(revealPos) : undefined,
          knownByNames: Array.from(explicitKnown),
          unknownToNames: Array.from(explicitUnknown),
        };
      });

    const speech = pickText(
      card.speechStyle,
      card.dialogueStyle,
      card.voice?.speechStyle,
      card.personality?.speechStyle,
    );
    const oocSummary = Array.isArray(card.desireAndBottomline?.oocAnchors)
      ? card.desireAndBottomline.oocAnchors.filter(Boolean).slice(0, 2).join('；')
      : '';
    const bottomLine = pickText(
      card.bottomLine,
      card.personality?.bottomLine,
      oocSummary,
      card.desireAndBottomline?.coreDesire,
    );

    const cardMisalignmentCue = (() => {
      const m = card.dramaticMisalignment;
      if (!m) return undefined;
      const inner = pickText(m.innerTraitOrSkill);
      const outer = pickText(m.outerRoleOrContext);
      const payoff = pickText(m.expectedIronyPayoff);
      const parts = [inner && outer ? `${inner} ↔ ${outer}` : inner || outer, payoff].filter(
        Boolean,
      );
      return parts.length > 0 ? parts.join(' · ') : undefined;
    })();

    const backendSubtext = sceneAgendaSubtexts?.find(
      (item) => item.actorId === id || item.actorName === name,
    );
    const matchedClock = activeActorClocks?.find(
      (clock) => clock.actorId === id || clock.actorName === name,
    );
    const activeTier: 'S' | 'A' | null =
      backendSubtext?.tier ??
      matchedClock?.tier ??
      (card.characterTier === 'S' || card.characterTier === 'A' ? card.characterTier : null);

    let agendaSubtext: AlignedActorSubtextView | undefined;
    if (backendSubtext) {
      agendaSubtext = {
        tier: backendSubtext.tier,
        publicStance: backendSubtext.publicStance,
        privateScheme: backendSubtext.privateScheme,
        blindSpots: backendSubtext.cognitiveBlindSpots ?? [],
        localSuperiorityCards: backendSubtext.localSuperiorityCards ?? [],
        dramaticMisalignmentCue: backendSubtext.dramaticMisalignmentCue ?? cardMisalignmentCue,
      };
    } else if (matchedClock) {
      agendaSubtext = {
        tier: matchedClock.tier,
        publicStance: matchedClock.publicStance,
        privateScheme: matchedClock.privateScheme,
        blindSpots: [],
        localSuperiorityCards: matchedClock.activeSuperiorityChips ?? [],
        dramaticMisalignmentCue: cardMisalignmentCue,
      };
    } else if (activeTier) {
      const privateScheme = pickText(card.npcAutonomy?.independentAgenda);
      const publicStance = pickText(card.personality?.surface, card.basics?.identity, card.summary);
      const superiority = pickText(card.npcAutonomy?.localSuperiority);
      if (privateScheme || cardMisalignmentCue) {
        agendaSubtext = {
          tier: activeTier,
          publicStance,
          privateScheme,
          blindSpots: [],
          localSuperiorityCards: superiority ? [superiority] : [],
          dramaticMisalignmentCue: cardMisalignmentCue,
        };
      }
    }

    return {
      id,
      name,
      roleType: card.roleType ?? card.basics?.roleType,
      lockMode: resolveCardLockMode(card),
      inText,
      inOutline,
      matchedTerms,
      stateAtHorizon: latestState,
      stateSourceChapter: latestChapterLabel,
      isSanitizedFromInterlude: latestSanitized,
      speechAndBottomLine: [speech, bottomLine].filter(Boolean).join(' · ') || undefined,
      masquerades,
      ...(agendaSubtext ? { agendaSubtext } : {}),
    };
  });
}

export function projectAlignedRelationships(
  ctx: HorizonProjectionContext,
  params: {
    alignedCharacters: readonly AlignedCharacterCardView[];
    rawGraph: unknown;
    characterNameById: ReadonlyMap<string, string>;
    ipcRelations: readonly AlignedRelationshipView[];
  },
): AlignedRelationshipView[] {
  const {
    chapterInfo,
    positionMap,
    episodeIdToOrdinal,
    maxTimelinePosition,
    fullCanonMergeActive,
  } = ctx;
  const { alignedCharacters, rawGraph, characterNameById, ipcRelations } = params;
  if (!chapterInfo) return [];

  const presentNames = new Set(alignedCharacters.map((c) => c.name));
  const presentIds = new Set(alignedCharacters.map((c) => c.id));
  const pairLatest = new Map<string, AlignedRelationshipView & { pos: number }>();

  for (const edge of unwrapCollection<Record<string, unknown>>(rawGraph, [
    'edges',
    'relationships',
  ])) {
    const rawFrom = pickText(edge.from, edge.source, edge.characterA);
    const rawTo = pickText(edge.to, edge.target, edge.characterB);
    const fromName = characterNameById.get(rawFrom) ?? rawFrom;
    const toName = characterNameById.get(rawTo) ?? rawTo;
    if (!fromName || !toName) continue;

    const matchesPresent =
      presentNames.size <= 1
        ? presentNames.has(fromName) ||
          presentNames.has(toName) ||
          presentIds.has(rawFrom) ||
          presentIds.has(rawTo)
        : (presentNames.has(fromName) || presentIds.has(rawFrom)) &&
          (presentNames.has(toName) || presentIds.has(rawTo));
    if (presentNames.size > 0 && !matchesPresent) continue;

    const basePos =
      parseChapterTimelinePosition(
        edge.sinceChapter ?? edge.establishedChapter ?? edge.chapterRef ?? 0,
        positionMap,
        episodeIdToOrdinal,
      ) ?? 0;

    let chosenLabel =
      basePos <= maxTimelinePosition ? pickText(edge.relation, edge.type, edge.label) : '';
    let chosenSummary =
      basePos <= maxTimelinePosition ? pickText(edge.summary, edge.description, edge.dynamic) : '';
    let chosenPos = basePos <= maxTimelinePosition ? basePos : -1;
    let chosenDisplay = basePos <= maxTimelinePosition && basePos > 0 ? String(basePos) : undefined;
    let chosenSanitized = false;

    const milestonesRaw = edge.milestones ?? edge.history;
    for (const ms of Array.isArray(milestonesRaw)
      ? (milestonesRaw as Array<Record<string, unknown>>)
      : []) {
      const msPos = parseChapterTimelinePosition(
        ms.chapterId ?? ms.chapter ?? ms.displayNumber,
        positionMap,
        episodeIdToOrdinal,
      );
      if (msPos === null || msPos > maxTimelinePosition) continue;
      const projected = projectTemporalRecordText({
        pos: msPos,
        chapterId: ms.chapterId,
        distributionMode: ms.distributionMode,
        canonMemoryPolicy: ms.canonMemoryPolicy,
        rawText: pickText(ms.summary, ms.rawDetail, chosenSummary),
        sanitizedText: ms.sanitizedSummary,
        positionMap,
        fullCanonMergeActive,
      });
      if (!projected.skipped && msPos >= chosenPos) {
        chosenPos = msPos;
        chosenLabel = pickText(ms.relation, ms.label, chosenLabel);
        chosenSummary = projected.text;
        chosenSanitized = projected.isSanitized;
        chosenDisplay = pickText(ms.displayNumber, projected.srcInfo?.displayNumber, msPos);
      }
    }

    if (chosenPos >= 0 && (chosenLabel || chosenSummary)) {
      const key = `${fromName}::${toName}`;
      const rawNavRef = edge.navigationRef as Record<string, unknown> | undefined;
      pairLatest.set(key, {
        id: pickText(edge.id) || key,
        fromName,
        toName,
        relationLabel: chosenLabel || '关联',
        summary: chosenSummary,
        chapterOrdinal: chosenPos > 0 ? Math.floor(chosenPos) : undefined,
        chapterDisplay: chosenDisplay,
        isSanitizedFromInterlude: chosenSanitized,
        navigationRef: edge.navigationRef as AtlasSourceNavigationSelector | undefined,
        sourceChapterId: pickText(rawNavRef?.chapterId) || undefined,
        pos: chosenPos,
      });
    }
  }

  for (const ipcRel of ipcRelations) {
    const matchesPresent =
      presentNames.size <= 1
        ? presentNames.has(ipcRel.fromName) || presentNames.has(ipcRel.toName)
        : presentNames.has(ipcRel.fromName) && presentNames.has(ipcRel.toName);
    if (presentNames.size > 0 && !matchesPresent) continue;
    const key = `${ipcRel.fromName}::${ipcRel.toName}`;
    const existing = pairLatest.get(key);
    const relPos = ipcRel.chapterOrdinal ?? 0;
    if (!existing || relPos >= existing.pos) pairLatest.set(key, { ...ipcRel, pos: relPos });
  }

  return Array.from(pairLatest.values()).map(({ pos: _pos, ...view }) => view);
}

export function projectActiveSuppressions(
  ctx: HorizonProjectionContext,
  rawAssetCards: readonly RawAssetCard[],
  activeEpisodeId?: string,
): ActiveSuppressionAlert[] {
  const { chapterInfo, positionMap, episodeIdToOrdinal } = ctx;
  if (!chapterInfo) return [];
  const currentPos = chapterInfo.timelinePosition;
  const currentMainline = chapterInfo.mainlineOrdinal;
  const alerts: ActiveSuppressionAlert[] = [];

  for (const card of rawAssetCards) {
    const arcs = card.suppressionArcs ?? [];
    if (arcs.length === 0) continue;
    const { id: cardId, name: cardName } = normalizeCardIdentity(card);
    arcs.forEach((arc, idx) => {
      const fromPos = parseChapterTimelinePosition(
        arc.fromEpisodeId,
        positionMap,
        episodeIdToOrdinal,
      );
      const toPos = parseChapterTimelinePosition(arc.toEpisodeId, positionMap, episodeIdToOrdinal);
      const derivedRange =
        arc.fromEpisodeId && arc.toEpisodeId
          ? `${arc.fromEpisodeId}–${arc.toEpisodeId}`
          : pickText(arc.fromEpisodeId, arc.toEpisodeId);
      const rangeStr = pickText(arc.suppressedAtEpisodeRange, derivedRange);
      const isFlagActive = arc.currentlyActive === true || arc.active === true;
      const bounds =
        fromPos !== null && toPos !== null
          ? { start: Math.min(fromPos, toPos), end: Math.max(fromPos, toPos) }
          : fromPos !== null && !arc.toEpisodeId && isFlagActive
            ? { start: fromPos, end: Number.POSITIVE_INFINITY }
            : parseEpisodeRangeBounds(rangeStr, episodeIdToOrdinal);

      const rangeTokens = rangeStr
        .split(/[,，、;；\s]+/)
        .map((tok) => tok.trim())
        .filter(Boolean);
      const exactRangeHit = Boolean(activeEpisodeId && rangeTokens.includes(activeEpisodeId));
      const isActive = bounds
        ? (currentPos >= bounds.start && currentPos <= bounds.end) ||
          (currentMainline >= bounds.start && currentMainline <= bounds.end)
        : Boolean(exactRangeHit || (isFlagActive && !rangeStr));

      if (isActive) {
        const forbiddenNote =
          Array.isArray(arc.forbiddenCapabilities) && arc.forbiddenCapabilities.length > 0
            ? `禁用：${arc.forbiddenCapabilities.join('、')}`
            : '';
        const fallbackReason = [arc.triggerCondition, forbiddenNote, arc.protagonistFallbackMeans]
          .map((s) => pickText(s))
          .filter(Boolean)
          .join(' · ');
        alerts.push({
          id: pickText(arc.id, arc.arcId) || `${cardId}-supp-${idx}`,
          cardId,
          cardName,
          arcName: pickText(arc.name, arc.title, cardName),
          reason: pickText(arc.reason, fallbackReason),
          rangeLabel:
            fromPos !== null && toPos !== null
              ? `#${Math.floor(fromPos)}–#${Math.floor(toPos)}`
              : rangeStr || `#${currentMainline}`,
          recoveryCondition: pickText(arc.recoveryCondition, arc.breakthroughCondition),
        });
      }
    });
  }
  return alerts;
}

export function projectAlignedPropsAndLocations(
  ctx: HorizonProjectionContext,
  activeEpisode: Record<string, unknown> | null,
  rawAssetCards: readonly RawAssetCard[],
  textEntityHits: ReadonlyMap<string, string[]>,
  pov: 'author' | 'chapter' | 'reader' = 'chapter',
): AlignedPropOrLocationView[] {
  const { chapterInfo, positionMap, episodeIdToOrdinal, maxTimelinePosition } = ctx;
  if (!chapterInfo) return [];
  const outlineBlob = activeEpisode ? JSON.stringify(activeEpisode) : '';
  const out: AlignedPropOrLocationView[] = [];

  for (const card of rawAssetCards) {
    if (!isCardVisibleToPov(card, pov)) continue;
    const { id, name, cardType, rawCardType } = normalizeCardIdentity(card);
    if (
      !cardType ||
      cardType === 'character' ||
      cardType === 'persona' ||
      cardType === 'npc' ||
      !id ||
      !name
    )
      continue;
    const inText = (textEntityHits.get(id)?.length ?? 0) > 0;
    const inOutline =
      outlineBlob.length > 0 && (outlineBlob.includes(name) || outlineBlob.includes(id));
    if (!inText && !inOutline) continue;

    let stateSummary = pickText(card.currentState, card.status, card.summary, card.description);
    for (const ts of card.temporalStates ?? []) {
      const pos = parseChapterTimelinePosition(ts.chapter, positionMap, episodeIdToOrdinal);
      if (pos !== null && pos <= maxTimelinePosition && ts.state) stateSummary = ts.state;
    }
    out.push({ id, name, cardType: rawCardType || 'prop', inText, inOutline, stateSummary });
  }
  return out;
}

export function projectPendingPromises(
  ctx: HorizonProjectionContext,
  activeEpisode: Record<string, unknown> | null,
  rawRegistry: unknown,
): AlignedPromiseItemView[] {
  const { chapterInfo, positionMap, episodeIdToOrdinal, maxTimelinePosition } = ctx;
  if (!chapterInfo) return [];
  const items: AlignedPromiseItemView[] = [];

  if (activeEpisode) {
    const appendEpisodeItems = (
      entries: unknown,
      prefix: string,
      kind: 'planted' | 'payoff_due',
    ) => {
      if (!Array.isArray(entries)) return;
      entries.forEach((entry, idx) => {
        const rec =
          entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : undefined;
        const text =
          typeof entry === 'string' ? entry.trim() : pickText(rec?.description, rec?.content);
        if (text)
          items.push({
            id: `${prefix}-${idx}`,
            content: text,
            kind,
            sourceLabel: `#${chapterInfo.displayNumber}`,
          });
      });
    };
    appendEpisodeItems(activeEpisode.payoffs, 'ep-payoff', 'payoff_due');
    appendEpisodeItems(activeEpisode.foreshadowing, 'ep-fore', 'planted');
  }

  const rawPromises = unwrapCollection<Record<string, unknown>>(rawRegistry, ['promises']);
  const rawBeats = unwrapCollection<Record<string, unknown>>(rawRegistry, ['beats']);
  const rawArrangements = unwrapCollection<Record<string, unknown>>(rawRegistry, ['arrangements']);

  rawPromises.forEach((pr, idx) => {
    if (pr.status === 'abandoned') return;
    const prId = pickText(pr.id);
    const ownRows = [...rawArrangements, ...rawBeats].filter(
      (r) => prId && pickText(r.promiseId) === prId,
    );
    const plantRow = ownRows.find((r) => r.kind === 'plant') ?? ownRows[0];
    const payoffRow = ownRows.find((r) => r.kind === 'payoff');

    const plantedPos = parseChapterTimelinePosition(
      pr.plantedEpisodeRef ?? pr.plantedChapter ?? pr.introducedAt ?? plantRow?.episodeId,
      positionMap,
      episodeIdToOrdinal,
    );
    if (plantedPos !== null && plantedPos > maxTimelinePosition) return;

    const resolvedPos = parseChapterTimelinePosition(
      pr.resolvedEpisodeRef ??
        pr.resolvedChapter ??
        (pr.status === 'fulfilled' ? payoffRow?.episodeId : undefined),
      positionMap,
      episodeIdToOrdinal,
    );
    if (
      (pr.status === 'resolved' || pr.status === 'fulfilled') &&
      (resolvedPos === null || resolvedPos <= maxTimelinePosition)
    ) {
      return;
    }

    const targetPos = parseChapterTimelinePosition(
      pr.expectedPayoffEpisodeRef ??
        pr.payoffChapter ??
        pr.deadlineEpisodeId ??
        payoffRow?.episodeId,
      positionMap,
      episodeIdToOrdinal,
    );
    const prTitle = pickText(pr.title);
    const prSummary = pickText(pr.summary);
    const combinedCanonical =
      prTitle && prSummary && prTitle !== prSummary
        ? `${prTitle}：${prSummary}`
        : prTitle || prSummary;
    const content = pickText(pr.promise, combinedCanonical, pr.description, pr.content);
    if (!content) return;

    items.push({
      id: prId || `promise-${idx}`,
      content,
      kind:
        targetPos !== null && Math.floor(targetPos) === chapterInfo.mainlineOrdinal
          ? 'payoff_due'
          : 'planted',
      sourceLabel: plantedPos !== null ? `#${plantedPos}` : undefined,
    });
  });

  return items;
}

export function projectActiveGuardrails(
  worldSetting: unknown,
  rootGuardrails: unknown,
): ActiveWorldGuardrailView[] {
  const ws =
    worldSetting && typeof worldSetting === 'object'
      ? (worldSetting as Record<string, unknown>)
      : undefined;
  const wgRaw = ws?.world_guardrails ?? rootGuardrails;
  const list: ActiveWorldGuardrailView[] = unwrapCollection<Record<string, unknown>>(wgRaw, [
    'rules',
  ])
    .filter((r) => r.enabled !== false)
    .map(
      (r, idx): ActiveWorldGuardrailView => ({
        id: pickText(r.id) || `guardrail-${idx}`,
        title: pickText(r.title, r.name, r.rule),
        description: pickText(r.description, r.constraint, r.detail),
        severity: r.severity === 'warn' || r.enforcement === 'warn' ? 'warn' : 'hard_gate',
        category: typeof r.category === 'string' ? r.category : undefined,
      }),
    )
    .filter((r) => r.title || r.description);

  if (
    wgRaw &&
    typeof wgRaw === 'object' &&
    !Array.isArray(wgRaw) &&
    !Array.isArray((wgRaw as Record<string, unknown>).rules)
  ) {
    const wg = wgRaw as Record<string, Record<string, unknown> | undefined>;
    const addPillar = (
      pillar: Record<string, unknown> | undefined,
      requireExplicitTrue: boolean,
      item: ActiveWorldGuardrailView,
    ) => {
      if (pillar && (requireExplicitTrue ? pillar.enabled === true : pillar.enabled !== false))
        list.push(item);
    };
    const pA = wg.rationalAntagonistAndAntiSycophancy;
    addPillar(pA, false, {
      id: 'pillar-rational-antagonist',
      title: '反派有限理性 · 反讨好主角',
      description:
        pickText(pA?.defaultResourceHierarchyRule, pA?.notes) ||
        '反派按自身利益与信息边界行动，配角保有独立生存议程，禁止无缘由降智倒贴。',
      severity: 'hard_gate',
      category: 'universal',
    });
    const pB = wg.reversalThreeConditions;
    const minFore = typeof pB?.minForeshadowCount === 'number' ? pB.minForeshadowCount : 2;
    addPillar(pB, false, {
      id: 'pillar-reversal-three',
      title: `立场反转三条件（至少 ${minFore} 处伏笔）`,
      description:
        pickText(pB?.customBottomLine) ||
        '配角背叛、洗白或倒戈须满足利益/认知根本转移、前置伏笔充分且付出对等代价。',
      severity: 'hard_gate',
      category: 'universal',
    });
    const pC = wg.antiDeusExMachinaAndSanderson;
    addPillar(pC, false, {
      id: 'pillar-anti-deus-ex',
      title: '防机械降神 · 桑德森定律',
      description:
        pickText(pC?.notes) ||
        '死局破局严禁临时空降未铺垫的新外挂或救兵，优先挖掘既有能力边界与代价。',
      severity: 'hard_gate',
      category: 'universal',
    });
    const pD = wg.powerAndMapGuard;
    const anchors = Array.isArray(pD?.tierAnchors)
      ? (pD.tierAnchors as Array<Record<string, unknown>>)
          .slice(0, 2)
          .map((a) => `${pickText(a.tierName)}=${pickText(a.concreteBenchmark)}`)
          .filter((s) => s !== '=')
          .join('；')
      : '';
    addPillar(pD, true, {
      id: 'pillar-power-map',
      title: '战力物理标尺与换地图防崩',
      description:
        [pD?.ceilingSummary, anchors, pD?.crossTierRule]
          .map((s) => pickText(s))
          .filter(Boolean)
          .join(' · ') || '严守境界破坏力物理标尺与越阶代价，禁止换地图后战力通货膨胀。',
      severity: 'hard_gate',
      category: 'power',
    });
    const pE = wg.romanceAndPersonaGuard;
    addPillar(pE, true, {
      id: 'pillar-romance-persona',
      title: '情感博弈防恋爱脑与防强行误会',
      description:
        pickText(pE?.intimacyPersonaAnchor) ||
        '亲密互动保持角色原有声线与性格底色，禁止靠“长嘴不解释”硬拖误会。',
      severity: 'warn',
      category: 'romance',
    });
    const pF = wg.canonAndRuleGuard;
    addPillar(pF, true, {
      id: 'pillar-canon-rule',
      title: '底层铁律与蝴蝶效应守恒',
      description:
        pickText(pF?.butterflyConservationRule) ||
        '核心怪谈真规则与世界不可逆大事件保持锁死，改动支线须承担蝴蝶效应代价。',
      severity: 'hard_gate',
      category: 'canon',
    });
  }

  return list;
}

export function computeEffectiveRulesSummary(
  writingRules: WritingRulesConfig,
  chapterOverrides: ChapterRuleOverrides,
): EffectiveChapterRulesSummary {
  const overrideKeys = Object.entries(chapterOverrides).filter(
    ([key, val]) =>
      key !== 'pinnedCardIds' && key !== 'pinnedPromiseIds' && val !== undefined && val !== null,
  );
  return {
    bookDistributionProfile: writingRules.bookDistributionProfile,
    povMode: chapterOverrides.povMode ?? writingRules.cameraDiscipline.pov.mode,
    cameraDistance:
      chapterOverrides.cameraDistance ?? writingRules.cameraDiscipline.pov.cameraDistance,
    eventSpeed: chapterOverrides.eventSpeed ?? writingRules.cameraDiscipline.pacing.eventSpeed,
    expansion: chapterOverrides.expansion ?? writingRules.cameraDiscipline.pacing.expansion,
    endingDiscipline:
      chapterOverrides.endingDiscipline ?? writingRules.cameraDiscipline.pacing.endingDiscipline,
    fiveStageStyle: writingRules.fiveStageStyle,
    hasChapterOverrides: overrideKeys.length > 0,
    overrideCount: overrideKeys.length,
  };
}
