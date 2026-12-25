import path from 'node:path';
import { effectNoOp } from './effectEvidence';
import { z } from 'zod';
import { getAgentSession } from '@closure/desktop-agent';
import {
  VISUAL_STUDIO_EVENT_CHANNELS,
  foldPathForDenyOrKey,
  visualCadencePresetSchema,
  visualDirectorPolicySchema,
  visualOperationKindSchema,
  visualProviderEngineSchema,
  type NativeReadContext,
  type VisualContentRail,
  type VisualOperationProposal,
  type VisualProductionPlan,
} from '@closure/shared-contracts';
import { getProject } from '@closure/storage-engine/db/projectRepository';
import {
  listAllVisualAssetUses,
  listVisualAssets,
  type VisualAssetUseRecord,
} from '@closure/storage-engine/db/visualRegistryRepository';
import {
  applyLockedStylePackToRawPrompt,
  resolveLockedVisualStylePack,
} from '@closure/media-research/imageStudio/lockedStylePackHelper';
import { hasAdultDocumentMarkers } from '@closure/media-research/imageStudio/personalCodexImporter';
import { hasConservativeAdultPromptSignal } from '@closure/media-research/imageStudio/visualDualTrackGuard';
import {
  assessVisualOpportunities,
  type CharacterTier,
  type DirectorBookMetaInput,
  type DirectorChapterInput,
  type DirectorCharacterInput,
  type DirectorLocationInput,
  type DirectorVolumeInput,
  type VisualDirectorAssessmentInput,
  type VisualProductionPlanWithPrompts,
} from '@closure/media-research/imageStudio/visualDirectorEngine';
import { getSharedVisualPipelineService } from '@closure/media-research/imageStudio/visualPipelineService';
import { detectRatingScopeFromText } from '@closure/media-research/imageStudio/visualProfileDb';
import { loadProject } from '@closure/storage-engine/sync/localProjectRepository';
import { resolveSessionTrackScope } from '../dualTrackShellHelpers';
import { assertSafePath } from '@closure/shell-core/core/pathGuard';
import {
  assertNotShowcaseSandboxWrite,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { broadcastVisualEvent, isProposalAdultOnly } from '../visualDirectorAuthHelpers';
import { isRestrictedAdultRelativePath } from '@closure/shell-core/core/restrictedBlockSanitizer';
import type { ToolHandler } from './types';

function resolveProjectIdSafe(projectDir: string, explicitProjectId?: string): string {
  if (explicitProjectId && explicitProjectId.trim().length > 0) {
    return explicitProjectId.trim();
  }
  try {
    const resolved = path.resolve(projectDir);
    const project = getProject(resolved);
    if (project?.projectId) return project.projectId;
  } catch {
    // DB may not be initialized in isolated unit tests; fall back deterministically.
  }
  const base = path.basename(path.resolve(projectDir)).trim();
  return base.length > 0 ? base : 'project';
}

function snapDimensionTo64(value: number, fallback: number): number {
  if (!Number.isFinite(value) || value < 64) return fallback;
  const clamped = Math.max(64, Math.min(4096, Math.round(value)));
  return Math.max(64, Math.min(4096, Math.round(clamped / 64) * 64));
}

// ── 1. Pure Deterministic Read-Only Visual Director Assessment ──

const assessVisualScopeSchema = z.enum([
  'project',
  'volume',
  'chapter',
  'scene',
  'character',
  'location',
]);

const assessVisualOpportunitiesParamsSchema = z.object({
  projectId: z.string().min(1).max(200).optional(),
  scope: assessVisualScopeSchema.optional(),
  targetId: z.string().min(1).max(200).optional(),
  includeCovers: z.boolean().optional(),
  includeEventCgs: z.boolean().optional(),
  asOfStoryTime: z.string().min(1).max(200).nullable().optional(),
  policy: visualDirectorPolicySchema.optional(),
  cadencePreset: visualCadencePresetSchema.optional(),
  bookStyleKitLocked: z.boolean().optional(),
  bookMeta: z.record(z.string(), z.unknown()).optional(),
  volumes: z.array(z.record(z.string(), z.unknown())).optional(),
  characters: z.array(z.record(z.string(), z.unknown())).optional(),
  locations: z.array(z.record(z.string(), z.unknown())).optional(),
  chapters: z.array(z.record(z.string(), z.unknown())).optional(),
  existingEventCgOrdinals: z.array(z.number().int().nonnegative()).optional(),
  dismissedCandidateIds: z.array(z.string().min(1)).optional(),
  nowIso: z.string().min(1).optional(),
});

function asPlainRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function resolveCardTierFromRaw(card: Record<string, unknown>): CharacterTier | undefined {
  for (const cand of [card.characterTier, asPlainRecord(card.fields)?.characterTier, card.tier]) {
    if (cand === 'S' || cand === 'A' || cand === 'B' || cand === 'C') return cand;
    if (cand === 'core') return 'A';
  }
  return undefined;
}

function isRecordAdultRestricted(rec: Record<string, unknown>): boolean {
  const rawScope = rec.ratingScope ?? rec.rating_scope ?? asPlainRecord(rec.content_rating)?.tier;
  if (rawScope === 'adult_only' || rawScope === 'r18' || rawScope === 'explicit') return true;
  if (rec.distribution_mode === 'internal_unlocked') return true;
  const tags = Array.isArray(rec.tags)
    ? rec.tags.filter((t): t is string => typeof t === 'string')
    : [];
  if (tags.some((t) => /^(?:r18|nsfw|adult_only|explicit)$/i.test(t.trim()))) return true;
  return false;
}

interface ChapterOrdinalStub {
  readonly chapterId: string;
  readonly title: string;
  readonly ordinal: number;
}

function parseStoryTimeMaxOrdinalStrict(
  asOfStoryTime: string | null | undefined,
  chapters: readonly ChapterOrdinalStub[],
): number | null {
  if (asOfStoryTime === undefined || asOfStoryTime === null) return null;
  const trimmed = asOfStoryTime.trim();
  if (!trimmed) return null;
  const exactChapter = chapters.find(
    (c) =>
      c.chapterId.toLowerCase() === trimmed.toLowerCase() ||
      c.title.toLowerCase() === trimmed.toLowerCase(),
  );
  if (exactChapter) return exactChapter.ordinal;
  const strictMatch = /^(?:(?:ch|ep)[-_]?|第\s*)?(\d+)(?:\s*章|\s*集)?$/i.exec(trimmed);
  if (strictMatch) {
    const n = Number(strictMatch[1]);
    if (Number.isInteger(n) && n > 0) return n;
  }
  throw new Error(
    `VISUAL_ASSESS_INVALID_AS_OF_STORY_TIME: 无法解析防剧透时间锚点 asOfStoryTime="${trimmed}"，已按 Fail-Closed 拒绝放行未来章节；请传入标准章节 ID 或章号（如 "ch-03"、"ep-3"、"第3章"）。`,
  );
}

function resolveReadContextMaxOrdinal(
  readContext: NativeReadContext | undefined,
  chapters: readonly ChapterOrdinalStub[],
): number | null {
  if (!readContext) return null;
  let bound: number | null = null;
  const clampBound = (candidate: number) => {
    bound = bound === null ? candidate : Math.min(bound, candidate);
  };

  if (readContext.h?.kind === 'chapter-bounded') {
    const includeTarget =
      readContext.h.includeTargetPublished === true || readContext.h.includeTargetPreEdit === true;
    const cutoffIdx = includeTarget ? readContext.h.targetOrdinal : readContext.h.targetOrdinal - 1;
    if (cutoffIdx < 0) {
      clampBound(0);
    } else {
      const ordered = readContext.presentationOrder?.orderedEpisodeIds ?? [];
      const cutoffId = ordered[cutoffIdx];
      const matched = cutoffId ? chapters.find((c) => c.chapterId === cutoffId) : undefined;
      clampBound(matched ? matched.ordinal : cutoffIdx + 1);
    }
  }

  if (readContext.t?.kind === 'actual-ordinal-bound') {
    const tRec = readContext.t as Record<string, unknown>;
    for (const key of ['atOrdinal', 'maxOrdinal', 'ordinal']) {
      const val = tRec[key];
      if (typeof val === 'number' && Number.isInteger(val) && val >= 0) {
        clampBound(val);
      }
    }
  }

  return bound;
}

function resolveEffectiveHorizonOrdinal(input: {
  asOfStoryTime?: string | null;
  readContext?: NativeReadContext;
  chapters: readonly ChapterOrdinalStub[];
}): number | null {
  const fromAsOf = parseStoryTimeMaxOrdinalStrict(input.asOfStoryTime, input.chapters);
  const fromReadCtx = resolveReadContextMaxOrdinal(input.readContext, input.chapters);
  if (fromAsOf !== null && fromReadCtx !== null) return Math.min(fromAsOf, fromReadCtx);
  return fromAsOf ?? fromReadCtx;
}

function loadProjectVisualDirectorSnapshot(input: {
  projectDir: string;
  projectId: string;
  allowAdult: boolean;
  scope: z.infer<typeof assessVisualScopeSchema>;
  targetId?: string;
  includeCovers: boolean;
  includeEventCgs: boolean;
  asOfStoryTime?: string | null;
  readContext?: NativeReadContext;
}): {
  bookMeta?: DirectorBookMetaInput;
  volumes: DirectorVolumeInput[];
  characters: DirectorCharacterInput[];
  locations: DirectorLocationInput[];
  chapters: DirectorChapterInput[];
  existingEventCgOrdinals: number[];
} {
  let doc: ReturnType<typeof loadProject> = null;
  try {
    doc = loadProject(input.projectDir);
  } catch {
    doc = null;
  }
  if (!doc) {
    // Still validate explicit `asOfStoryTime` Fail-Closed even if project.yaml is absent
    resolveEffectiveHorizonOrdinal({
      asOfStoryTime: input.asOfStoryTime,
      readContext: input.readContext,
      chapters: [],
    });
    return {
      volumes: [],
      characters: [],
      locations: [],
      chapters: [],
      existingEventCgOrdinals: [],
    };
  }

  let activeAssets: ReturnType<typeof listVisualAssets> = [];
  let assetUses: VisualAssetUseRecord[] = [];
  let dbVisualRegistryAvailable = false;
  try {
    activeAssets = listVisualAssets(input.projectId, {
      includeDeleted: false,
      allowedRail: input.allowAdult ? 'adult_only' : 'general',
      projectAdultRailEnabled: input.allowAdult,
      limit: 2000,
    });
    assetUses = listAllVisualAssetUses(input.projectId);
    dbVisualRegistryAvailable = true;
  } catch {
    // Isolated tests without initialized projects.db degrade gracefully to project.yaml only
    dbVisualRegistryAvailable = false;
  }

  const activeAssetIds = new Set(activeAssets.map((a) => a.assetId));
  // P0-1: When SQLite visual registry is available, strictly filter `assetUses` against
  // rail-filtered `activeAssetIds` (NEVER bypass when `activeAssetIds.size === 0`!).
  const validUses = dbVisualRegistryAvailable
    ? assetUses.filter((u) => activeAssetIds.has(u.assetId))
    : assetUses;

  const assetMatchesSubject = (subjectId: string, keyword?: string): boolean => {
    const needle = subjectId.toLowerCase();
    return activeAssets.some(
      (a) =>
        (a.assetId.toLowerCase().includes(needle) ||
          a.relativePath.toLowerCase().includes(needle)) &&
        (!keyword ||
          a.assetId.toLowerCase().includes(keyword) ||
          a.relativePath.toLowerCase().includes(keyword)),
    );
  };

  // 1. Resolve chapter stubs & anti-spoiler horizon (`min(asOfStoryTime, readContext)`) FIRST
  const rawEpisodes = Array.isArray(doc.episode_outlines)
    ? doc.episode_outlines
        .map(asPlainRecord)
        .filter((ep): ep is Record<string, unknown> => Boolean(ep))
        .filter((ep) => input.allowAdult || !isRecordAdultRestricted(ep))
    : [];
  const novelChapters = (doc.novel?.chapters ?? []).filter(
    (ch) => input.allowAdult || !isRecordAdultRestricted(ch as unknown as Record<string, unknown>),
  );

  const chapterStubs: ChapterOrdinalStub[] =
    rawEpisodes.length > 0
      ? rawEpisodes.map((ep, idx) => ({
          chapterId: String(ep.id ?? `ep-${idx + 1}`),
          title: String(ep.title ?? `第 ${idx + 1} 章`),
          ordinal:
            typeof ep.index === 'number' && Number.isFinite(ep.index) ? ep.index + 1 : idx + 1,
        }))
      : novelChapters.map((ch, idx) => ({
          chapterId: ch.id,
          title: ch.title || `第 ${idx + 1} 章`,
          ordinal: typeof ch.sort_order === 'number' && ch.sort_order > 0 ? ch.sort_order : idx + 1,
        }));

  const effectiveMaxOrdinal = resolveEffectiveHorizonOrdinal({
    asOfStoryTime: input.asOfStoryTime,
    readContext: input.readContext,
    chapters: chapterStubs,
  });

  const chapterOrdinalById = new Map<string, number>();
  const visibleChapterIds = new Set<string>();
  for (const stub of chapterStubs) {
    chapterOrdinalById.set(stub.chapterId, stub.ordinal);
    if (effectiveMaxOrdinal === null || stub.ordinal <= effectiveMaxOrdinal) {
      visibleChapterIds.add(stub.chapterId);
    }
  }
  const visibleNovelChapters =
    effectiveMaxOrdinal === null
      ? novelChapters
      : novelChapters.filter((ch, idx) => {
          const ord =
            typeof ch.sort_order === 'number' && ch.sort_order > 0 ? ch.sort_order : idx + 1;
          return ord <= effectiveMaxOrdinal;
        });

  // 2. Relationship graph degree per character
  const relGraph = asPlainRecord(doc.relationship_graph);
  const relEdges = Array.isArray(relGraph?.edges) ? relGraph.edges : [];
  const graphDegreeByCard = new Map<string, number>();
  for (const rawEdge of relEdges) {
    const edge = asPlainRecord(rawEdge);
    if (!edge) continue;
    for (const ep of [edge.from, edge.to, edge.source, edge.target]) {
      if (typeof ep === 'string' && ep.trim()) {
        const norm = ep.replace(/^rel-/, '');
        graphDegreeByCard.set(norm, (graphDegreeByCard.get(norm) ?? 0) + 1);
      }
    }
  }

  // 3. Scene graph nodes — strictly filtered by `effectiveMaxOrdinal` BEFORE accumulating appearance/scene counts!
  const sceneGraph = asPlainRecord(doc.scene_graph);
  const rawSceneNodes = Array.isArray(sceneGraph?.nodes)
    ? sceneGraph.nodes.map(asPlainRecord).filter((n): n is Record<string, unknown> => Boolean(n))
    : [];
  const sceneNodes = rawSceneNodes.filter((node) => {
    if (effectiveMaxOrdinal === null) return true;
    const epKey = String(node.episodeId ?? node.chapterId ?? '').trim();
    if (epKey) {
      if (visibleChapterIds.has(epKey)) return true;
      const mappedOrd = chapterOrdinalById.get(epKey);
      if (mappedOrd !== undefined) return mappedOrd <= effectiveMaxOrdinal;
      return false;
    }
    const pres = asPlainRecord(node.presentationOrder);
    if (typeof pres?.chapter === 'number' && Number.isFinite(pres.chapter)) {
      return pres.chapter <= effectiveMaxOrdinal;
    }
    return false;
  });

  const charEpisodesByCard = new Map<string, Set<string>>();
  const locationSceneCount = new Map<string, number>();
  const scenesByEpisode = new Map<string, Record<string, unknown>[]>();
  const sceneById = new Map<string, Record<string, unknown>>();
  for (const node of sceneNodes) {
    if (typeof node.id === 'string' && node.id.trim()) {
      sceneById.set(node.id.trim(), node);
    }
    const epKey = String(node.episodeId ?? node.chapterId ?? node.id ?? '');
    if (epKey) {
      const list = scenesByEpisode.get(epKey) ?? [];
      list.push(node);
      scenesByEpisode.set(epKey, list);
    }
    const refs = Array.isArray(node.assetRefs) ? node.assetRefs : [];
    for (const ref of refs) {
      if (typeof ref !== 'string' || !ref.trim()) continue;
      const eps = charEpisodesByCard.get(ref) ?? new Set<string>();
      eps.add(epKey || String(node.id ?? 'scene'));
      charEpisodesByCard.set(ref, eps);
      locationSceneCount.set(ref, (locationSceneCount.get(ref) ?? 0) + 1);
    }
  }

  // 4. Outline phases -> volumes & hub locations
  const outlineObj = asPlainRecord(doc.outline_v2);
  const rawPhases = Array.isArray(outlineObj?.phases)
    ? outlineObj.phases.map(asPlainRecord).filter((p): p is Record<string, unknown> => Boolean(p))
    : [];
  const hubLocationIds = new Set<string>();
  const laterVolumeLocationIds = new Set<string>();
  const allVolumes: DirectorVolumeInput[] = rawPhases.map((phase, idx) => {
    const volumeId = String(phase.id ?? `vol-${idx + 1}`);
    const locRefs = Array.isArray(phase.map_location_refs)
      ? phase.map_location_refs.filter(
          (r): r is string => typeof r === 'string' && r.trim().length > 0,
        )
      : [];
    for (const locId of locRefs) {
      hubLocationIds.add(locId);
      if (idx > 0) laterVolumeLocationIds.add(locId);
    }
    const hasVolumeCover =
      validUses.some((u) => u.targetKind === 'volume-cover' && u.subjectId === volumeId) ||
      assetMatchesSubject(volumeId, 'cover');
    return {
      volumeId,
      index: idx + 1,
      title: String(phase.title ?? `第 ${idx + 1} 卷`),
      hasVolumeCover,
      isNewMapArc: idx > 0 || Boolean(phase.map_transition_trigger),
      ...(typeof phase.protagonist_tier_identity === 'string'
        ? { protagonistTierIdentity: phase.protagonist_tier_identity }
        : {}),
      ...(locRefs.length > 0 ? { mapLocationRefs: locRefs } : {}),
    };
  });

  // 5. Characters & Locations from asset_cards + fallback doc.assets (P0-1: track & exclude blocked adult card IDs!)
  const rawCards = Array.isArray(doc.asset_cards)
    ? doc.asset_cards.map(asPlainRecord).filter((c): c is Record<string, unknown> => Boolean(c))
    : [];
  const blockedAdultCardIds = new Set<string>();
  for (const card of rawCards) {
    if (!input.allowAdult && isRecordAdultRestricted(card)) {
      const cid = String(card.id ?? '').trim();
      if (cid) blockedAdultCardIds.add(cid);
    }
  }

  const seenCharIds = new Set<string>();
  const allCharacters: DirectorCharacterInput[] = [];
  const tierByCardId = new Map<string, CharacterTier>();

  const pushCharacter = (cardId: string, name: string, explicitTier?: CharacterTier) => {
    if (!cardId || seenCharIds.has(cardId) || blockedAdultCardIds.has(cardId)) return;
    seenCharIds.add(cardId);
    if (explicitTier) tierByCardId.set(cardId, explicitTier);
    const hasCharacterSheet =
      validUses.some(
        (u) => u.targetKind === 'character-identity-sheet' && u.subjectId === cardId,
      ) || assetMatchesSubject(cardId, 'sheet');
    const hasPortrait =
      validUses.some((u) => u.targetKind === 'character-portrait' && u.subjectId === cardId) ||
      assetMatchesSubject(cardId, 'portrait');
    const hasAvatar =
      validUses.some((u) => u.targetKind === 'character-avatar' && u.subjectId === cardId) ||
      assetMatchesSubject(cardId, 'avatar');
    allCharacters.push({
      cardId,
      name,
      ...(explicitTier ? { tier: explicitTier } : {}),
      appearanceChapterCount: charEpisodesByCard.get(cardId)?.size ?? 0,
      graphDegree: graphDegreeByCard.get(cardId) ?? 0,
      hasCharacterSheet,
      hasPortrait,
      hasAvatar,
      asOfStoryTime: input.asOfStoryTime ?? null,
    });
  };

  for (const card of rawCards) {
    if (card.type !== 'character') continue;
    const cid = String(card.id ?? '').trim();
    if (!input.allowAdult && (blockedAdultCardIds.has(cid) || isRecordAdultRestricted(card)))
      continue;
    const name = String(card.name ?? cid).trim();
    pushCharacter(cid, name, resolveCardTierFromRaw(card));
  }
  for (const legacyChar of doc.assets?.characters ?? []) {
    if (
      !input.allowAdult &&
      (blockedAdultCardIds.has(legacyChar.id) ||
        isRecordAdultRestricted(legacyChar as unknown as Record<string, unknown>))
    ) {
      continue;
    }
    pushCharacter(legacyChar.id, legacyChar.name, undefined);
  }

  const seenLocIds = new Set<string>();
  const allLocations: DirectorLocationInput[] = [];
  const locationCardIds = new Set<string>();

  const pushLocation = (cardId: string, name: string) => {
    if (!cardId || seenLocIds.has(cardId) || blockedAdultCardIds.has(cardId)) return;
    seenLocIds.add(cardId);
    locationCardIds.add(cardId);
    const masterUse = validUses.find(
      (u) =>
        u.targetKind === 'card-visual' && u.subjectId === cardId && u.slot === 'master_background',
    );
    const hasMasterBackground = Boolean(masterUse) || assetMatchesSubject(cardId, 'background');
    allLocations.push({
      cardId,
      name,
      sceneCount: locationSceneCount.get(cardId) ?? (hubLocationIds.has(cardId) ? 3 : 1),
      isCoreStoryUnitStage: hubLocationIds.has(cardId),
      isNewVolumeMap: laterVolumeLocationIds.has(cardId),
      hasMasterBackground,
      ...(masterUse ? { masterBackgroundAssetId: masterUse.assetId } : {}),
      asOfStoryTime: input.asOfStoryTime ?? null,
    });
  };

  for (const card of rawCards) {
    if (card.type !== 'location') continue;
    const cid = String(card.id ?? '').trim();
    if (!input.allowAdult && (blockedAdultCardIds.has(cid) || isRecordAdultRestricted(card)))
      continue;
    const name = String(card.name ?? cid).trim();
    pushLocation(cid, name);
  }
  for (const legacyLoc of doc.assets?.locations ?? []) {
    if (
      !input.allowAdult &&
      (blockedAdultCardIds.has(legacyLoc.id) ||
        isRecordAdultRestricted(legacyLoc as unknown as Record<string, unknown>))
    ) {
      continue;
    }
    pushLocation(legacyLoc.id, legacyLoc.name);
  }

  // 6. Visible chapters (already bounded by `effectiveMaxOrdinal`) & `existingEventCgOrdinals` (zero future CG leakage!)
  const existingEventCgOrdinals: number[] = [];

  const visibleChapters: DirectorChapterInput[] =
    rawEpisodes.length > 0
      ? rawEpisodes
          .map((ep, idx) => ({
            ep,
            epId: String(ep.id ?? `ep-${idx + 1}`),
            ordinal:
              typeof ep.index === 'number' && Number.isFinite(ep.index) ? ep.index + 1 : idx + 1,
          }))
          .filter(({ ordinal }) => effectiveMaxOrdinal === null || ordinal <= effectiveMaxOrdinal)
          .map(({ ep, epId, ordinal }) => {
            const epScenes = scenesByEpisode.get(epId) ?? [];
            const presentIds = Array.from(
              new Set(
                epScenes.flatMap((sn) =>
                  Array.isArray(sn.assetRefs)
                    ? sn.assetRefs.filter((r): r is string => typeof r === 'string')
                    : [],
                ),
              ),
            );
            const presentChars = presentIds.filter(
              (id) => !locationCardIds.has(id) && !blockedAdultCardIds.has(id),
            );
            const primaryLocationId = presentIds.find(
              (id) => locationCardIds.has(id) && !blockedAdultCardIds.has(id),
            );
            const combinedSummary = [
              typeof ep.title === 'string' ? ep.title : '',
              typeof ep.summary === 'string' ? ep.summary : '',
              typeof ep.core_event === 'string' ? ep.core_event : '',
              ...epScenes.map((sn) => `${String(sn.title ?? '')} ${String(sn.summary ?? '')}`),
            ]
              .filter(Boolean)
              .join(' ');
            const isClimax =
              ep.unit_phase === 'climax' ||
              ep.selling_point_beat === true ||
              epScenes.some((sn) => sn.pacingRole === '高潮' || sn.role === 'climax');
            const existingCgUse = validUses.find(
              (u) =>
                (u.targetKind === 'chapter-passage-illustration' ||
                  u.targetKind === 'scene-illustration') &&
                u.subjectId === epId,
            );
            if (existingCgUse) existingEventCgOrdinals.push(ordinal);
            return {
              chapterId: epId,
              ...(typeof ep.phase_ref === 'string' ? { volumeId: ep.phase_ref } : {}),
              ordinal,
              title: String(ep.title ?? `第 ${ordinal} 章`),
              isOpeningHookChapter: ordinal <= 3,
              isStoryUnitClimax: isClimax,
              isVolumeClimax: ep.unit_phase === 'climax' && ordinal >= 6,
              hasMajorTwist: /反转|背刺|撕面|揭晓|真相|伪装|twist|betrayal|reveal/i.test(
                combinedSummary,
              ),
              summaryText: combinedSummary,
              presentCharacterIds: presentChars,
              presentCharacterTiers: presentChars
                .map((id) => tierByCardId.get(id))
                .filter((tier): tier is CharacterTier => Boolean(tier)),
              ...(primaryLocationId ? { primaryLocationId } : {}),
              ...(existingCgUse ? { existingEventCgAssetId: existingCgUse.assetId } : {}),
              asOfStoryTime: input.asOfStoryTime ?? null,
            };
          })
      : visibleNovelChapters.map((ch, idx) => {
          const ordinal =
            typeof ch.sort_order === 'number' && ch.sort_order > 0 ? ch.sort_order : idx + 1;
          const existingCgUse = validUses.find(
            (u) =>
              (u.targetKind === 'chapter-passage-illustration' ||
                u.targetKind === 'scene-illustration') &&
              u.subjectId === ch.id,
          );
          if (existingCgUse) existingEventCgOrdinals.push(ordinal);
          const summary = ch.summary ?? '';
          return {
            chapterId: ch.id,
            ordinal,
            title: ch.title || `第 ${ordinal} 章`,
            isOpeningHookChapter: ordinal <= 3,
            isStoryUnitClimax: /高潮|决战|爆发|对决|climax/i.test(`${ch.title} ${summary}`),
            hasMajorTwist: /反转|背刺|撕面|揭晓|真相|伪装|twist|betrayal|reveal/i.test(
              `${ch.title} ${summary}`,
            ),
            summaryText: summary,
            ...(existingCgUse ? { existingEventCgAssetId: existingCgUse.assetId } : {}),
            asOfStoryTime: input.asOfStoryTime ?? null,
          };
        });

  // 7. Book meta (using horizon-bounded `visibleNovelChapters`)
  const hasFormalCover =
    Boolean(doc.meta.cover_image && doc.meta.cover_image.trim()) ||
    validUses.some((u) => u.targetKind === 'project-cover');
  const completedOpeningChaptersCount = visibleNovelChapters.filter(
    (ch, idx) =>
      (typeof ch.sort_order === 'number' ? ch.sort_order : idx + 1) <= 3 &&
      ((ch.word_count ?? 0) > 0 || ch.status === 'revised' || ch.status === 'final'),
  ).length;
  const fullBookMeta: DirectorBookMetaInput = {
    title: doc.meta.name,
    genre: doc.meta.genre ?? '',
    coreSellingPoint: doc.meta.logline ?? doc.meta.synopsis ?? '',
    tone: doc.meta.tone ?? '',
    hasFormalCover,
    hasConceptCover: false,
    completedOpeningChaptersCount,
  };

  // 8. Apply `scope`/`targetId`, `includeCovers`, `includeEventCgs`
  let chapters = visibleChapters;
  let volumes = allVolumes;
  let characters = allCharacters;
  let locations = allLocations;
  let bookMeta: DirectorBookMetaInput | undefined = fullBookMeta;

  const target = input.targetId?.trim();
  if (input.scope === 'character') {
    bookMeta = undefined;
    volumes = [];
    locations = [];
    chapters = [];
    if (target) {
      characters = characters.filter((c) => c.cardId === target || c.name === target);
    }
  } else if (input.scope === 'location') {
    bookMeta = undefined;
    volumes = [];
    characters = [];
    chapters = [];
    if (target) {
      locations = locations.filter((l) => l.cardId === target || l.name === target);
    }
  } else if (input.scope === 'volume') {
    bookMeta = undefined;
    if (target) {
      volumes = volumes.filter((v) => v.volumeId === target || v.title === target);
      chapters = chapters.filter((c) => c.volumeId === target);
      const refCharIds = new Set(chapters.flatMap((c) => c.presentCharacterIds ?? []));
      const refLocIds = new Set([
        ...volumes.flatMap((v) => v.mapLocationRefs ?? []),
        ...chapters.map((c) => c.primaryLocationId).filter((id): id is string => Boolean(id)),
      ]);
      if (refCharIds.size > 0) characters = characters.filter((c) => refCharIds.has(c.cardId));
      if (refLocIds.size > 0) locations = locations.filter((l) => refLocIds.has(l.cardId));
    }
  } else if (input.scope === 'chapter') {
    bookMeta = undefined;
    volumes = [];
    if (target) {
      chapters = chapters.filter((c) => c.chapterId === target || c.title === target);
      const refCharIds = new Set(chapters.flatMap((c) => c.presentCharacterIds ?? []));
      const refLocIds = new Set(
        chapters.map((c) => c.primaryLocationId).filter((id): id is string => Boolean(id)),
      );
      characters = refCharIds.size > 0 ? characters.filter((c) => refCharIds.has(c.cardId)) : [];
      locations = refLocIds.size > 0 ? locations.filter((l) => refLocIds.has(l.cardId)) : [];
    }
  } else if (input.scope === 'scene') {
    bookMeta = undefined;
    volumes = [];
    if (target) {
      const matchedScene = sceneById.get(target);
      const epKey = matchedScene
        ? String(matchedScene.episodeId ?? matchedScene.chapterId ?? '')
        : '';
      const refs =
        matchedScene && Array.isArray(matchedScene.assetRefs)
          ? new Set(matchedScene.assetRefs.filter((r): r is string => typeof r === 'string'))
          : new Set<string>();
      chapters = epKey ? chapters.filter((c) => c.chapterId === epKey) : [];
      characters = refs.size > 0 ? characters.filter((c) => refs.has(c.cardId)) : [];
      locations = refs.size > 0 ? locations.filter((l) => refs.has(l.cardId)) : [];
    }
  }

  if (!input.includeCovers) {
    bookMeta = undefined;
    volumes = [];
  }
  if (!input.includeEventCgs) {
    chapters = [];
  }

  return {
    bookMeta,
    volumes,
    characters,
    locations,
    chapters,
    existingEventCgOrdinals,
  };
}

export const assessVisualOpportunitiesHandler: ToolHandler = async ({
  params,
  projectDir,
  readContext,
}) => {
  const resolvedProjectDir = path.resolve(projectDir);
  assertSafePath(resolvedProjectDir);

  const parsed = assessVisualOpportunitiesParamsSchema.parse(params ?? {});
  const projectId = resolveProjectIdSafe(resolvedProjectDir, parsed.projectId);
  const track = resolveProjectEffectiveRatingTrack(resolvedProjectDir, { readContext });
  const lockedPack = resolveLockedVisualStylePack(resolvedProjectDir, {
    projectId,
    allowAdult: track.allowAdult,
  });

  const hasExplicitSnapshot =
    parsed.bookMeta !== undefined ||
    parsed.volumes !== undefined ||
    parsed.characters !== undefined ||
    parsed.locations !== undefined ||
    parsed.chapters !== undefined;

  const scope = parsed.scope ?? 'project';
  const includeCovers = parsed.includeCovers !== false;
  const includeEventCgs = parsed.includeEventCgs !== false;

  const snapshot = hasExplicitSnapshot
    ? (() => {
        const rawChapters = includeEventCgs
          ? ((parsed.chapters as VisualDirectorAssessmentInput['chapters']) ?? [])
          : [];
        const horizon = resolveEffectiveHorizonOrdinal({
          asOfStoryTime: parsed.asOfStoryTime,
          readContext,
          chapters: rawChapters.map((c) => ({
            chapterId: c.chapterId,
            title: c.title,
            ordinal: c.ordinal,
          })),
        });
        return {
          bookMeta: includeCovers
            ? (parsed.bookMeta as VisualDirectorAssessmentInput['bookMeta'])
            : undefined,
          volumes: includeCovers
            ? (parsed.volumes as VisualDirectorAssessmentInput['volumes'])
            : [],
          characters: parsed.characters as VisualDirectorAssessmentInput['characters'],
          locations: parsed.locations as VisualDirectorAssessmentInput['locations'],
          chapters:
            horizon !== null ? rawChapters.filter((c) => c.ordinal <= horizon) : rawChapters,
          existingEventCgOrdinals:
            horizon !== null && parsed.existingEventCgOrdinals
              ? parsed.existingEventCgOrdinals.filter((ord) => ord <= horizon)
              : parsed.existingEventCgOrdinals,
        };
      })()
    : loadProjectVisualDirectorSnapshot({
        projectDir: resolvedProjectDir,
        projectId,
        allowAdult: track.allowAdult,
        scope,
        targetId: parsed.targetId,
        includeCovers,
        includeEventCgs,
        asOfStoryTime: parsed.asOfStoryTime,
        readContext,
      });

  const assessmentInput: VisualDirectorAssessmentInput = {
    projectId,
    policy: parsed.policy,
    cadencePreset: parsed.cadencePreset,
    bookStyleKitLocked: parsed.bookStyleKitLocked ?? Boolean(lockedPack),
    bookMeta: snapshot.bookMeta,
    volumes: snapshot.volumes,
    characters: snapshot.characters,
    locations: snapshot.locations,
    chapters: snapshot.chapters,
    existingEventCgOrdinals: parsed.existingEventCgOrdinals ?? snapshot.existingEventCgOrdinals,
    dismissedCandidateIds: parsed.dismissedCandidateIds,
    nowIso: parsed.nowIso,
    ...(lockedPack ? { lockedStylePack: lockedPack } : {}),
  };

  const plan: VisualProductionPlanWithPrompts = assessVisualOpportunities(assessmentInput);
  const scheduled = plan.executionOrder.length;
  const total = plan.candidates.length;

  const lines: string[] = [
    `视觉导演只读评估完成（0 LLM Token、0 扣费、0 落盘）：`,
    `- 方案编号：${plan.planId}`,
    `- 评估范围：${scope}${parsed.targetId ? ` (${parsed.targetId})` : ''}${parsed.asOfStoryTime ? ` · asOf=${parsed.asOfStoryTime}` : ''}`,
    `- 策略 / 节奏：${plan.policy} / ${plan.cadencePreset}（画风锁：${plan.bookStyleKitLocked ? `已锁定${lockedPack ? ` (${lockedPack.packId})` : ''}` : '未锁定'}）`,
    `- 候选总数：${total}，排期执行顺序：${scheduled} 项（Opus 0-Anlas ${plan.opusFreeCandidateCount} 项，预估总消耗 ${plan.totalEstimatedAnlas} Anlas）`,
  ];

  const topScheduled = plan.executionOrder.slice(0, 8);
  if (topScheduled.length > 0) {
    const byId = new Map(plan.candidates.map((c) => [c.candidateId, c]));
    lines.push('- 推荐执行顺序（DAG 拓扑序）：');
    for (const cid of topScheduled) {
      const c = byId.get(cid);
      if (!c) continue;
      lines.push(
        `  · [${c.assetClass}] ${c.subjectLabel}（分值 ${c.score}，决策 ${c.decision}，${c.recommendedWidth}x${c.recommendedHeight}）`,
      );
    }
  }

  return {
    title: `assess_visual_opportunities: ${projectId} (${scheduled}/${total})`,
    output: lines.join('\n'),
    metadata: {
      ok: true,
      readOnly: true,
      executed: false,
      llmTokensConsumed: 0,
      scope,
      ...(parsed.targetId ? { targetId: parsed.targetId } : {}),
      ...(lockedPack ? { lockedStylePackId: lockedPack.packId } : {}),
      plan,
    },
  };
};

// ── 2. Proposal-Only Visual Generation Tool (Strict Author Confirmation & stopAnlas Gate) ──

const targetSubjectKindSchema = z.enum([
  'project',
  'volume',
  'character',
  'location',
  'item',
  'organization',
  'visual_motif',
  'scene',
  'chapter',
  'atlas_map',
  'atlas_object',
  'world_sim_event',
]);

const proposeVisualItemPromptSchema = z.object({
  subjectId: z.string().min(1).max(200).optional(),
  subjectLabel: z.string().max(200).optional(),
  compiledPrompt: z.string().trim().min(1).max(16000),
  negativePrompt: z.string().trim().max(8000).optional(),
  width: z.number().int().min(64).max(4096).optional(),
  height: z.number().int().min(64).max(4096).optional(),
  steps: z.number().int().min(1).max(50).optional(),
});

const proposeVisualGenerationParamsSchema = z.object({
  projectId: z.string().min(1).max(200).optional(),
  proposalId: z.string().min(1).max(200).optional(),
  operationKind: visualOperationKindSchema.default('generate'),
  engine: visualProviderEngineSchema.default('novelai_v5_full'),
  title: z.string().min(1).max(300).optional(),
  prompt: z.string().trim().min(1).max(16000).optional(),
  compiledPrompt: z.string().trim().min(1).max(16000).optional(),
  promptSummaryZh: z.string().trim().min(1).max(4000).optional(),
  negativePrompt: z.string().trim().max(8000).optional(),
  itemPrompts: z.array(proposeVisualItemPromptSchema).max(500).optional(),
  rationaleZh: z.string().max(4000).optional(),
  chapterId: z.string().trim().min(1).max(200).optional(),
  episodeId: z.string().trim().min(1).max(200).optional(),
  ratingScope: z.enum(['general', 'adult_only']).optional(),
  targetSubjectKind: targetSubjectKindSchema.default('character'),
  targetSubjectId: z.string().min(1).max(200).default('unspecified-subject'),
  targetSlot: z.string().min(1).max(200).default('gallery_item'),
  recipeId: z.string().min(1).max(200).optional(),
  stylePackId: z.string().min(1).max(200).optional(),
  sampleCount: z.number().int().min(1).max(64).default(1),
  maxImages: z.number().int().min(1).max(500).optional(),
  estimatedAnlas: z.number().int().nonnegative().default(0),
  stopAnlas: z.number().int().nonnegative().default(0),
  opusFreeEligible: z.boolean().optional(),
  width: z.number().int().min(64).max(4096).optional(),
  height: z.number().int().min(64).max(4096).optional(),
  steps: z.number().int().min(1).max(50).optional(),
  cfgScale: z.number().min(1).max(20).optional(),
  sampler: z.string().trim().min(1).max(100).optional(),
  seed: z.number().int().nonnegative().optional(),
});

function isVisualSessionReadonly(sessionId: string, projectDir: string): boolean {
  const trimmed = sessionId.trim();
  if (!trimmed) return false;
  try {
    const session = getAgentSession(trimmed);
    if (!session) return false;
    if (session.projectPath) {
      const a = foldPathForDenyOrKey(path.resolve(session.projectPath));
      const b = foldPathForDenyOrKey(path.resolve(projectDir));
      if (a !== b) return true;
    }
    if ((session as { capabilityMode?: unknown }).capabilityMode === 'readonly') return true;
    return session.permissionMode === 'readonly';
  } catch {
    return false;
  }
}

export const proposeVisualGenerationHandler: ToolHandler = async ({
  params,
  projectDir,
  sessionId,
  readContext,
}) => {
  const resolvedProjectDir = path.resolve(projectDir);
  assertSafePath(resolvedProjectDir);

  if (isVisualSessionReadonly(sessionId, resolvedProjectDir)) {
    return {
      title: 'propose_visual_generation',
      output: '当前会话处于只读模式，禁止持久化创建视觉生成提案。',
      isError: true,
      metadata: {
        ok: false,
        executed: false,
        error: 'readonly-session-forbidden',
      },
    };
  }

  const parsed = proposeVisualGenerationParamsSchema.parse(params ?? {});
  const projectId = resolveProjectIdSafe(resolvedProjectDir, parsed.projectId);
  assertNotShowcaseSandboxWrite({ projectId, projectDir: resolvedProjectDir });

  const width = snapDimensionTo64(parsed.width ?? 832, 832);
  const height = snapDimensionTo64(parsed.height ?? 1216, 1216);
  const sampleCount = parsed.sampleCount;
  const maxImages = Math.max(sampleCount, parsed.maxImages ?? sampleCount);
  const opusFreeEligible =
    parsed.opusFreeEligible ?? (width * height <= 1_048_576 && parsed.estimatedAnlas === 0);

  const normalizedItemPrompts = parsed.itemPrompts?.map((item) => ({
    ...(item.subjectId ? { subjectId: item.subjectId } : {}),
    ...(item.subjectLabel !== undefined ? { subjectLabel: item.subjectLabel } : {}),
    compiledPrompt: item.compiledPrompt.trim().slice(0, 16000),
    ...(item.negativePrompt && item.negativePrompt.trim().length > 0
      ? { negativePrompt: item.negativePrompt.trim().slice(0, 8000) }
      : {}),
    ...(item.width !== undefined ? { width: snapDimensionTo64(item.width, width) } : {}),
    ...(item.height !== undefined ? { height: snapDimensionTo64(item.height, height) } : {}),
    ...(item.steps !== undefined ? { steps: item.steps } : {}),
  }));
  const normalizedCompiledPrompt = (
    parsed.compiledPrompt?.trim() ||
    parsed.prompt?.trim() ||
    normalizedItemPrompts?.[0]?.compiledPrompt ||
    parsed.promptSummaryZh?.trim() ||
    ''
  ).slice(0, 16000);
  const normalizedNegativePrompt = parsed.negativePrompt?.trim().slice(0, 8000) || '';

  const { trackScope } = resolveSessionTrackScope(resolvedProjectDir, sessionId);
  const sessionTrack = resolveProjectEffectiveRatingTrack(resolvedProjectDir, {
    readContext,
    sessionTrackScope: trackScope,
  });
  const targetChapterId =
    parsed.chapterId ??
    (parsed.targetSubjectKind === 'chapter' ? parsed.targetSubjectId : undefined);
  let effectiveAllowAdult = sessionTrack.allowAdult;
  let effectiveTrackRatingScope: VisualContentRail = sessionTrack.ratingScope;
  if (sessionTrack.allowAdult && (targetChapterId || parsed.episodeId)) {
    const targetTrack = resolveProjectEffectiveRatingTrack(resolvedProjectDir, {
      ...(trackScope === 'public' ? { sessionTrackScope: 'public' as const } : {}),
      targetChapterId,
      targetEpisodeId: parsed.episodeId,
    });
    effectiveAllowAdult = targetTrack.allowAdult;
    effectiveTrackRatingScope = effectiveAllowAdult ? targetTrack.ratingScope : 'general';
  }

  const proposalHasAdultContent =
    parsed.ratingScope === 'adult_only' ||
    isRestrictedAdultRelativePath(parsed.targetSubjectId) ||
    isRestrictedAdultRelativePath(parsed.targetSlot) ||
    hasConservativeAdultPromptSignal({
      title: parsed.title,
      compiledPrompt: normalizedCompiledPrompt,
      promptSummaryZh: parsed.promptSummaryZh,
      itemPrompts: normalizedItemPrompts,
      extraTexts: [parsed.rationaleZh],
    }) ||
    detectRatingScopeFromText(normalizedCompiledPrompt) === 'adult_only' ||
    hasAdultDocumentMarkers(normalizedCompiledPrompt, parsed.targetSubjectId);

  if (!effectiveAllowAdult && proposalHasAdultContent) {
    throw new Error(
      'VISUAL_PIPELINE_ADULT_RAIL_FORBIDDEN: 当前项目或会话未授权成人轨，禁止创建含 R18/成人内容的生图提案。',
    );
  }
  const effectiveRatingScope: VisualContentRail =
    proposalHasAdultContent || effectiveTrackRatingScope === 'adult_only'
      ? 'adult_only'
      : 'general';

  const lockedPack = resolveLockedVisualStylePack(resolvedProjectDir, {
    projectId,
    allowAdult: effectiveAllowAdult,
  });
  const effectiveStylePackId = parsed.stylePackId ?? lockedPack?.packId;

  let finalCompiledPrompt = normalizedCompiledPrompt;
  let finalNegativePrompt = normalizedNegativePrompt;
  let finalItemPrompts = normalizedItemPrompts;
  if (lockedPack) {
    if (finalCompiledPrompt) {
      const styled = applyLockedStylePackToRawPrompt({
        prompt: finalCompiledPrompt,
        negativePrompt: finalNegativePrompt,
        engine: parsed.engine,
        stylePack: lockedPack,
      });
      finalCompiledPrompt = styled.prompt;
      finalNegativePrompt = styled.negativePrompt;
    }
    if (finalItemPrompts && finalItemPrompts.length > 0) {
      finalItemPrompts = finalItemPrompts.map((item) => {
        const styledItem = applyLockedStylePackToRawPrompt({
          prompt: item.compiledPrompt,
          negativePrompt: item.negativePrompt ?? finalNegativePrompt,
          engine: parsed.engine,
          stylePack: lockedPack,
        });
        return {
          ...item,
          compiledPrompt: styledItem.prompt,
          ...(styledItem.negativePrompt ? { negativePrompt: styledItem.negativePrompt } : {}),
        };
      });
    }
  }

  const title =
    parsed.title?.trim() ||
    (finalCompiledPrompt
      ? `生图提案：${finalCompiledPrompt.slice(0, 60)}`
      : `视觉生成提案（${parsed.targetSubjectId}）`);

  const pipeline = getSharedVisualPipelineService();
  const proposal: VisualOperationProposal = pipeline.proposeOperation({
    ...(parsed.proposalId ? { proposalId: parsed.proposalId } : {}),
    projectId,
    operationKind: parsed.operationKind,
    engine: parsed.engine,
    sourceOrigin: 'agent_tool',
    title,
    ...(parsed.rationaleZh
      ? { rationaleZh: parsed.rationaleZh }
      : parsed.prompt
        ? { rationaleZh: `基于提示词草案提交待审提案：${parsed.prompt.trim().slice(0, 300)}` }
        : finalCompiledPrompt
          ? { rationaleZh: `基于编译提示词提交待审提案：${finalCompiledPrompt.slice(0, 300)}` }
          : {}),
    targetSubjectKind: parsed.targetSubjectKind,
    targetSubjectId: parsed.targetSubjectId,
    targetSlot: parsed.targetSlot,
    ...(parsed.recipeId ? { recipeId: parsed.recipeId } : {}),
    ...(effectiveStylePackId ? { stylePackId: effectiveStylePackId } : {}),
    sampleCount,
    maxImages,
    estimatedAnlas: parsed.estimatedAnlas,
    stopAnlas: parsed.stopAnlas,
    opusFreeEligible,
    width,
    height,
    ratingScope: effectiveRatingScope,
    ...(finalCompiledPrompt ? { compiledPrompt: finalCompiledPrompt } : {}),
    ...(finalNegativePrompt ? { negativePrompt: finalNegativePrompt } : {}),
    ...(finalItemPrompts && finalItemPrompts.length > 0 ? { itemPrompts: finalItemPrompts } : {}),
    ...(parsed.steps !== undefined ? { steps: parsed.steps } : {}),
    ...(parsed.cfgScale !== undefined ? { cfgScale: parsed.cfgScale } : {}),
    ...(parsed.sampler !== undefined ? { sampler: parsed.sampler } : {}),
    ...(parsed.seed !== undefined ? { seed: parsed.seed } : {}),
  });

  broadcastVisualEvent(
    VISUAL_STUDIO_EVENT_CHANNELS.jobProgress,
    { kind: 'proposal_created', proposal },
    { projectId: proposal.projectId, adultOnly: isProposalAdultOnly(pipeline, proposal) },
  );

  const lines = [
    `已提交视觉生成提案（尚未执行、未扣费、未写盘，等待作者显式确认）：`,
    `- 提案编号：${proposal.proposalId}`,
    `- 引擎 / 类型：${proposal.engine} / ${proposal.operationKind}`,
    `- 目标对象：${proposal.targetSubjectKind}:${proposal.targetSubjectId}（槽位 ${proposal.targetSlot}）`,
    `- 尺寸 / 数量：${proposal.width}x${proposal.height}，张数 ${proposal.sampleCount}（上限 ${proposal.maxImages}）`,
    `- 预算熔断：预估 ${proposal.estimatedAnlas} Anlas，硬熔断红线 stopAnlas=${proposal.stopAnlas}（Opus 免费资格：${proposal.opusFreeEligible ? '是' : '否'}）`,
    `- 授权状态：opStatus=${proposal.opStatus}，authorActionId=null（须由作者在 Visual Studio 点击确认并签发 authorActionId 后方可运行）`,
  ];

  // Never attach effectApplied(): no disk mutation or remote paid call occurred.
  return {
    title: `propose_visual_generation: ${proposal.title.slice(0, 48)}`,
    output: lines.join('\n'),
    metadata: {
      ok: true,
      executed: false,
      requiresAuthorConfirmation: true,
      proposal,
    },
  };
};

// ── 3. Permanently Abolished Legacy Direct Bypass Shims ──
// Kept solely as explicit refusal shims so legacy callers/tests never silently trigger
// unapproved image billing or unindexed disk writes.

const LEGACY_BYPASS_ABOLISHED_MESSAGE =
  '已废除绕过授权直调生图/修图模型的旧旁路（DIRECT_IMAGE_BYPASS_ABOLISHED）：严禁 Agent 静默扣费落盘。请改用只读评估工具 `assess_visual_opportunities` 与待作者确认提案工具 `propose_visual_generation`。';

export const generateImageHandler: ToolHandler = async () => ({
  title: 'generate_image: abolished',
  output: LEGACY_BYPASS_ABOLISHED_MESSAGE,
  metadata: {
    ok: false,
    abolished: true,
    executed: false,
    errorCode: 'DIRECT_IMAGE_BYPASS_ABOLISHED',
    replacementTools: ['assess_visual_opportunities', 'propose_visual_generation'],
  },
  ...effectNoOp('generate_image', 'DIRECT_IMAGE_BYPASS_ABOLISHED'),
});

export const editImageHandler: ToolHandler = async () => ({
  title: 'edit_image: abolished',
  output: LEGACY_BYPASS_ABOLISHED_MESSAGE,
  metadata: {
    ok: false,
    abolished: true,
    executed: false,
    errorCode: 'DIRECT_IMAGE_BYPASS_ABOLISHED',
    replacementTools: ['assess_visual_opportunities', 'propose_visual_generation'],
  },
  ...effectNoOp('edit_image', 'DIRECT_IMAGE_BYPASS_ABOLISHED'),
});
