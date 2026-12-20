import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  ALL_CORE_READONLY_TOOL_IDS,
  dramaticMisalignmentSchema,
  GENRE_TAXONOMY,
  filterGenreTaxonomyForContentMode,
  findGenreValueOfTag,
  pacingCurveSchema,
  projectPacingCurveForReadContext,
  resolveActivePlaybookRefs,
  resolveEffectiveRatingTrack,
  sceneAgendaSubtextItemSchema,
  undercurrentCollisionItemSchema,
  worldGuardrailsSchema,
  worldSimulationSheetSchema,
  type AssetCard,
  type EpisodeOutline,
  type SceneAgendaSubtextItem,
  type SceneGraph,
  type SceneNode,
  type UndercurrentCollisionItem,
  type WorldGuardrails,
} from '@closure/shared-contracts';
import { chapterBriefSchema } from '@closure/shared-contracts/agent-tools';
import {
  readAtlasDocument,
  type AtlasWorkspace,
  type SpatialObject,
} from '@closure/shared-contracts/atlas';
import {
  collectChapterSceneIds,
  compileGoldenFingerSuppressionConstraints,
} from './brief-compiler-node';
import {
  mergeDualReviewResults,
  runScreenwritingProseAuditor,
  SCREENWRITING_PROSE_AUDITOR_ARTIFACT_KEY,
  SELF_REVISION_LESSONS_ARTIFACT_KEY,
  type ScreenwritingProseAuditResult,
} from './screenwritingProseAuditor';
import {
  createReaderAuditNode as createBaseReaderAuditNode,
  type ChapterLlmNodeDeps,
  type ReviewArtifact,
} from './chapter-nodes';
import { currentNativeChapterOperation } from './native-chapter-operation';
import { runBoundedInChainReadonlyToolLoop } from './revision-optimizer-node';
import { logger } from '../logger';
import {
  RELATION_ADVANCE_CAP_AUDIT_RULE,
  clampSycophancySeverity,
  collectRelationAdvanceCapsForAudit,
  readAssetCardsForReview,
  readReviewReadContext,
} from './multiReviewAuditHelpers';
export { clampSycophancySeverity };
import { resolveRelaxedAuditDimensionsFromArtifacts } from '../runtime/tavernSovereignty';
import { registry } from '../tool/registry';
import { formatCompactPromptKv } from '../utils/compactPromptKv';
import { isAbortError, type GenerateFn } from './llm-node';
import { loadSafeAtlasPreloadSync, matchDramaticMisalignmentCue } from './world-sim-precheck';
import {
  compileConditionalFeedbackFromRun,
  extractChapterRuleOverrides,
  loadProjectWritingRulesSync,
} from '../writing-rules/projectRulesLoader';
import {
  buildVisualEvidenceInlineImages,
  formatCanonicalVisualEvidenceTextBlock,
  normalizeCanonicalVisualEvidence,
  resolveModelSupportsVision,
} from './visual-canon-evidence';
import {
  QUALITY_REVIEW_PROMPT_VERSION,
  qualityReviewAnchors,
  sha256Canonical,
  verifySixGramEvidenceSupport,
  type QualityReviewAnchor,
  type QualityReviewArtifact,
  type QualityReviewDimension,
  type QualityReviewIssue,
} from './anchorQualityReview';
import { generate as defaultGenerate } from '../provider/ipc-provider';
import * as taskRouting from '../runtime/taskModelRouting';
import * as standaloneRev from './standaloneChapterReview';
import type { AgentNode, NodeResult, NodeRunInput, RunSnapshot } from '../contracts/run';
import type { SessionInlineImage, ToolContext } from '../types';

export const MULTI_REVIEW_ALLOWED_TOOLS: readonly string[] = [...ALL_CORE_READONLY_TOOL_IDS];

const ADULT_ONLY_PLAYBOOK_IDS: ReadonlySet<string> = new Set(
  GENRE_TAXONOMY.flatMap((axis) =>
    axis.values
      .filter((entry) => entry.adultOnly === true && typeof entry.playbookRef === 'string')
      .map((entry) => entry.playbookRef as string),
  ),
);

const ADULT_ONLY_PLAYBOOK_HEADINGS: readonly string[] = [
  '高张力禁忌背德与体面溃散剧情向成人言情',
  'ABO信息素、魅魔异种、修真双修与特殊设定成人向创作',
];

const ADULT_RATING_SCOPE_RE = /rating_scope\s*:\s*["']?adult_only["']?/i;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
const strOf = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

function resolveBasisProject(
  artifacts: Record<string, unknown>,
): Record<string, unknown> | undefined {
  return asRecord(asRecord(artifacts['native_chapter_source_basis'])?.project);
}

function isDecimalInterludeDisplayNumber(displayNumber: unknown): boolean {
  return typeof displayNumber === 'string' && /^\d+\.\d+$/.test(displayNumber.trim());
}

/** 解析是否允许召回 adult_only 流派手册：公开章 false，纯 R18/解限章 true。 */
export function resolveChapterAllowAdult(
  artifacts: Record<string, unknown>,
  episodeId?: string,
  projectPath?: string | null,
): boolean {
  if (typeof artifacts['allow_adult'] === 'boolean') return artifacts['allow_adult'];
  if (typeof artifacts['allowAdult'] === 'boolean') return artifacts['allowAdult'];

  const basisProject = resolveBasisProject(artifacts);
  const novelRecord = asRecord(basisProject?.novel);
  const diskRules = loadProjectWritingRulesSync(projectPath, artifacts);
  const writingRules =
    asRecord(artifacts['writing_rules'] ?? artifacts['writingRules']) ??
    asRecord(basisProject?.writing_rules ?? basisProject?.writingRules) ??
    asRecord(novelRecord?.writing_rules ?? novelRecord?.writingRules) ??
    (diskRules as unknown as Record<string, unknown> | undefined);
  const creativeBrief =
    asRecord(artifacts['creative_brief']) ?? asRecord(basisProject?.creative_brief);
  const rawProfile =
    strOf(artifacts['book_distribution_profile']) ??
    strOf(writingRules?.bookDistributionProfile) ??
    strOf(creativeBrief?.content_mode);
  const briefInput = asRecord(artifacts['chapter_brief_input']);
  const draftInitial = asRecord(artifacts['draft.initial']);
  const targetChapterId = strOf(briefInput?.chapterId) ?? strOf(draftInitial?.chapterId);
  const targetEpisodeId = episodeId ?? strOf(briefInput?.episodeId);
  const diskOrMemOverrides = extractChapterRuleOverrides(artifacts, {
    projectPath,
    chapterId: targetChapterId,
    episodeId: targetEpisodeId,
  });
  const chapterOverrides =
    asRecord(artifacts['chapter_rule_overrides'] ?? artifacts['chapterRuleOverrides']) ??
    (diskOrMemOverrides as unknown as Record<string, unknown> | undefined);
  let distPolicy =
    asRecord(artifacts['chapter_distribution_policy'] ?? artifacts['chapterDistributionPolicy']) ??
    asRecord(chapterOverrides?.distributionPolicy ?? diskOrMemOverrides?.distributionPolicy);
  if (!distPolicy) {
    const chaptersRaw =
      (Array.isArray(artifacts['novel_chapters']) ? artifacts['novel_chapters'] : undefined) ??
      (Array.isArray(novelRecord?.chapters) ? novelRecord.chapters : undefined);
    if (Array.isArray(chaptersRaw)) {
      const matched = chaptersRaw.find((raw) => {
        const ch = asRecord(raw);
        if (!ch) return false;
        if (targetChapterId && (ch.id === targetChapterId || ch.chapterId === targetChapterId))
          return true;
        return Boolean(
          targetEpisodeId &&
            (ch.episodeId === targetEpisodeId || ch.episode_id === targetEpisodeId),
        );
      });
      const chRec = asRecord(matched);
      distPolicy =
        asRecord(chRec?.distributionPolicy) ??
        asRecord(asRecord(chRec?.ruleOverrides)?.distributionPolicy) ??
        chRec;
    }
  }
  const distributionMode = strOf(
    distPolicy?.distributionMode ?? distPolicy?.distribution_mode,
  )?.trim();
  const normalizedProfile = rawProfile?.trim().toLowerCase();
  const mappedProfile =
    normalizedProfile === 'r18' || normalizedProfile === 'adult_only'
      ? 'adult_native_r18'
      : normalizedProfile;
  const chapterKind = strOf(distPolicy?.chapterKind ?? distPolicy?.chapter_kind);
  const displayNum = distPolicy?.displayNumber ?? distPolicy?.display_number;
  const effectiveChapterMode =
    distributionMode ??
    (mappedProfile === 'dual_track_hybrid' &&
    (chapterKind === 'interlude' ||
      chapterKind === 'interlude_bonus' ||
      isDecimalInterludeDisplayNumber(displayNum))
      ? 'internal_unlocked'
      : undefined);
  return resolveEffectiveRatingTrack({
    bookDistributionProfile: mappedProfile,
    chapterDistributionMode: effectiveChapterMode,
  }).allowAdult;
}

export interface PreparedPlaybookQuery {
  shouldQuery: boolean;
  searchTags: string[];
  activePlaybookRefs: string[];
}

/** 构造检索前标签集：allowAdult=false 物理剔除 adultOnly 标签与手册引用。 */
export function preparePlaybookQueryForContentMode(
  genreTags: readonly string[],
  options: { allowAdult: boolean; tagsCap?: number },
): PreparedPlaybookQuery {
  const cap = options.tagsCap ?? 8;
  const normalized = [...new Set(genreTags.map((t) => t.trim()).filter((t) => t.length > 0))].slice(
    0,
    cap,
  );
  if (normalized.length === 0) {
    return { shouldQuery: false, searchTags: [], activePlaybookRefs: [] };
  }

  const activePlaybookRefs = resolveActivePlaybookRefs(
    { genreTags: normalized },
    { allowAdult: options.allowAdult },
  );
  const allowedAxes = filterGenreTaxonomyForContentMode({ allowAdult: options.allowAdult });

  const filteredSeedTags = normalized.filter((tag) => {
    if (options.allowAdult) return true;
    const lookup = findGenreValueOfTag(tag);
    if (lookup?.adultOnly === true) return false;
    if (lookup?.playbookRef && ADULT_ONLY_PLAYBOOK_IDS.has(lookup.playbookRef)) return false;
    if (ADULT_ONLY_PLAYBOOK_IDS.has(tag)) return false;
    return true;
  });

  if (filteredSeedTags.length === 0) {
    return { shouldQuery: false, searchTags: [], activePlaybookRefs };
  }

  const expandTagWithAllowedAxes = (tag: string): string[] => {
    const lower = tag.toLowerCase();
    for (const axis of allowedAxes) {
      const entry = axis.values.find(
        (v) =>
          v.value.toLowerCase() === lower ||
          (v.aliases?.some((a) => a.toLowerCase() === lower) ?? false),
      );
      if (entry) {
        return [tag, entry.value, ...(entry.aliases ?? [])];
      }
    }
    return [tag];
  };

  const searchTags = [...new Set(filteredSeedTags.flatMap(expandTagWithAllowedAxes))];
  return {
    shouldQuery: searchTags.length > 0,
    searchTags,
    activePlaybookRefs,
  };
}

function isAdultOnlyHitRecord(hit: Record<string, unknown>): boolean {
  const craftId = strOf(hit.craftId)?.trim() ?? '';
  const id = strOf(hit.id)?.trim() ?? '';
  if ((craftId && ADULT_ONLY_PLAYBOOK_IDS.has(craftId)) || (id && ADULT_ONLY_PLAYBOOK_IDS.has(id)))
    return true;
  if (
    strOf(hit.ratingScope ?? hit.rating_scope)
      ?.trim()
      .toLowerCase() === 'adult_only'
  )
    return true;
  const name = strOf(hit.name)?.trim() ?? '';
  if (name && ADULT_ONLY_PLAYBOOK_HEADINGS.some((heading) => name.includes(heading))) return true;
  if (ADULT_RATING_SCOPE_RE.test(strOf(hit.bodyText) ?? '')) return true;
  if (Array.isArray(hit.tags) && hit.tags.length > 0) {
    const stringTags = hit.tags.filter(
      (t): t is string => typeof t === 'string' && t.trim() !== '',
    );
    if (
      stringTags.length > 0 &&
      stringTags.every((t) => findGenreValueOfTag(t)?.adultOnly === true)
    )
      return true;
  }
  return false;
}

function isAdultOnlyMarkdownSection(section: string): boolean {
  if (ADULT_RATING_SCOPE_RE.test(section)) return true;
  for (const adultId of ADULT_ONLY_PLAYBOOK_IDS) if (section.includes(adultId)) return true;
  return ADULT_ONLY_PLAYBOOK_HEADINGS.some((heading) => section.includes(heading));
}

/** Strip adult_only playbook hits when allowAdult is false. */
export function filterPlaybookOutputForContentMode(input: {
  output: string;
  metadata?: unknown;
  allowAdult: boolean;
}): string {
  if (input.allowAdult) return input.output;
  if (!input.output.trim()) return '';
  const hits = asRecord(input.metadata)?.hits;
  const sections = input.output.split(/\n\n(?=##\s+)/);
  if (Array.isArray(hits) && hits.length > 0) {
    const allowed = hits.map((raw) => {
      const rec = asRecord(raw);
      return rec ? !isAdultOnlyHitRecord(rec) : true;
    });
    if (allowed.every((flag) => !flag)) return '';
    if (sections.length === hits.length) {
      return sections
        .filter((sec, idx) => allowed[idx] && !isAdultOnlyMarkdownSection(sec))
        .join('\n\n')
        .trim();
    }
  }
  return sections
    .filter((sec) => !isAdultOnlyMarkdownSection(sec))
    .join('\n\n')
    .trim();
}

function extractActiveWorldGuardrails(
  artifacts: Record<string, unknown>,
): WorldGuardrails | undefined {
  const basisProject = resolveBasisProject(artifacts);
  const worldSetting =
    asRecord(artifacts['world_setting']) ?? asRecord(basisProject?.world_setting);
  const genreContract = asRecord(artifacts['genreContract']);
  const candidate =
    artifacts['world_guardrails'] ??
    worldSetting?.world_guardrails ??
    genreContract?.world_guardrails;
  if (!candidate || typeof candidate !== 'object') return undefined;
  const parsed = worldGuardrailsSchema.safeParse(candidate);
  if (!parsed.success) return undefined;
  const data = parsed.data;
  const hasAnyEnabled =
    data.rationalAntagonistAndAntiSycophancy?.enabled === true ||
    data.reversalThreeConditions?.enabled === true ||
    data.antiDeusExMachinaAndSanderson?.enabled === true ||
    data.powerAndMapGuard?.enabled === true ||
    data.romanceAndPersonaGuard?.enabled === true ||
    data.canonAndRuleGuard?.enabled === true;
  return hasAnyEnabled ? data : undefined;
}

/** Build anti-collapse, character autonomy, rating policy, and conditional review feedback context. */
export function buildAntiCollapseAuditContext(
  artifacts: Record<string, unknown>,
  episodeId?: string,
  projectPath?: string | null,
): string {
  const basisProject = resolveBasisProject(artifacts);
  const guardrails = extractActiveWorldGuardrails(artifacts);
  const assetCards = artifacts['asset_cards'] ?? basisProject?.asset_cards;
  const episodeOutlines = artifacts['episode_outlines'] ?? basisProject?.episode_outlines;
  const outlineRecord = asRecord(basisProject?.outline_v2) ?? asRecord(basisProject?.outline);
  const outlinePhases = artifacts['outline_phases'] ?? outlineRecord?.phases;
  const sceneGraph = (artifacts['scene_graph'] ?? basisProject?.scene_graph) as
    | SceneGraph
    | undefined;

  const suppressionDirectives = compileGoldenFingerSuppressionConstraints({
    episodeId,
    episodeOutlines,
    outlinePhases,
    assetCards,
  });

  const normalizedOutlines = Array.isArray(episodeOutlines)
    ? (episodeOutlines as EpisodeOutline[])
    : Array.isArray((episodeOutlines as { episodes?: unknown } | undefined)?.episodes)
      ? (episodeOutlines as { episodes: EpisodeOutline[] }).episodes
      : undefined;
  const chapterSceneIds = collectChapterSceneIds(sceneGraph, episodeId, normalizedOutlines);
  const presentAssetIds = new Set<string>();
  if (sceneGraph && chapterSceneIds.size > 0) {
    for (const node of sceneGraph.nodes) {
      if (!chapterSceneIds.has(node.id)) continue;
      for (const ref of node.assetRefs ?? []) {
        if (ref.trim()) presentAssetIds.add(ref.trim());
      }
    }
  }

  const chapterScenes =
    sceneGraph && chapterSceneIds.size > 0
      ? sceneGraph.nodes.filter((node) => chapterSceneIds.has(node.id))
      : [];
  const parsedBriefForAudit = chapterBriefSchema.safeParse(artifacts['chapter_brief']);
  const briefForAudit = parsedBriefForAudit.success ? parsedBriefForAudit.data : undefined;
  const parsedSheetForAudit = worldSimulationSheetSchema.safeParse(
    artifacts['world_simulation_sheet'] ?? briefForAudit?.worldSimulationSheet,
  );
  const sheetForAudit = parsedSheetForAudit.success ? parsedSheetForAudit.data : undefined;

  const sceneAgendaSubtexts: SceneAgendaSubtextItem[] = [];
  const rawSubtexts =
    briefForAudit?.sceneAgendaSubtexts ??
    sheetForAudit?.sceneAgendaSubtexts ??
    (asRecord(artifacts['chapter_brief'])?.sceneAgendaSubtexts as unknown);
  if (Array.isArray(rawSubtexts)) {
    for (const item of rawSubtexts) {
      const parsed = sceneAgendaSubtextItemSchema.safeParse(item);
      if (parsed.success) sceneAgendaSubtexts.push(parsed.data);
    }
  }

  const undercurrentCollisions: UndercurrentCollisionItem[] = [];
  const rawCollisions =
    briefForAudit?.undercurrentCollisions ??
    sheetForAudit?.undercurrentCollisions ??
    (asRecord(artifacts['chapter_brief'])?.undercurrentCollisions as unknown);
  if (Array.isArray(rawCollisions)) {
    for (const item of rawCollisions) {
      const parsed = undercurrentCollisionItemSchema.safeParse(item);
      if (parsed.success) undercurrentCollisions.push(parsed.data);
    }
  }

  const dramaticMisalignmentCues: Array<{
    actorId: string;
    actorName: string;
    dramaticMisalignmentCue: string;
  }> = [];
  const seenMisalignmentActorIds = new Set<string>();
  for (const sub of sceneAgendaSubtexts) {
    if (sub.dramaticMisalignmentCue?.trim()) {
      seenMisalignmentActorIds.add(sub.actorId);
      dramaticMisalignmentCues.push({
        actorId: sub.actorId,
        actorName: sub.actorName,
        dramaticMisalignmentCue: sub.dramaticMisalignmentCue.trim(),
      });
    }
  }

  const normalizedAssetCardsForCue = Array.isArray(assetCards) ? (assetCards as AssetCard[]) : [];
  const currentEpisodeForCue =
    episodeId && Array.isArray(normalizedOutlines)
      ? normalizedOutlines.find((ep) => ep.id === episodeId)
      : undefined;

  const npcAutonomySummaries: Array<Record<string, unknown>> = [];
  const masqueradeSummaries: Array<Record<string, unknown>> = [];
  if (Array.isArray(assetCards)) {
    for (const rawCard of assetCards) {
      const card = asRecord(rawCard);
      if (!card || card.type !== 'character') continue;
      const cardId = typeof card.id === 'string' ? card.id.trim() : '';
      const cardName = typeof card.name === 'string' ? card.name.trim() : cardId;
      if (presentAssetIds.size > 0 && cardId && !presentAssetIds.has(cardId)) continue;

      const autonomy = asRecord(card.npcAutonomy);
      if (
        autonomy &&
        (autonomy.independentAgenda ||
          autonomy.localSuperiority ||
          autonomy.resourceCeiling ||
          autonomy.flipPrerequisites)
      ) {
        npcAutonomySummaries.push({
          characterId: cardId,
          characterName: cardName,
          ...autonomy,
        });
      }

      if (Array.isArray(card.masqueradeIdentities) && card.masqueradeIdentities.length > 0) {
        masqueradeSummaries.push({
          ownerCharacterId: cardId,
          ownerCharacterName: cardName,
          masquerades: card.masqueradeIdentities,
        });
      }

      if (cardId && !seenMisalignmentActorIds.has(cardId) && card.dramaticMisalignment) {
        const parsedDm = dramaticMisalignmentSchema.safeParse(card.dramaticMisalignment);
        if (parsedDm.success) {
          const hit = matchDramaticMisalignmentCue({
            actorName: cardName,
            misalignment: parsedDm.data,
            chapterScenes,
            assetCards: normalizedAssetCardsForCue,
            brief: briefForAudit,
            episodeTitle: currentEpisodeForCue?.title,
            episodeSummary: currentEpisodeForCue?.summary,
          });
          if (hit) {
            seenMisalignmentActorIds.add(cardId);
            dramaticMisalignmentCues.push({
              actorId: cardId,
              actorName: cardName,
              dramaticMisalignmentCue: hit.cueText,
            });
          }
        }
      }
    }
  }

  const diskRules = loadProjectWritingRulesSync(projectPath, artifacts);
  const writingRules =
    asRecord(artifacts['writing_rules'] ?? artifacts['writingRules']) ??
    asRecord(basisProject?.writing_rules ?? basisProject?.writingRules) ??
    (diskRules as unknown as Record<string, unknown> | undefined);
  const chapterIdForAudit = strOf(asRecord(artifacts['chapter_brief_input'])?.chapterId);
  const diskOrMemOverrides = extractChapterRuleOverrides(artifacts, {
    projectPath,
    chapterId: chapterIdForAudit,
    episodeId,
  });
  const chapterPolicy =
    asRecord(artifacts['chapter_distribution_policy'] ?? artifacts['chapterDistributionPolicy']) ??
    asRecord(asRecord(artifacts['chapter_rule_overrides'])?.distributionPolicy) ??
    asRecord(diskOrMemOverrides?.distributionPolicy);

  const allowAdultForAudit = resolveChapterAllowAdult(artifacts, episodeId, projectPath);
  const conditionalFeedbackBlock = compileConditionalFeedbackFromRun({
    artifacts,
    applyTo: 'review',
    projectPath,
    rulesConfig: diskRules,
    chapterOverrides: diskOrMemOverrides,
    allowAdult: allowAdultForAudit,
    chapterId: chapterIdForAudit,
    episodeId,
    includeEphemeralNote: artifacts['include_ephemeral_revision_note'] === true,
  }).promptBlock;

  let ratingCeilingSummary: Record<string, unknown> | undefined;
  if (writingRules || chapterPolicy) {
    const activeCeiling = allowAdultForAudit
      ? (asRecord(chapterPolicy?.unlockedRatingCeiling) ?? { sex: 'S4', violence: 'V2' })
      : (asRecord(writingRules?.publicPlatformCeiling) ?? { sex: 'S2', violence: 'V2' });
    ratingCeilingSummary = {
      bookDistributionProfile: writingRules?.bookDistributionProfile ?? 'public_serialized',
      distributionMode:
        chapterPolicy?.distributionMode ??
        (allowAdultForAudit ? 'internal_unlocked' : 'public_platform'),
      allowAdult: allowAdultForAudit,
      activeRatingCeiling: activeCeiling,
    };
  }

  const relationAdvanceCaps = collectRelationAdvanceCapsForAudit(chapterScenes);
  const hasCoreAudit =
    Boolean(guardrails) ||
    suppressionDirectives.length > 0 ||
    npcAutonomySummaries.length > 0 ||
    masqueradeSummaries.length > 0 ||
    sceneAgendaSubtexts.length > 0 ||
    dramaticMisalignmentCues.length > 0 ||
    undercurrentCollisions.length > 0 ||
    relationAdvanceCaps.length > 0 ||
    Boolean(ratingCeilingSummary);
  if (!hasCoreAudit && !conditionalFeedbackBlock) return '';

  const sections: string[] = [];
  if (hasCoreAudit) {
    const payload: Record<string, unknown> = {
      ...(guardrails ? { worldGuardrails: guardrails } : {}),
      ...(suppressionDirectives.length > 0
        ? { activeGoldenFingerSuppressions: suppressionDirectives }
        : {}),
      ...(npcAutonomySummaries.length > 0 ? { characterNpcAutonomy: npcAutonomySummaries } : {}),
      ...(masqueradeSummaries.length > 0
        ? { characterMasqueradeIdentities: masqueradeSummaries }
        : {}),
      ...(sceneAgendaSubtexts.length > 0 ? { sceneAgendaSubtexts } : {}),
      ...(dramaticMisalignmentCues.length > 0 ? { dramaticMisalignmentCues } : {}),
      ...(undercurrentCollisions.length > 0 ? { undercurrentCollisions } : {}),
      ...(relationAdvanceCaps.length > 0
        ? { relationAdvanceCaps, relationAdvanceCapAuditRule: RELATION_ADVANCE_CAP_AUDIT_RULE }
        : {}),
      ...(ratingCeilingSummary ? { chapterRatingPolicy: ratingCeilingSummary } : {}),
    };
    sections.push(`【防写崩护栏与卡片硬锁审计上下文】\n${formatCompactPromptKv(payload)}`);
  }
  if (conditionalFeedbackBlock) sections.push(conditionalFeedbackBlock);
  return `\n\n${sections.join('\n\n')}`;
}

export interface PostWriteSymmetryContext {
  atlasContext: string;
  pacingTarget: string;
}

/** Build post-write symmetry context (Atlas topology, worldSimulationSheet, pacing_curve). */
export async function buildPostWriteSymmetryContext(params: {
  projectPath?: string;
  artifacts: Record<string, unknown>;
  episodeId?: string;
  episodeScenes: readonly SceneNode[];
  draftText: string;
  signal?: AbortSignal;
}): Promise<PostWriteSymmetryContext> {
  const { projectPath, artifacts, episodeId, episodeScenes, draftText, signal } = params;
  const safeProjectPath =
    typeof projectPath === 'string' && projectPath.trim().length > 0 ? projectPath : '';
  if (draftText.trim().length === 0) {
    return { atlasContext: '', pacingTarget: '' };
  }
  const readContext = readReviewReadContext(artifacts);
  const briefParsed = chapterBriefSchema.safeParse(artifacts['chapter_brief']);
  const brief = briefParsed.success ? briefParsed.data : undefined;

  const atlasBlocks: string[] = [];
  const simSheetParsed = worldSimulationSheetSchema.safeParse(
    artifacts['world_simulation_sheet'] ?? brief?.worldSimulationSheet,
  );
  if (simSheetParsed.success) {
    const s = simSheetParsed.data;
    if (s.spatialBoundaries?.length)
      atlasBlocks.push(
        `【写前推演空间与时间边界】\n${s.spatialBoundaries.map((l) => `- ${l}`).join('\n')}`,
      );
    if (s.cognitionIsolation?.length)
      atlasBlocks.push(
        `【写前认知隔离铁律】\n${s.cognitionIsolation.map((l) => `- ${l}`).join('\n')}`,
      );
    if (s.summaryText?.trim()) atlasBlocks.push(`【写前状态推演摘要】\n${s.summaryText.trim()}`);
  }
  if (brief?.preloadedSections?.atlas?.trim())
    atlasBlocks.push(`【写前预装地图摘要】\n${brief.preloadedSections.atlas.trim()}`);
  const rawBriefAlerts = asRecord(artifacts['chapter_brief'])?.atlasRouteAlerts;
  const briefAtlasRouteAlerts = Array.isArray(rawBriefAlerts)
    ? rawBriefAlerts.filter((l): l is string => typeof l === 'string' && l.trim().length > 0)
    : [];
  if (briefAtlasRouteAlerts.length > 0)
    atlasBlocks.push(
      `【写前地图路线警示】\n${briefAtlasRouteAlerts.map((l) => `- ${l}`).join('\n')}`,
    );
  const assetCards = readAssetCardsForReview(artifacts);
  const cardIds = Array.from(
    new Set(episodeScenes.flatMap((s) => (Array.isArray(s.assetRefs) ? s.assetRefs : []))),
  );
  const preload = safeProjectPath
    ? loadSafeAtlasPreloadSync({
        projectPath: safeProjectPath,
        readContext,
        chapterScenes: episodeScenes,
        assetCards,
        cardIds,
        atlasToolPayload: artifacts['atlas_context'],
      })
    : { hasActiveAtlas: false, routeAlerts: [] };
  if (preload.summaryText && !brief?.preloadedSections?.atlas)
    atlasBlocks.push(`【项目地图实时拓扑与地标】\n${preload.summaryText}`);
  if (preload.routeAlerts.length > 0 && briefAtlasRouteAlerts.length === 0)
    atlasBlocks.push(`【地图路线警示】\n${preload.routeAlerts.map((l) => `- ${l}`).join('\n')}`);
  const activeChapterOp = currentNativeChapterOperation();
  let opToolCtx:
    | ReturnType<NonNullable<ReturnType<typeof currentNativeChapterOperation>>['readToolContext']>
    | undefined;
  if (activeChapterOp && (!safeProjectPath || activeChapterOp.projectPath === safeProjectPath)) {
    try {
      opToolCtx = activeChapterOp.readToolContext();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (
        msg !== 'read-context-chain-cancellation-unavailable' &&
        msg !== 'read-context-chain-unavailable' &&
        msg !== 'read-context-chain-original-unavailable'
      )
        throw err;
    }
  }
  const effectiveReadContext =
    opToolCtx?.readContext ?? activeChapterOp?.readContext ?? readContext;
  const effectiveTurnRef =
    opToolCtx?.nativeTurnReference ??
    (artifacts['native_turn_reference'] as ToolContext['nativeTurnReference'] | undefined);
  const effectiveSessionId =
    opToolCtx?.sessionId ?? activeChapterOp?.operation?.sessionId ?? readContext?.sessionId ?? '';
  let loadedWorkspace: AtlasWorkspace | undefined;
  if (safeProjectPath) {
    const atlasFilePath = path.join(safeProjectPath, 'maps', 'atlas.json');
    if (existsSync(atlasFilePath)) {
      try {
        const parsedAtlas = readAtlasDocument(readFileSync(atlasFilePath, 'utf8'));
        if (parsedAtlas.status === 'ok') loadedWorkspace = parsedAtlas.workspace;
      } catch {
        loadedWorkspace = undefined;
      }
    }
  }

  if (safeProjectPath && loadedWorkspace && effectiveReadContext?.h.kind !== 'unavailable') {
    const objs = loadedWorkspace.objects ?? {};
    const conns = loadedWorkspace.connections ?? {};
    const objList = Object.values(objs);
    const rawSceneLocationRefs: string[] = [];
    const pushRef = (r: string) => {
      if (r && !rawSceneLocationRefs.includes(r)) rawSceneLocationRefs.push(r);
    };
    for (const s of episodeScenes) {
      const sRec = s as unknown as Record<string, unknown>;
      for (const k of ['locationRef', 'location']) {
        const directRef = strOf(sRec[k])?.trim();
        if (directRef) pushRef(directRef);
      }
      for (const ref of s.assetRefs ?? []) {
        const isLoc = assetCards.some((c) => c.id === ref && c.type === 'location');
        if (isLoc || objs[ref] || objList.some((o) => o.locationId === ref)) pushRef(ref);
      }
    }

    const resolvedAdoptedObjects: SpatialObject[] = [];
    const unadoptedAlerts: string[] = [];
    const lifecycleOf = (o: SpatialObject): string =>
      String(
        o.adoption === 'plan' || o.adoption === 'candidate'
          ? o.adoption
          : ((o as unknown as Record<string, unknown>).status ??
              asRecord(o.properties)?.lifecycle ??
              ''),
      );
    const resolveSpatialObj = (ref: string): SpatialObject | undefined => {
      if (objs[ref]) return objs[ref];
      const byLoc = objList.find((o) => o.locationId === ref);
      if (byLoc) return byLoc;
      const card = assetCards.find((c) => c.id === ref);
      return card?.name ? objList.find((o) => o.title === card.name) : undefined;
    };

    for (const ref of rawSceneLocationRefs) {
      const spObj = resolveSpatialObj(ref);
      if (!spObj) continue;
      const lifecycle = lifecycleOf(spObj);
      const storyState = String(asRecord(spObj.properties)?.storyState ?? '');
      if (lifecycle === 'plan' || lifecycle === 'candidate') {
        unadoptedAlerts.push(
          `空间对象「${spObj.title}」(${spObj.objectId}) 当前处于 [${lifecycle}] 未正式采纳态，正文不得将其当作既定已建成的物理事实`,
        );
        continue;
      }
      if (storyState === 'destroyed' || storyState === 'sealed') {
        unadoptedAlerts.push(
          `空间对象「${spObj.title}」(${spObj.objectId}) 当前剧情状态为 [${storyState}]，若正文将其当作完好通行空间则构成吃书`,
        );
      }
      if (!resolvedAdoptedObjects.some((o) => o.objectId === spObj.objectId))
        resolvedAdoptedObjects.push(spObj);
    }

    for (const obj of objList) {
      const lifecycle = lifecycleOf(obj);
      if (
        (lifecycle === 'plan' || lifecycle === 'candidate') &&
        obj.title &&
        draftText.includes(obj.title)
      ) {
        const msg = `正文中提及的「${obj.title}」(${obj.objectId}) 在地图中仍为 [${lifecycle}] 规划/候选态`;
        if (!unadoptedAlerts.includes(msg)) unadoptedAlerts.push(msg);
      }
    }
    if (unadoptedAlerts.length > 0) {
      atlasBlocks.push(
        `【地图未采纳/损毁状态核查警示】\n${unadoptedAlerts.map((a) => `- ${a}`).join('\n')}`,
      );
    }

    if (resolvedAdoptedObjects.length >= 2) {
      const condAlerts: string[] = [];
      for (let i = 0; i < resolvedAdoptedObjects.length - 1; i += 1) {
        const fromObj = resolvedAdoptedObjects[i]!;
        const toObj = resolvedAdoptedObjects[i + 1]!;
        for (const conn of Object.values(conns)) {
          const cFrom = conn.from?.objectId;
          const cTo = (conn.destination as { objectId?: string } | undefined)?.objectId;
          const matchesPair =
            (cFrom === fromObj.objectId && cTo === toObj.objectId) ||
            (cFrom === toObj.objectId && cTo === fromObj.objectId);
          if (!matchesPair) continue;
          if (
            conn.direction === 'forward' &&
            cFrom === toObj.objectId &&
            cTo === fromObj.objectId
          ) {
            condAlerts.push(
              `单向通路警示：${toObj.title} -> ${fromObj.title} (${conn.connectionId}) 为单向通行，逆行违反拓扑`,
            );
          }
          if (conn.condition != null) {
            condAlerts.push(
              `连接条件约束 (${fromObj.title} <-> ${toObj.title}, ${conn.connectionId})：condition=${formatCompactPromptKv(conn.condition)}`,
            );
          }
        }
      }
      if (condAlerts.length > 0)
        atlasBlocks.push(`【场景转移通路条件核查】\n${condAlerts.map((c) => `- ${c}`).join('\n')}`);
    }

    const baseToolCtx: ToolContext = {
      projectPath: safeProjectPath,
      sessionId: effectiveSessionId,
      abort: opToolCtx
        ? AbortSignal.any([opToolCtx.abort, signal ?? new AbortController().signal])
        : (signal ?? new AbortController().signal),
      ...(effectiveReadContext ? { readContext: effectiveReadContext } : {}),
      ...(effectiveTurnRef ? { nativeTurnReference: effectiveTurnRef } : {}),
    };

    const routeTool = registry.get('atlas_route');
    if (routeTool?.id === 'atlas_route' && resolvedAdoptedObjects.length >= 2) {
      const routeLines: string[] = [];
      for (let i = 0; i < Math.min(resolvedAdoptedObjects.length - 1, 3); i++) {
        const fromObj = resolvedAdoptedObjects[i]!;
        const toObj = resolvedAdoptedObjects[i + 1]!;
        try {
          const res = await routeTool.execute(
            {
              input: {
                fromObjectId: fromObj.objectId,
                toObjectId: toObj.objectId,
                metric: 'duration',
              },
            },
            baseToolCtx,
          );
          if (typeof res.output === 'string' && res.output.trim()) {
            routeLines.push(
              `- ${fromObj.title}(${fromObj.objectId}) -> ${toObj.title}(${toObj.objectId}): ${res.output.trim().slice(0, 240)}`,
            );
          }
        } catch (err) {
          if (signal?.aborted && isAbortError(err)) throw err;
        }
      }
      if (routeLines.length > 0)
        atlasBlocks.push(`【地图路程核对结果 (atlas_route)】\n${routeLines.join('\n')}`);
    }

    const checkTool = registry.get('atlas_check');
    if (checkTool?.id === 'atlas_check' && resolvedAdoptedObjects.length > 0) {
      try {
        const geometryProposal = {
          kind: 'object-geometry' as const,
          baseRevision: loadedWorkspace.revision,
          changes: resolvedAdoptedObjects.slice(0, 32).map((obj) => ({
            objectId: obj.objectId,
            baseVersion: obj.version,
            geometry: obj.geometry ?? null,
          })),
        };
        const res = await checkTool.execute({ input: geometryProposal }, baseToolCtx);
        if (typeof res.output === 'string' && res.output.trim())
          atlasBlocks.push(
            `【地图拓扑一致性校验 (atlas_check)】\n${res.output.trim().slice(0, 400)}`,
          );
      } catch (err) {
        if (signal?.aborted && isAbortError(err)) throw err;
      }
    }
  }

  let pacingTarget = '';
  let pacingCurve = pacingCurveSchema.safeParse(artifacts['pacing_curve']).data;
  if (!pacingCurve && safeProjectPath && effectiveReadContext?.h.kind !== 'unavailable') {
    const pacingTool = registry.get('pacing_curve_read');
    if (pacingTool && pacingTool.id === 'pacing_curve_read') {
      try {
        const res = await pacingTool.execute(
          {},
          {
            projectPath: safeProjectPath,
            sessionId: effectiveSessionId,
            abort: signal ?? new AbortController().signal,
            ...(effectiveReadContext ? { readContext: effectiveReadContext } : {}),
            ...(effectiveTurnRef ? { nativeTurnReference: effectiveTurnRef } : {}),
          },
        );
        const metaCurve = (res.metadata as { curve?: unknown } | undefined)?.curve;
        const parsed = pacingCurveSchema.safeParse(metaCurve);
        if (parsed.success) pacingCurve = parsed.data;
      } catch (err) {
        if (signal?.aborted && isAbortError(err)) throw err;
      }
    }
  }
  if (pacingCurve && Array.isArray(pacingCurve.points) && pacingCurve.points.length > 0) {
    const sceneGraph = artifacts['scene_graph'] as SceneGraph | undefined;
    const rawOutlines = artifacts['episode_outlines'];
    const episodes = Array.isArray(rawOutlines) ? (rawOutlines as EpisodeOutline[]) : undefined;
    const targetRefs = new Set<string>(episodeScenes.map((s) => s.id));
    if (episodeId) targetRefs.add(episodeId);
    const points = readContext
      ? (() => {
          const proj = projectPacingCurveForReadContext(pacingCurve, {
            readContext,
            episodes,
            sceneGraph,
          });
          return proj.ok && proj.data ? proj.data.points : [];
        })()
      : targetRefs.size > 0
        ? pacingCurve.points.filter((pt) => targetRefs.has(pt.refId))
        : [];
    const matched =
      targetRefs.size > 0 ? points.filter((pt) => targetRefs.has(pt.refId)) : points.slice(0, 6);
    const selected = matched.length > 0 ? matched : points.slice(0, 6);
    if (selected.length > 0) {
      pacingTarget = formatCompactPromptKv(
        selected.map((pt) => ({
          refId: pt.refId,
          intensity: pt.intensity,
          ...(pt.note ? { note: pt.note } : {}),
        })),
      );
    }
  }

  return {
    atlasContext: atlasBlocks.join('\n\n'),
    pacingTarget,
  };
}

export interface VisualCanonAuditContext {
  evidence: import('@closure/shared-contracts').CanonicalVisualEvidence | null;
  textBlock: string;
  inlineImages: SessionInlineImage[];
}

/** Wave 9B: bounded visual-canon audit context (<=3 images, <=7500 tokens, text fallback). */
export function buildVisualCanonAuditContext(
  artifacts: Record<string, unknown>,
  options?: { modelSupportsVision?: boolean },
): VisualCanonAuditContext {
  const raw = artifacts['canonical_visual_evidence'];
  if (raw === undefined) return { evidence: null, textBlock: '', inlineImages: [] };
  const readContext = readReviewReadContext(artifacts);
  const viewpointCharacterId =
    readContext?.pov.kind === 'character' ? readContext.pov.subjectId : null;
  const assetCards = readAssetCardsForReview(artifacts);
  const activeMasqueradeCharacterIds = new Set<string>();
  for (const card of assetCards) {
    if (card.type !== 'character' || !Array.isArray(card.masqueradeIdentities)) continue;
    const hasHiddenMask = card.masqueradeIdentities.some((m) => {
      if (m.status !== 'tightly_hidden' && m.status !== 'suspected_tension') return false;
      return !(
        viewpointCharacterId &&
        (viewpointCharacterId === card.id || m.knownByCharacterIds?.includes(viewpointCharacterId))
      );
    });
    if (hasHiddenMask) activeMasqueradeCharacterIds.add(card.id);
  }
  const expectedAsOfStoryTime =
    readContext?.t.kind === 'ordinal-bound' ? String(readContext.t.ceiling) : null;
  const effectiveVision = resolveModelSupportsVision(artifacts, options?.modelSupportsVision);
  const evidence = normalizeCanonicalVisualEvidence(raw, {
    modelSupportsVision: effectiveVision,
    expectedAsOfStoryTime,
    expectedViewpointCharacterId: viewpointCharacterId,
    activeMasqueradeCharacterIds:
      activeMasqueradeCharacterIds.size > 0 ? activeMasqueradeCharacterIds : undefined,
  });
  if (!evidence || evidence.mode === 'disabled')
    return { evidence, textBlock: '', inlineImages: [] };
  return {
    evidence,
    textBlock: formatCanonicalVisualEvidenceTextBlock(evidence, 'review'),
    inlineImages: buildVisualEvidenceInlineImages(evidence, {
      modelSupportsVision: effectiveVision,
    }),
  };
}

function normCompact(s: string): string {
  return s.replace(/\s+/g, '');
}

function findBestReviewAnchor(
  anchors: readonly QualityReviewAnchor[],
  explicitId: string,
  quote: string,
  detail: string,
): QualityReviewAnchor | null {
  const idCand = (explicitId || detail.match(/\[?(p\d+(?:-\d+)?)\]?/i)?.[1] || '').toLowerCase();
  if (idCand) {
    const exact = anchors.find(
      (a) =>
        a.anchorId.toLowerCase() === idCand || a.anchorId.toLowerCase().startsWith(`${idCand}-`),
    );
    if (exact) return exact;
  }
  const needles = [
    quote,
    ...Array.from(detail.matchAll(/[「“"『]([^」”"』]{2,120})[」”"』]/g), (m) => m[1] ?? ''),
  ]
    .map(normCompact)
    .filter((n) => n.length >= 2);
  for (const needle of needles) {
    const hit = anchors.find((a) => {
      const aq = normCompact(a.quote);
      return aq.includes(needle) || (aq.length >= 4 && needle.includes(aq));
    });
    if (hit) return hit;
  }
  const query = normCompact(quote || detail);
  if (query.length < 2) return null;
  const qGrams = new Set<string>();
  for (let i = 0; i <= query.length - 2; i++) qGrams.add(query.slice(i, i + 2));
  let best: QualityReviewAnchor | null = null;
  let bestScore = 0;
  for (const a of anchors) {
    const aq = normCompact(a.quote);
    let hits = 0;
    for (let i = 0; i <= aq.length - 2; i++) if (qGrams.has(aq.slice(i, i + 2))) hits += 1;
    if (hits > bestScore) {
      bestScore = hits;
      best = a;
    }
  }
  return bestScore > 0 ? best : null;
}

function buildAnchorQualityReviewArtifact(
  chapterText: string,
  reviewRec: Record<string, unknown> | undefined,
  modelId: string,
): QualityReviewArtifact {
  const anchors = qualityReviewAnchors(chapterText);
  const items: Array<{
    anchorId: string;
    quote: string;
    reason: string;
    suggestion: string;
    dimension: QualityReviewDimension;
  }> = [];
  if (Array.isArray(reviewRec?.dimensions)) {
    for (const dim of reviewRec.dimensions) {
      const findings = asRecord(dim)?.findings;
      if (!Array.isArray(findings)) continue;
      for (const f of findings) {
        const rec = asRecord(f);
        const reason = strOf(rec?.explanation) ?? strOf(rec?.detail) ?? '';
        if (!reason) continue;
        items.push({
          anchorId: strOf(rec?.anchorId) ?? '',
          quote: strOf(rec?.quote) ?? '',
          reason,
          suggestion: strOf(rec?.suggestion) || reason,
          dimension: 'continuity',
        });
      }
    }
  }
  if (items.length === 0 && Array.isArray(reviewRec?.reasons)) {
    for (const r of reviewRec.reasons) {
      const rec = asRecord(r);
      const reason =
        typeof r === 'string' ? r : (strOf(rec?.detail) ?? strOf(rec?.explanation) ?? '');
      if (!reason) continue;
      items.push({
        anchorId: strOf(rec?.anchorId) ?? '',
        quote: strOf(rec?.quote) ?? '',
        reason,
        suggestion: strOf(rec?.suggestion) || reason,
        dimension: 'voice',
      });
    }
  }
  const issues: QualityReviewIssue[] = [];
  let filteredUnsupportedCount = 0;
  for (let idx = 0; idx < items.length; idx++) {
    const it = items[idx]!;
    const matched = findBestReviewAnchor(anchors, it.anchorId, it.quote, it.reason);
    const verify = matched
      ? verifySixGramEvidenceSupport(
          matched.quote,
          it.quote ? `${it.reason}「${it.quote}」` : it.reason,
          chapterText,
        )
      : undefined;
    if (!matched || !verify?.evidenceSupported) {
      filteredUnsupportedCount += 1;
      continue;
    }
    issues.push({
      id: `mr_${idx + 1}`,
      anchorId: matched.anchorId,
      dimension: it.dimension,
      confidence: 'suggestion',
      quote: matched.quote,
      start: matched.start,
      end: matched.end,
      paragraph: matched.paragraph,
      reason: it.reason,
      suggestion: it.suggestion,
      evidenceSupported: true,
      evidenceSupportRatio: verify.supportRatio,
      evidenceClaims: verify.checkedClaims,
    });
  }
  const body: Omit<QualityReviewArtifact, 'artifactHash'> = {
    version: 1,
    type: 'whole-chapter-quality-review',
    mode: 'quality',
    targetTextHash: sha256Canonical(chapterText),
    coverage: {
      kind: 'whole-input',
      start: 0,
      end: chapterText.length,
      utf16Length: chapterText.length,
      paragraphs: chapterText.split(/\n+/).filter((l) => l.trim()).length,
      requestHash: sha256Canonical({ chapterText, summary: reviewRec?.summary ?? '' }),
    },
    reviewer: {
      provider: 'closure',
      model: modelId,
      promptVersion: QUALITY_REVIEW_PROMPT_VERSION,
      correlatedJudge: true,
      generatorIdentity: null,
    },
    issues,
    filteredUnsupportedCount,
    summary: strOf(reviewRec?.summary) || 'Reader-Audit anchored review',
    strengths: [],
    createdAt: Date.now(),
  };
  return { ...body, artifactHash: sha256Canonical(body) };
}

function collectAuthorLockedSceneIds(sceneGraph: SceneGraph | undefined): Set<string> {
  const locked = new Set<string>();
  for (const node of sceneGraph?.nodes ?? []) {
    const bp = node.craftBlueprint;
    if (!bp) continue;
    if (bp.authoredBy === 'author_discussion' || bp.authoredBy === 'manual_ui') {
      locked.add(node.id);
    } else if (
      bp.authoredBy !== 'director_auto' &&
      Boolean(
        bp.goal ||
          bp.obstacle ||
          bp.tacticShift ||
          bp.polarity ||
          bp.staging ||
          bp.weight ||
          bp.relationAdvanceCap,
      )
    ) {
      locked.add(node.id);
    }
  }
  return locked;
}

export function createMultiReviewNode(
  deps: ChapterLlmNodeDeps & { disableTools?: boolean },
): AgentNode {
  let activeRun: RunSnapshot | undefined;
  const wrappedGenerate: GenerateFn = async (messages, system, _tools, abortSignal, opts) => {
    const out = await runBoundedInChainReadonlyToolLoop({
      nodeId: 'multi-review-agent',
      childRole: 'multi-review',
      projectPath: activeRun?.projectPath ?? '',
      artifacts: activeRun?.artifacts ?? {},
      allowedToolIds: MULTI_REVIEW_ALLOWED_TOOLS,
      messages: [...messages],
      system,
      generate: deps.generate,
      abortSignal,
      genOpts: opts,
    });
    return { content: out.content, finishReason: 'stop' };
  };
  const baseNode = createBaseReaderAuditNode(
    deps.disableTools ? deps : { ...deps, generate: wrappedGenerate },
  );
  return {
    contract: baseNode.contract,
    async run(input: NodeRunInput): Promise<NodeResult> {
      activeRun = input.run;
      const draftBefore = (input.run.artifacts['draft.initial'] ??
        input.run.artifacts['draft.final'] ??
        input.run.artifacts['draft.revised']) as { text?: unknown } | undefined;
      const chapterTextBefore = typeof draftBefore?.text === 'string' ? draftBefore.text : '';
      const prevRound =
        typeof input.run.artifacts['dual_review_round'] === 'number'
          ? input.run.artifacts['dual_review_round']
          : 0;
      const currentRound = prevRound + 1;
      const previousDraftText =
        typeof input.run.artifacts['dual_review_previous_draft'] === 'string'
          ? input.run.artifacts['dual_review_previous_draft']
          : undefined;

      const relaxedAuditDimensions = resolveRelaxedAuditDimensionsFromArtifacts(
        input.run.artifacts,
      );
      const primaryPromise = baseNode.run(input);
      const auditorPromise: Promise<ScreenwritingProseAuditResult | null> =
        chapterTextBefore.trim().length > 0
          ? runScreenwritingProseAuditor({
              run: input.run,
              draftText: chapterTextBefore,
              generate: deps.generate,
              signal: deps.signal,
              defaultModelRef: deps.modelRef,
              ...(deps.thinking ? { thinking: deps.thinking } : {}),
              previousDraftText,
              revisionRound: currentRound,
              ...(relaxedAuditDimensions.length > 0 ? { relaxedAuditDimensions } : {}),
            })
          : Promise.resolve(null);

      const [primarySettled, auditorSettled] = await Promise.allSettled([
        primaryPromise,
        auditorPromise,
      ]);
      if (primarySettled.status === 'rejected') {
        throw primarySettled.reason;
      }

      let finalResult: NodeResult = primarySettled.value;
      const auditorResult: ScreenwritingProseAuditResult | null =
        auditorSettled.status === 'fulfilled' ? auditorSettled.value : null;
      if (auditorSettled.status === 'rejected') {
        logger.warn(
          {
            err:
              auditorSettled.reason instanceof Error
                ? auditorSettled.reason.message
                : String(auditorSettled.reason),
          },
          'createMultiReviewNode: parallel screenwritingProseAuditor rejected → degrading gracefully to primary review',
        );
      }

      if (auditorResult) {
        input.run.artifacts[SCREENWRITING_PROSE_AUDITOR_ARTIFACT_KEY] = auditorResult;
        if (auditorResult.lessonCandidates.length > 0) {
          const existingLessons = Array.isArray(
            input.run.artifacts[SELF_REVISION_LESSONS_ARTIFACT_KEY],
          )
            ? (input.run.artifacts[SELF_REVISION_LESSONS_ARTIFACT_KEY] as unknown[])
            : [];
          input.run.artifacts[SELF_REVISION_LESSONS_ARTIFACT_KEY] = [
            ...existingLessons,
            ...auditorResult.lessonCandidates,
          ];
        }
        const primaryRec = asRecord(finalResult.artifact);
        if (primaryRec && primaryRec.error !== true && typeof primaryRec.verdict === 'string') {
          const authorLockedSceneIds = collectAuthorLockedSceneIds(
            input.run.artifacts['scene_graph'] as SceneGraph | undefined,
          );
          const mergedReview = mergeDualReviewResults(
            primaryRec as unknown as ReviewArtifact,
            auditorResult,
            {
              authorLockedSceneIds,
              ...(relaxedAuditDimensions.length > 0 ? { relaxedAuditDimensions } : {}),
            },
          );
          finalResult = { ...finalResult, artifact: mergedReview };
        }
      }

      if (chapterTextBefore.trim().length > 0) {
        input.run.artifacts['dual_review_round'] = currentRound;
        input.run.artifacts['dual_review_previous_draft'] = chapterTextBefore;
        input.run.artifacts['anchor_quality_review_artifact'] = buildAnchorQualityReviewArtifact(
          chapterTextBefore,
          asRecord(finalResult.artifact),
          deps.modelRef?.modelId ?? 'multi-review',
        );
      }
      return finalResult;
    },
  };
}
export async function runStandaloneChapterReview(
  input: standaloneRev.StandaloneChapterReviewInput,
): Promise<standaloneRev.StandaloneChapterReviewResult> {
  const ctx = standaloneRev.buildStandaloneReviewContext(input);
  const mode: standaloneRev.StandaloneChapterReviewMode = input.mode ?? 'full_dual_review';
  const pds = ctx.proseDiagnosticsSummary;
  const make = (patch: Partial<standaloneRev.StandaloneChapterReviewResult>) => ({
    ok: true,
    degraded: false,
    modeUsed: mode,
    revisionScope: ctx.scope,
    ...(pds ? { proseDiagnosticsSummary: pds } : {}),
    hasApplicableEphemeralNote: ctx.hasEphemeral,
    hindsightApplied: ctx.hasOpinions,
    ...patch,
  });
  const runExplicit = async (errMsg?: string) => {
    if (!input.runExplicitAgent)
      return make({ degraded: true, error: errMsg ?? 'review-runner-unavailable' });
    const res = await input.runExplicitAgent(ctx.explicitVars, {
      allowedTools: [],
      ...(input.signal ? { abort: input.signal } : {}),
    });
    const text = typeof res?.content === 'string' ? res.content.trim() : '';
    return text
      ? make({ modeUsed: 'fast_zero_tool', readerAuditText: text })
      : make({ degraded: true, modeUsed: 'fast_zero_tool', error: 'empty-reader-audit-response' });
  };
  if (mode === 'fast_zero_tool') return runExplicit();
  const activeGenerate: GenerateFn = input.generate ?? defaultGenerate;
  const slot = input.modelRef ? undefined : taskRouting.resolveTaskModel('multi-review');
  let providerUninit: string | undefined;
  const guardedGenerate: GenerateFn = async (msgs, sys, _tools, sig, opts) => {
    const effOpts =
      input.sessionId && !opts?.sessionId ? { ...opts, sessionId: input.sessionId } : opts;
    try {
      return await activeGenerate(msgs, sys, [], sig, effOpts);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (
        !input.generate &&
        /generateText not initialized|session-project-unassociated/.test(msg)
      ) {
        providerUninit = msg;
        throw Object.assign(new Error(msg), { name: 'AbortError' });
      }
      throw err;
    }
  };
  try {
    const node = createMultiReviewNode({
      generate: guardedGenerate,
      disableTools: true,
      modelRef: input.modelRef ?? taskRouting.assignmentModelRef(slot),
      thinking: input.thinking ?? taskRouting.assignmentThinkingControl(slot),
      fallbacks: input.fallbacks ?? taskRouting.assignmentFallbackChain(slot),
      signal: input.signal,
      taskType: 'multi-review',
    });
    const res = await node.run({
      run: ctx.run,
      requirement: input.episodeSummary || `审校章节 ${input.chapterId}`,
    });
    const review = res.artifact as ReviewArtifact | undefined;
    const auditor =
      (ctx.run.artifacts[
        SCREENWRITING_PROSE_AUDITOR_ARTIFACT_KEY
      ] as ScreenwritingProseAuditResult) ?? null;
    const anchors = ctx.run.artifacts['anchor_quality_review_artifact'] as
      | QualityReviewArtifact
      | undefined;
    const extra = { dualAuditResult: auditor, anchorQualityReview: anchors };
    if ((!review || review.reasons?.includes('reader-audit-parse-failure')) && !auditor?.ok) {
      return input.runExplicitAgent
        ? runExplicit('dual-review-parse-failed')
        : make({
            degraded: true,
            error: review?.summary || 'dual-review-parse-failed',
            reviewArtifact: review,
            ...extra,
          });
    }
    const eff: ReviewArtifact = review ?? {
      verdict: auditor?.verdict?.recommendedAction === 'revise_draft' ? 'revise' : 'pass',
      summary: auditor?.verdict?.rationale ?? '双目审稿完成',
      dimensions: [],
      reasons: [],
    };
    const md = standaloneRev.formatDualReviewMarkdown(eff, auditor, anchors, ctx.scope, pds);
    return make({ readerAuditText: md, reviewArtifact: eff, ...extra });
  } catch (err) {
    if (providerUninit) return runExplicit(providerUninit);
    const msg = err instanceof Error ? err.message : String(err);
    logger.warn({ err: msg, chapterId: input.chapterId }, 'runStandaloneChapterReview failed');
    return make({ degraded: true, error: msg });
  }
}
export { createMultiReviewNode as createReaderAuditNode, type ReviewArtifact };
export type * from './standaloneChapterReview';
