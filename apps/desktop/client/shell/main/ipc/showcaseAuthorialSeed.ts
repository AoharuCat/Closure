import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  DEFAULT_DEPICTION_COOLDOWN_CHAPTERS,
  EPISTEMIC_ACQUISITION_TIERS,
  EPISTEMIC_TIER_RANK,
  chapterSwipesSnapshotSchema,
  foldPathForDenyOrKey,
  hindsightDirectiveSchema,
  hindsightMemoryUnitSchema,
  hindsightMentalModelSchema,
  macroReviewReportSchema,
} from '@closure/shared-contracts';
import type * as SC from '@closure/shared-contracts';
import {
  getProjectById,
  SHOWCASE_SANDBOX_PROJECT_ID,
} from '@closure/storage-engine/db/projectRepository';
import {
  POV_KNOWLEDGE_VERBS,
  type PovKnowledgeEventRecord,
  type ProjectedCharacterKnowledge,
} from '@closure/storage-engine/db/projectLedgerPovAudit';
import { resolveNarrativeOrderMap } from '@closure/storage-engine/db/projectLedgerTemporal';
import { sanitizeChapterIdForSwipeFile } from '@closure/storage-engine/fs/chapterSwipesStore';
import { getLogger } from '@closure/shell-core/logger';
import { assertSafePath, assertStrictlyInside } from '@closure/shell-core/core/pathGuard';
import { isShowcaseSandboxTarget } from '@closure/shell-core/core/showcaseSandboxPolicy';
import type { HindsightListResult, HindsightTimelineEntry } from './hindsightMemoryIpc';
import type {
  MacroBackfillProgress,
  MacroReviewListItemDto,
} from '../runtime/macroReviewHostService';
import { registerProjectLifecycleTeardownHook } from './projectLifecycle';

export const SHOWCASE_AUTHORIAL_SEED_FILENAME = 'showcase-authorial-seed.json';
export const SHOWCASE_AUTHORIAL_SEED_MAX_BYTES = 32 * 1024;
export const SHOWCASE_WAVE_NEW_RELATIVE_FILES = [
  '.closure/showcase-authorial-seed.json',
  '.closure/atlas-sync-conflicts.json',
  'settings/style-exemplars.json',
] as const;
const V1_CORE =
  'project.yaml settings/writing-rules.json maps/atlas.json .closure/showcase-replay.json';
const V1_OPT =
  '.closure/setting/card-schema.yaml .closure/showcase-world-seed.json .closure/showcase-materials-decon-seed.json .closure/showcase-visual-director-seed.json';
export const SHOWCASE_V1_COPY_FILES = V1_CORE.split(' ');
export const SHOWCASE_V1_OPTIONAL_FILES = [
  ...V1_OPT.split(' '),
  ...SHOWCASE_WAVE_NEW_RELATIVE_FILES,
];
export const SHOWCASE_V2_CHAPTER_FILES = 'chapters/ch01.md chapters/ch02.md chapters/sp01.md'.split(
  ' ',
);

const SP_RE = /^sp0*1(?:\.md)?$/i;
const POV_VERBS: ReadonlySet<string> = new Set(POV_KNOWLEDGE_VERBS);
const TIMELINE_KEYS =
  'unitId supersededBy canonicalKey domain scope ratingScope status content proofCount locked updatedAtMs'.split(
    ' ',
  ) as ReadonlyArray<keyof HindsightTimelineEntry>;
const hasSp = (v: string | null | undefined): boolean => Boolean(v && SP_RE.test(v));
const normKey = (p: string): string => foldPathForDenyOrKey(path.resolve(p.trim()));
const rec = z.record(z.string(), z.unknown());
const posInt = z.number().int().min(1);

const seedSchema = z.object({
  schemaVersion: z.literal(1),
  projectId: z.literal(SHOWCASE_SANDBOX_PROJECT_ID),
  allowAdult: z.literal(false),
  depictionExposure: z.object({
    totalChapters: posInt,
    indexedChapters: posInt,
    cooldownChapters: posInt,
    items: z.array(rec).min(1),
  }),
  driftLedger: rec,
  macroReview: z.object({
    items: z.array(z.looseObject({ report: macroReviewReportSchema })).min(1),
  }),
  worldEpistemic: z.object({
    asOfStoryTime: z.number().int().nullable(),
    entries: z.array(rec).min(1),
    conflictRumors: z.array(rec),
    outdatedNpcAwareness: z.array(rec),
  }),
  hindsightMemories: z.object({
    directives: z.array(hindsightDirectiveSchema).min(1),
    activeUnits: z.array(hindsightMemoryUnitSchema).min(1),
    supersededUnits: z.array(hindsightMemoryUnitSchema),
    mentalModels: z.array(hindsightMentalModelSchema).min(1),
  }),
  draftSwipes: z.record(z.string(), chapterSwipesSnapshotSchema),
  chapterPovAudit: z.object({ events: z.array(rec).min(1) }),
});

type SeedBundle = {
  schemaVersion: 1;
  projectId: typeof SHOWCASE_SANDBOX_PROJECT_ID;
  allowAdult: false;
  depictionExposure: {
    totalChapters: number;
    indexedChapters: number;
    cooldownChapters: number;
    items: readonly SC.DepictionExposureItemDto[];
  };
  driftLedger: SC.GetDriftLedgerResult;
  macroReview: { items: readonly MacroReviewListItemDto[] };
  worldEpistemic: {
    asOfStoryTime: number | null;
    entries: readonly SC.WorldEpistemicEntryDto[];
    conflictRumors: readonly SC.WorldEpistemicConflictRumorDto[];
    outdatedNpcAwareness: readonly SC.WorldEpistemicOutdatedAwarenessDto[];
  };
  hindsightMemories: {
    directives: readonly SC.HindsightDirective[];
    activeUnits: readonly SC.HindsightMemoryUnit[];
    supersededUnits: readonly SC.HindsightMemoryUnit[];
    mentalModels: readonly SC.HindsightMentalModel[];
  };
  draftSwipes: Readonly<Record<string, SC.ChapterSwipesSnapshot>>;
  chapterPovAudit: { events: readonly PovKnowledgeEventRecord[] };
};
export type ShowcaseAuthorialSeedBundle = SeedBundle;

let cachedDirKey: string | null = null;
let cachedSeed: ShowcaseAuthorialSeedBundle | null = null;
export function clearShowcaseAuthorialSeedCache(): void {
  cachedDirKey = null;
  cachedSeed = null;
}
try {
  registerProjectLifecycleTeardownHook(() => clearShowcaseAuthorialSeedCache());
} catch {}

const isRegularSmallFile = (s: fs.Stats): boolean =>
  !s.isSymbolicLink() && s.isFile() && s.size <= SHOWCASE_AUTHORIAL_SEED_MAX_BYTES;

function readVerifiedSeedFile(activeDir: string): string | null {
  assertSafePath(activeDir);
  const closureDir = path.resolve(activeDir, '.closure');
  const seedPath = path.resolve(closureDir, SHOWCASE_AUTHORIAL_SEED_FILENAME);
  assertStrictlyInside(activeDir, closureDir);
  assertStrictlyInside(activeDir, seedPath);
  try {
    // sync-fs-allow: showcase readonly seed load
    const cStat = fs.lstatSync(closureDir);
    // sync-fs-allow: showcase readonly seed load
    const sStat = fs.lstatSync(seedPath);
    if (cStat.isSymbolicLink() || !cStat.isDirectory() || !isRegularSmallFile(sStat)) return null;
    // sync-fs-allow: showcase readonly seed load
    const realPath = fs.realpathSync.native(seedPath);
    assertStrictlyInside(activeDir, realPath);
    // sync-fs-allow: showcase readonly seed load
    if (!isRegularSmallFile(fs.lstatSync(realPath))) return null;
    // sync-fs-allow: showcase readonly seed load
    return fs.readFileSync(realPath, 'utf8');
  } catch {
    return null;
  }
}

const isBadMacroItem = (m: MacroReviewListItemDto): boolean => {
  const c = m.costEstimate;
  const u = m.actualUsage;
  const costSum =
    (u?.inputTokens ?? 0) +
    (u?.outputTokens ?? 0) +
    (c?.estimatedTotalTokens ?? 0) +
    (c?.estimatedInputTokens ?? 0) +
    (c?.estimatedOutputTokens ?? 0) +
    (c?.estimatedUsdLow ?? 0) +
    (c?.estimatedUsdHigh ?? 0);
  return (
    m.projectId !== SHOWCASE_SANDBOX_PROJECT_ID ||
    m.ratingScope !== 'general' ||
    m.report.ratingScope !== 'general' ||
    costSum !== 0 ||
    m.chunks.some((ch) => ch.chapterIds.some(hasSp))
  );
};
const isBadPovEvent = (e: PovKnowledgeEventRecord): boolean =>
  e.projectId !== SHOWCASE_SANDBOX_PROJECT_ID ||
  e.status !== 'confirmed' ||
  e.ratingScope !== 'general' ||
  !POV_VERBS.has(e.verb) ||
  !e.eventId ||
  !e.characterId ||
  !e.knowledgeKey ||
  hasSp(e.sourceChapterId);

function hasInvalidCostOrRating(b: ShowcaseAuthorialSeedBundle): boolean {
  const hs = b.hindsightMemories;
  const hsAll = [...hs.directives, ...hs.activeUnits, ...hs.supersededUnits, ...hs.mentalModels];
  const badSwipe = Object.entries(b.draftSwipes).some(
    ([k, s]) => hasSp(k) || hasSp(s.chapterId) || s.swipes.some((e) => e.ratingScope !== 'general'),
  );
  const badDep = b.depictionExposure.items.some(
    (i) => i.ratingScope !== 'general' || hasSp(i.lastChapterId) || i.chapterIds.some(hasSp),
  );
  return (
    b.allowAdult !== false ||
    b.projectId !== SHOWCASE_SANDBOX_PROJECT_ID ||
    b.macroReview.items.some(isBadMacroItem) ||
    badSwipe ||
    badDep ||
    b.driftLedger.allowAdult !== false ||
    b.driftLedger.recentEntries.some((e) => hasSp(e.chapterId)) ||
    b.worldEpistemic.conflictRumors.some((r) => hasSp(r.evidenceSceneId)) ||
    b.worldEpistemic.outdatedNpcAwareness.some((a) => hasSp(a.supersededAtChapterId)) ||
    hsAll.some((x) => x.ratingScope !== 'general') ||
    b.chapterPovAudit.events.some(isBadPovEvent)
  );
}

export function loadShowcaseAuthorialSeed(projectPath: string): ShowcaseAuthorialSeedBundle | null {
  try {
    const activeDirRaw = getProjectById(SHOWCASE_SANDBOX_PROJECT_ID)?.path;
    if (typeof activeDirRaw !== 'string' || !activeDirRaw.trim()) {
      clearShowcaseAuthorialSeedCache();
      return null;
    }
    const activeDir = path.resolve(activeDirRaw);
    const activeKey = normKey(activeDir);
    if (normKey(projectPath) !== activeKey) return null;
    if (cachedSeed && cachedDirKey === activeKey) return cachedSeed;
    const raw = readVerifiedSeedFile(activeDir);
    if (raw === null) return null;
    const parsed = seedSchema.safeParse(JSON.parse(raw));
    const bundle = parsed.success ? (parsed.data as unknown as ShowcaseAuthorialSeedBundle) : null;
    if (!bundle || hasInvalidCostOrRating(bundle)) {
      getLogger().warn('showcase authorial seed rejected by schema/invariant validator');
      return null;
    }
    cachedDirKey = activeKey;
    cachedSeed = bundle;
    return bundle;
  } catch (err) {
    getLogger().warn({ err }, 'showcase authorial seed load skipped');
    return null;
  }
}

export function resolveShowcaseDepictionExposureOrEmpty(
  projectPath: string,
  projectId: string,
  input: Partial<SC.ListDepictionExposureInput>,
): SC.ListDepictionExposureResult {
  const d = loadShowcaseAuthorialSeed(projectPath)?.depictionExposure;
  const items = (d?.items ?? [])
    .filter(
      (i) =>
        (!input.entityId || i.entityId === input.entityId) &&
        (!input.chapterId || i.chapterIds.includes(input.chapterId)) &&
        (!input.facetKind || i.facetKind === input.facetKind),
    )
    .map((i) => ({ ...i, chapterIds: [...i.chapterIds], chapterIndices: [...i.chapterIndices] }));
  return {
    projectId: d ? SHOWCASE_SANDBOX_PROJECT_ID : projectId,
    allowAdult: false,
    totalChapters: d?.totalChapters ?? 0,
    indexedChapters: d?.indexedChapters ?? 0,
    cooldownChapters: d?.cooldownChapters ?? DEFAULT_DEPICTION_COOLDOWN_CHAPTERS,
    totalItems: items.length,
    cooledDownCount: items.filter((i) => i.cooledDown).length,
    items,
  };
}

export function resolveShowcaseDriftLedger(
  projectPath: string,
  windowSize: number,
): SC.GetDriftLedgerResult | null {
  const d = loadShowcaseAuthorialSeed(projectPath)?.driftLedger;
  if (!d) return null;
  const clamped = Math.max(1, Math.min(20, Math.trunc(windowSize || d.windowSize)));
  return {
    ...structuredClone(d),
    allowAdult: false,
    windowSize: clamped,
    recentEntries: structuredClone(d.recentEntries.slice(-clamped)),
  };
}

export function resolveShowcaseEpistemicSummary(
  projectPath: string,
  input: Partial<SC.GetEpistemicSummaryInput>,
): SC.WorldEpistemicSummaryResult | null {
  const epi = loadShowcaseAuthorialSeed(projectPath)?.worldEpistemic;
  if (!epi) return null;
  const byC = <T extends { characterId: string }>(arr: readonly T[]) =>
    arr.filter((x) => !input.characterId || x.characterId === input.characterId);
  const cmp = (a: SC.WorldEpistemicEntryDto, b: SC.WorldEpistemicEntryDto) =>
    a.characterName.localeCompare(b.characterName) || a.factPath.localeCompare(b.factPath);
  const entries = byC(epi.entries)
    .map((e) => ({ ...e }))
    .sort(
      (a, b) =>
        EPISTEMIC_TIER_RANK[b.acquisitionTier] - EPISTEMIC_TIER_RANK[a.acquisitionTier] ||
        cmp(a, b),
    );
  const tierCounts = { ACTOR: 0, WITNESS: 0, INFERRED: 0, HEARSAY: 0, RUMOR_FALSE: 0 };
  const entriesByTier: Record<SC.EpistemicAcquisitionTier, SC.WorldEpistemicEntryDto[]> = {
    ACTOR: [],
    WITNESS: [],
    INFERRED: [],
    HEARSAY: [],
    RUMOR_FALSE: [],
  };
  for (const e of entries) {
    tierCounts[e.acquisitionTier] += 1;
    entriesByTier[e.acquisitionTier].push(e);
  }
  for (const t of EPISTEMIC_ACQUISITION_TIERS) entriesByTier[t].sort(cmp);
  const rumors = byC(epi.conflictRumors)
    .filter((r) => input.asOfStoryTime === undefined || r.storyTime <= input.asOfStoryTime)
    .map((r) => ({ ...r }));
  return {
    projectId: SHOWCASE_SANDBOX_PROJECT_ID,
    allowAdult: false,
    asOfStoryTime: input.asOfStoryTime ?? epi.asOfStoryTime,
    tierCounts,
    entriesByTier,
    entries,
    conflictRumors: rumors,
    outdatedNpcAwareness: byC(epi.outdatedNpcAwareness).map((a) => ({ ...a })),
  };
}

export function resolveShowcaseMacroReviewList(
  projectPath: string,
  scopeLevel?: SC.MacroReviewScopeLevel,
): {
  items: MacroReviewListItemDto[];
  unreadCount: number;
  backfillProgress: MacroBackfillProgress;
} | null {
  const seed = loadShowcaseAuthorialSeed(projectPath);
  if (!seed) return null;
  const items = seed.macroReview.items
    .filter((i) => !scopeLevel || i.scopeLevel === scopeLevel)
    .map((i) => structuredClone(i));
  const total = seed.depictionExposure.totalChapters;
  return {
    items,
    unreadCount: items.filter((i) => i.unread).length,
    backfillProgress: { done: total, total },
  };
}

export function resolveShowcaseHindsightListOrEmpty(
  projectPath: string,
  input: { domain?: SC.HindsightDomain; status?: SC.HindsightMemoryStatus | 'all' },
): HindsightListResult {
  const hs = loadShowcaseAuthorialSeed(projectPath)?.hindsightMemories;
  const byD = <T extends { domain: SC.HindsightDomain }>(arr?: readonly T[]) =>
    (arr ?? [])
      .filter((x) => !input.domain || x.domain === input.domain)
      .map((x) => structuredClone(x));
  const st = input.status;
  const activeUnits = !st || st === 'all' || st === 'active' ? byD(hs?.activeUnits) : [];
  const supersededUnits =
    !st || st === 'all' || st === 'superseded' ? byD(hs?.supersededUnits) : [];
  const timeline = [...activeUnits, ...supersededUnits]
    .sort((a, b) => b.updatedAtMs - a.updatedAtMs)
    .map((u) =>
      Object.fromEntries(TIMELINE_KEYS.map((k) => [k, u[k]])),
    ) as unknown as HindsightTimelineEntry[];
  return {
    sandboxShortCircuited: true,
    effectiveAllowAdult: false,
    directives: byD(hs?.directives),
    activeUnits,
    supersededUnits,
    mentalModels: (hs?.mentalModels ?? []).map((m) => structuredClone(m)),
    selfEvolutionLedger: activeUnits
      .filter((u) => u.source === 'self_revision_lesson')
      .sort((a, b) => b.proofCount - a.proofCount || b.updatedAtMs - a.updatedAtMs),
    timeline,
  };
}

export function resolveShowcaseHindsightEffectiveBlockOrEmpty(
  projectPath: string,
  input: { maxChars?: number },
): SC.CompiledAuthorOpinionsBlock {
  const hs = loadShowcaseAuthorialSeed(projectPath)?.hindsightMemories;
  const lines = hs
    ? [
        ...hs.mentalModels.map((m) => m.markdown),
        '### 当前生效作者偏好',
        ...hs.directives.map((d) => `- [${d.domain}] ${d.content}`),
      ]
    : [];
  const full = lines.join('\n\n');
  const limit = input.maxChars && input.maxChars > 0 ? input.maxChars : full.length;
  const markdown = full.length > limit ? full.slice(0, limit) : full;
  return {
    markdown,
    charCount: markdown.length,
    tokenEstimate: markdown ? Math.max(1, Math.ceil(markdown.length / 2)) : 0,
    truncated: full.length > limit,
    effectiveAllowAdult: false,
    activeDirectiveIds: hs?.directives.map((d) => d.directiveId) ?? [],
    includedMentalModelKeys: hs?.mentalModels.map((m) => m.modelKey) ?? [],
    recalledUnitIds: hs?.activeUnits.map((u) => u.unitId) ?? [],
    fromGlobalCount: 0,
    fromProjectCount: hs?.activeUnits.length ?? 0,
    sandboxShortCircuited: true,
  };
}

export function tryResolveShowcaseChapterPovKnowledge(
  input: SC.AuditChapterPovIpcInput,
): ProjectedCharacterKnowledge[] | undefined {
  if (!isShowcaseSandboxTarget({ projectId: input.projectId, projectPath: input.projectPath }))
    return undefined;
  const seed = loadShowcaseAuthorialSeed(input.projectPath);
  if (!seed) return [];
  const orderOf = resolveNarrativeOrderMap(input.chapterOrder);
  const targetOrd =
    input.atChapterId !== undefined ? orderOf.get(input.atChapterId) : input.chapterTimeHorizon;
  if (targetOrd === undefined || targetOrd < 0) return [];
  const ordOf = (ch: string | null) =>
    ch == null ? -1 : (orderOf.get(ch) ?? Number.MAX_SAFE_INTEGER);
  const inc = input.includeHorizonChapter === true;
  const eligible = seed.chapterPovAudit.events
    .filter((e) => {
      if (input.characterId && e.characterId !== input.characterId) return false;
      if (e.sourceChapterId == null) return true;
      const o = orderOf.get(e.sourceChapterId);
      return o !== undefined && (inc ? o <= targetOrd : o < targetOrd);
    })
    .sort(
      (a, b) =>
        ordOf(a.sourceChapterId) - ordOf(b.sourceChapterId) || a.createdAtMs - b.createdAtMs,
    );
  const map = new Map<string, ProjectedCharacterKnowledge>();
  for (const e of eligible) {
    const k = `${e.characterId}\0${e.knowledgeKey}`;
    const ev = [...(map.get(k)?.evidence ?? []), { ...e }];
    const { characterId, characterName, knowledgeKey, statement, verb, belief, sourceChapterId } =
      e;
    map.set(k, {
      characterId,
      characterName,
      knowledgeKey,
      statement,
      verb,
      state: belief ? 'mistaken' : 'known',
      belief,
      acquiredChapterId: sourceChapterId,
      evidence: ev,
    });
  }
  return [...map.values()].sort(
    (a, b) =>
      a.characterName.localeCompare(b.characterName) ||
      a.knowledgeKey.localeCompare(b.knowledgeKey),
  );
}

export function resolveShowcaseChapterSwipes(
  projectPath: string,
  chapterId: string,
): SC.ListChapterSwipesResult | null {
  const found =
    loadShowcaseAuthorialSeed(projectPath)?.draftSwipes[sanitizeChapterIdForSwipeFile(chapterId)];
  return found ? structuredClone(found) : null;
}
