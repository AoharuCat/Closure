/**
 * Deterministic Smart Visual Director Engine (`VisualDirectorEngine`).
 *
 * ADR-3 Invariant:
 * - 100% pure TypeScript deterministic scoring, triage, cadence cooldown, and DAG topological planning.
 * - Strictly `llmTokensConsumed: 0` and ZERO silent paid image generation.
 *
 * Implements:
 * - 6 Asset Class `0–100` scorers:
 *   1. `character_sheet_multi_view` (Tier S 4-full + 3-closeup master CRef anchor, 1216x832 Opus 0-Anlas)
 *   2. `character_portrait` (Tier S/A portrait 832x1216, Tier B threshold-gated batch avatar 1024x1024, Tier C skip 0 waste,
 *      plus anti-spoiler `masqueradeIdentities` split & `evolutionStages` future guard)
 *   3. `master_background` (Hub locations >= 3 scenes / core stage / new map -> 1216x832 Opus 0-Anlas; one-off < 2 -> skip)
 *   4. `lighting_variant` (Reuses existing `master_background` via `img2img strength 0.35–0.48` instead of redrawing)
 *   5. `event_cg` (8-signal deterministic narrative scorer + chapter cooldown window + 4 `VisualCadencePreset` quotas +
 *      `color_cg` vs `mono_sketch_plate` routing)
 *   6. `book_cover` / `volume_cover` (Milestone A/B + Volume relay, 3 composition schemes, 832x1216 Opus 0-Anlas default,
 *      3-platform `100px` thumbnail safe-area metadata)
 * - Acyclic Dependency DAG Topological Sort (character sheets & master backgrounds before covers & multi-char event CGs)
 * - 3 `VisualDirectorPolicy` modes (`auto_propose` / `milestone_only` / `manual_only`)
 */

import {
  BUILTIN_COVER_PLATFORM_SAFE_AREAS,
  COVER_ASPECT_RATIO_DIMENSIONS,
  COVER_OPUS_FREE_SPEC,
  VISUAL_CADENCE_QUOTA_DEFAULTS,
  validateVisualProductionDag,
  visualOpportunityCandidateSchema,
  visualProductionPlanSchema,
  type CoverAspectRatio,
  type CoverCompositionScheme,
  type CoverLayoutSpec,
  type CoverPlatformPreset,
  type CoverTitlePosition,
  type EventCgVariant,
  type VisualAssetClass,
  type VisualCadencePreset,
  type VisualDirectorPolicy,
  type VisualOpportunityCandidate,
  type VisualOpportunityEvidence,
  type VisualProductionPlan,
  type VisualStylePack,
} from '@closure/shared-contracts';
import { applyLockedStylePackToRawPrompt } from './lockedStylePackHelper';

// ── Input Snapshot Types ──

export type CharacterTier = 'S' | 'A' | 'B' | 'C';

export interface DirectorBookMetaInput {
  readonly title?: string;
  readonly genre?: string;
  readonly coreSellingPoint?: string;
  readonly readerHook?: string;
  readonly era?: string;
  readonly tone?: string;
  readonly hasFormalCover?: boolean;
  readonly hasConceptCover?: boolean;
  readonly completedOpeningChaptersCount?: number;
  readonly preferredCoverPlatform?: CoverPlatformPreset;
  readonly preferredTitleRenderMode?: CoverLayoutSpec['titleRenderMode'];
  readonly preferredTitlePosition?: CoverTitlePosition;
  readonly preferredCoverAspectRatio?: CoverAspectRatio;
}

export interface DirectorVolumeInput {
  readonly volumeId: string;
  readonly index: number;
  readonly title: string;
  readonly hasVolumeCover?: boolean;
  readonly isNewMapArc?: boolean;
  readonly protagonistTierIdentity?: string;
  readonly featuredCharacterIds?: readonly string[];
  readonly mapLocationRefs?: readonly string[];
}

export interface DirectorCharacterEvolutionStageInput {
  readonly stageId: string;
  readonly label: string;
  readonly activeAtCurrentOrdinal?: boolean;
  /** Anti-spoiler flag: future stages are strictly excluded from visual proposals. */
  readonly isFutureSpoiler?: boolean;
  readonly hasVisualVariant?: boolean;
}

export interface DirectorMasqueradeIdentityInput {
  readonly personaId: string;
  readonly publicLabel: string;
  readonly revealedAtOrdinal?: number;
  readonly currentOrdinal?: number;
  readonly hasPublicMaskPortrait?: boolean;
  readonly hasTrueFormPortrait?: boolean;
}

export interface DirectorCharacterInput {
  readonly cardId: string;
  readonly name: string;
  readonly tier?: CharacterTier;
  readonly appearanceChapterCount?: number;
  readonly graphDegree?: number;
  readonly hasCharacterSheet?: boolean;
  readonly hasPortrait?: boolean;
  readonly hasAvatar?: boolean;
  readonly hasAppearanceDrift?: boolean;
  readonly evolutionStages?: readonly DirectorCharacterEvolutionStageInput[];
  readonly masqueradeIdentities?: readonly DirectorMasqueradeIdentityInput[];
  readonly asOfStoryTime?: string | null;
}

export interface DirectorLightingConditionInput {
  readonly conditionId: string;
  readonly labelZh: string;
  readonly weatherOrTime: string;
  readonly alreadyGenerated?: boolean;
}

export interface DirectorLocationInput {
  readonly cardId: string;
  readonly name: string;
  readonly sceneCount: number;
  readonly isCoreStoryUnitStage?: boolean;
  readonly isNewVolumeMap?: boolean;
  readonly hasMasterBackground?: boolean;
  readonly masterBackgroundAssetId?: string;
  readonly parentRegionMasterBackgroundAssetId?: string;
  readonly requestedLightingConditions?: readonly DirectorLightingConditionInput[];
  readonly asOfStoryTime?: string | null;
}

export interface DirectorChapterInput {
  readonly chapterId: string;
  readonly volumeId?: string;
  readonly ordinal: number;
  readonly title: string;
  readonly isOpeningHookChapter?: boolean;
  readonly emotionalReservoirBand?: {
    readonly payoffValenceDom?: number;
    readonly valleyValence?: number;
    readonly squeezeDepth?: number;
  };
  readonly isStoryUnitClimax?: boolean;
  readonly isVolumeClimax?: boolean;
  readonly isMapTransitionBattle?: boolean;
  readonly hasMajorTwist?: boolean;
  readonly twistType?: string;
  readonly unmaskEvent?: {
    readonly characterId: string;
    readonly personaId: string;
    readonly unmaskOrdinal: number;
  };
  readonly relationshipShift?:
    | 'first_confrontation'
    | 'confession'
    | 'alliance'
    | 'betrayal_or_flip';
  readonly summaryText?: string;
  readonly excerptText?: string;
  readonly presentCharacterIds?: readonly string[];
  readonly presentCharacterTiers?: readonly CharacterTier[];
  readonly primaryLocationId?: string;
  readonly existingEventCgAssetId?: string;
  readonly asOfStoryTime?: string | null;
}

export interface VisualDirectorAssessmentInput {
  readonly projectId: string;
  readonly policy?: VisualDirectorPolicy;
  readonly cadencePreset?: VisualCadencePreset;
  readonly bookStyleKitLocked: boolean;
  readonly bookMeta?: DirectorBookMetaInput;
  readonly volumes?: readonly DirectorVolumeInput[];
  readonly characters?: readonly DirectorCharacterInput[];
  readonly locations?: readonly DirectorLocationInput[];
  readonly chapters?: readonly DirectorChapterInput[];
  /** Chapter ordinals that already have an accepted event_cg (for cooldown window enforcement). */
  readonly existingEventCgOrdinals?: readonly number[];
  /** Candidate IDs explicitly dismissed by the author. */
  readonly dismissedCandidateIds?: readonly string[];
  /** Optional deterministic timestamp override. */
  readonly nowIso?: string;
  /** Optional book-locked style pack for full style injection into candidate prompt drafts. */
  readonly lockedStylePack?: VisualStylePack | null;
}

export interface CoverCompositionProposal {
  readonly scheme: CoverCompositionScheme;
  readonly titleZh: string;
  readonly rationaleZh: string;
  readonly promptCompositionTags: readonly string[];
  readonly coverSpec: CoverLayoutSpec;
  readonly compiledPrompt?: string;
  readonly negativePrompt?: string;
  readonly stylePackId?: string;
}

export type VisualOpportunityCandidateWithPrompt = VisualOpportunityCandidate & {
  readonly compiledPrompt?: string;
  readonly negativePrompt?: string;
  readonly stylePackId?: string;
};

export type VisualProductionPlanWithPrompts = Omit<VisualProductionPlan, 'candidates'> & {
  readonly candidates: VisualOpportunityCandidateWithPrompt[];
  readonly lockedStylePackId?: string;
};

// ── Pure Deterministic Lexical Scanners (Event CG Visual Imagery vs Talking-Head Filter) ──

const VISUAL_ACTION_SPECTACLE_RE =
  /(剑|刀|拔剑|斩|血|雷|火|冰|雨|雪|暴雨|月光|残阳|晚霞|星河|云海|悬崖|废墟|燃烧|炸裂|坍塌|对峙|凌空|御剑|法阵|霓虹|霓虹灯|霓虹雨|灯笼|油纸伞|走廊|竹林|巨塔|飞舟|裂空|光芒|阴影|面具|落地窗|刀光|剑气|断桥|长街|古殿|飞雪|暴雨夜|sword|blade|lightning|fire|rain|snow|moonlight|sunset|cliff|ruins|explosion|duel|neon|lantern|umbrella|bamboo|cathedral|storm|shatter|leap|slash|wings)/gi;

const TALKING_HEAD_MEETING_RE =
  /(开会|议事|商议|汇报|讨论|心理活动|内心独白|回忆起|盘算|复盘|闲聊|寒暄|会议室|茶室清谈|传音交代|说明规则|解释设定|meeting|briefing|discussion|monologue|exposition)/gi;

const ASSET_STAGE_PRIORITY: Readonly<Record<VisualAssetClass, number>> = {
  character_sheet_multi_view: 0,
  master_background: 1,
  character_portrait: 2,
  book_cover: 3,
  volume_cover: 3,
  lighting_variant: 4,
  event_cg: 5,
};

function clampScore(v: number): number {
  return Math.max(0, Math.min(100, Math.round(v)));
}

// ── 1. Tier S/A/B/C Effective Tier Resolver ──

/**
 * Resolves effective character tier deterministically from explicit tier or
 * appearance chapters + character graph edge degree.
 */
export function resolveEffectiveCharacterTier(character: DirectorCharacterInput): CharacterTier {
  if (character.tier) return character.tier;
  const chapters = character.appearanceChapterCount ?? 0;
  const degree = character.graphDegree ?? 0;
  if (chapters >= 10 || degree >= 6) return 'S';
  if (chapters >= 5 || degree >= 3) return 'A';
  if (chapters >= 3 || degree >= 2) return 'B';
  return 'C';
}

// ── 2. Cover 3-Scheme Proposal Generator (832x1216 Opus 0-Anlas + 3 Platforms 100px Safe Area) ──

function orderCoverPlatforms(preferred?: CoverPlatformPreset): CoverLayoutSpec['platforms'] {
  const list = preferred
    ? [...BUILTIN_COVER_PLATFORM_SAFE_AREAS].sort((a, b) =>
        a.platform === preferred ? -1 : b.platform === preferred ? 1 : 0,
      )
    : BUILTIN_COVER_PLATFORM_SAFE_AREAS;
  return list.map((p) => ({ ...p, titleSafeZone: { ...p.titleSafeZone } }));
}

const DEFAULT_DIRECTOR_NEGATIVE_UC =
  'lowres, artistic error, worst quality, bad quality, jpeg artifacts, bad anatomy, bad hands, watermark, logo, text';

export function proposeCoverCompositionSchemes(options: {
  milestone: CoverLayoutSpec['milestone'];
  preferredPlatform?: CoverPlatformPreset;
  titleRenderMode?: CoverLayoutSpec['titleRenderMode'];
  titlePosition?: CoverTitlePosition;
  aspectRatio?: CoverAspectRatio;
  width?: number;
  height?: number;
  bookTitle?: string;
  genre?: string;
  tone?: string;
  engine?: string;
  lockedStylePack?: VisualStylePack | null;
}): CoverCompositionProposal[] {
  const preferredPlatform =
    options.preferredPlatform ??
    (options.aspectRatio === '9:16' ? 'vertical_webnovel_9_16' : undefined);
  const platforms = orderCoverPlatforms(preferredPlatform);
  const titleRenderMode = options.titleRenderMode ?? 'konva_vector_overlay_no_text';
  const titlePosition: CoverTitlePosition = options.titlePosition === 'bottom' ? 'bottom' : 'top';
  const effectiveAspect: CoverAspectRatio | undefined =
    options.aspectRatio ?? (preferredPlatform === 'vertical_webnovel_9_16' ? '9:16' : undefined);
  const presetDim = effectiveAspect ? COVER_ASPECT_RATIO_DIMENSIONS[effectiveAspect] : undefined;
  const width = options.width ?? presetDim?.width ?? COVER_OPUS_FREE_SPEC.width;
  const height = options.height ?? presetDim?.height ?? COVER_OPUS_FREE_SPEC.height;
  const opusZeroAnlas = width * height <= COVER_OPUS_FREE_SPEC.maxOpusFreePixels;
  const spaceTag = titlePosition === 'bottom' ? 'empty lower space' : 'empty upper space';
  const makeSpec = (compositionScheme: CoverCompositionScheme): CoverLayoutSpec => ({
    width,
    height,
    ...(effectiveAspect ? { aspectRatio: effectiveAspect } : {}),
    opusZeroAnlas,
    compositionScheme,
    titleRenderMode,
    titlePosition,
    platforms,
    milestone: options.milestone,
  });

  const buildCoverPrompts = (tags: readonly string[]) => {
    const contextTags = [
      ...tags,
      ...(options.genre?.trim() ? [options.genre.trim()] : []),
      ...(options.tone?.trim() ? [options.tone.trim()] : []),
      ...(titleRenderMode === 'konva_vector_overlay_no_text' ? ['no text'] : []),
      'very aesthetic, masterpiece',
    ];
    const rawPrompt = contextTags.join(', ');
    if (options.lockedStylePack) {
      const styled = applyLockedStylePackToRawPrompt({
        prompt: rawPrompt,
        negativePrompt: DEFAULT_DIRECTOR_NEGATIVE_UC,
        engine: options.engine,
        stylePack: options.lockedStylePack,
      });
      return {
        compiledPrompt: styled.prompt,
        negativePrompt: styled.negativePrompt,
        stylePackId: styled.stylePackId,
      };
    }
    return {
      compiledPrompt: rawPrompt,
      negativePrompt: DEFAULT_DIRECTOR_NEGATIVE_UC,
    };
  };

  const schemeATags = [
    'upper body',
    'book cover',
    spaceTag,
    'negative space',
    'off-center composition',
    'rule of thirds',
    'clean focus',
    'rim lighting',
    'looking at viewer',
  ];
  const schemeBTags = [
    'wide shot',
    'book cover',
    spaceTag,
    'negative space',
    'scenery',
    'silhouette',
    'atmospheric perspective',
    'epic scale',
  ];
  const schemeCTags = [
    '2people',
    'book cover',
    spaceTag,
    'negative space',
    'back-to-back',
    'diagonal composition',
    'dramatic lighting',
    'chiaroscuro',
  ];

  return [
    {
      scheme: 'single_focal_thumbnail_punch',
      titleZh:
        titlePosition === 'bottom'
          ? '方案 A · 单焦点击穿缩略图（强轮廓光 + 底部书名留白）'
          : '方案 A · 单焦点击穿缩略图（强轮廓光 + 顶部书名留白）',
      rationaleZh:
        '主角上半身眼神直视 + 高反差轮廓光（rim lighting），100px 手机端列表缩略图一眼识别主体，按标题方位预留安全区与书名留白。',
      promptCompositionTags: schemeATags,
      coverSpec: makeSpec('single_focal_thumbnail_punch'),
      ...buildCoverPrompts(schemeATags),
    },
    {
      scheme: 'world_mood_silhouette',
      titleZh: '方案 B · 世界观大意境剪影（奇观地标纵深留白）',
      rationaleZh:
        '远景主角/双影融入核心奇观地标，靠大留白与氛围纵深出圈，契合仙侠、诡异悬疑与群像史诗题材。',
      promptCompositionTags: schemeBTags,
      coverSpec: makeSpec('world_mood_silhouette'),
      ...buildCoverPrompts(schemeBTags),
    },
    {
      scheme: 'dual_fate_tension',
      titleZh: '方案 C · 双人宿命冲突张力（对角线冷暖对立光影）',
      rationaleZh:
        '双 S/A 核心角色对角线或背靠背构图，强化阵营/情感张力与冷暖色调对冲，适合双主角或强宿敌主线。',
      promptCompositionTags: schemeCTags,
      coverSpec: makeSpec('dual_fate_tension'),
      ...buildCoverPrompts(schemeCTags),
    },
  ];
}

// ── 3. Event CG 8-Signal Deterministic Scorer ──

export interface EventCgScoreBreakdown {
  readonly rawScore: number;
  readonly finalScore: number;
  readonly cooldownBlocked: boolean;
  readonly volumeCapExhausted: boolean;
  readonly evidence: VisualOpportunityEvidence[];
}

/**
 * Pure deterministic 8-signal weighted scorer for a single chapter's `event_cg` potential.
 */
export function scoreEventCgChapter(
  chapter: DirectorChapterInput,
  context: {
    cadencePreset: VisualCadencePreset;
    lastEventCgOrdinal: number | null;
    volumeColorCount: number;
    volumeMonoCount: number;
  },
): EventCgScoreBreakdown {
  const quota = VISUAL_CADENCE_QUOTA_DEFAULTS[context.cadencePreset];
  const evidence: VisualOpportunityEvidence[] = [];
  let score = 0;

  // Signal 1: Golden Opening Ch 1–3 Hook (+22)
  if (chapter.ordinal <= 3 && chapter.isOpeningHookChapter) {
    score += 22;
    evidence.push({
      signalKey: 'opening_hook_ch1_3',
      deltaScore: 22,
      summaryZh: `黄金开篇第 ${chapter.ordinal} 章首次兑现全书核心卖点名场面`,
      sourceIds: [chapter.chapterId],
    });
  }

  // Signal 2: Emotional Reservoir Peak / Abyss (+28 / +14)
  const payoff = chapter.emotionalReservoirBand?.payoffValenceDom ?? 0;
  const valley = chapter.emotionalReservoirBand?.valleyValence ?? 0;
  if (payoff >= 0.55 || valley <= -0.65) {
    score += 28;
    evidence.push({
      signalKey: 'emotional_reservoir_extreme',
      deltaScore: 28,
      summaryZh:
        payoff >= 0.55
          ? `情绪蓄水池释放极值（payoff=${payoff.toFixed(2)} >= 0.55）`
          : `情绪蓄水池至暗跌落谷（valley=${valley.toFixed(2)} <= -0.65）`,
      sourceIds: [chapter.chapterId],
    });
  } else if (payoff >= 0.4 || valley <= -0.45) {
    score += 14;
    evidence.push({
      signalKey: 'emotional_reservoir_moderate',
      deltaScore: 14,
      summaryZh: '情绪波动处于中高等级波峰/波谷区间',
      sourceIds: [chapter.chapterId],
    });
  }

  // Signal 3: StoryUnit / Volume Climax / Map Transition Battle (+20)
  if (chapter.isStoryUnitClimax || chapter.isVolumeClimax || chapter.isMapTransitionBattle) {
    score += 20;
    const tags: string[] = [];
    if (chapter.isVolumeClimax) tags.push('卷末决战');
    if (chapter.isStoryUnitClimax) tags.push('单元高潮');
    if (chapter.isMapTransitionBattle) tags.push('换图前哨战');
    evidence.push({
      signalKey: 'story_unit_or_volume_climax',
      deltaScore: 20,
      summaryZh: `命中叙事结构高潮：${tags.join(' / ')}`,
      sourceIds: [chapter.chapterId],
    });
  }

  // Signal 4: Core Twist or Spoiler-Safe Masquerade Unmask (+25)
  const validUnmask =
    chapter.unmaskEvent !== undefined && chapter.ordinal >= chapter.unmaskEvent.unmaskOrdinal;
  if (chapter.hasMajorTwist || validUnmask) {
    score += 25;
    evidence.push({
      signalKey: 'major_twist_or_unmask',
      deltaScore: 25,
      summaryZh: validUnmask
        ? `正式揭晓隐藏马甲（第 ${chapter.ordinal} 章 >= 揭晓章 ${chapter.unmaskEvent!.unmaskOrdinal}，已过防剧透门禁）`
        : `命中核心剧情反转（${chapter.twistType || 'major_twist'}）`,
      sourceIds: [chapter.chapterId],
    });
  }

  // Signal 5: Major Character Relationship Shift (+18)
  if (chapter.relationshipShift) {
    score += 18;
    evidence.push({
      signalKey: 'relationship_shift',
      deltaScore: 18,
      summaryZh: `人物核心关系剧变（${chapter.relationshipShift}）`,
      sourceIds: [chapter.chapterId],
    });
  }

  // Signal 6: Visual Imagery Density (+15) vs Pure Talking-Head Penalty (-15)
  const proseCorpus = `${chapter.title} ${chapter.summaryText ?? ''} ${chapter.excerptText ?? ''}`;
  const visualHits = proseCorpus.match(VISUAL_ACTION_SPECTACLE_RE)?.length ?? 0;
  const talkingHits = proseCorpus.match(TALKING_HEAD_MEETING_RE)?.length ?? 0;
  if (visualHits >= 3) {
    score += 15;
    evidence.push({
      signalKey: 'visual_imagery_density',
      deltaScore: 15,
      summaryZh: `场景具象动作/光影/奇观密度高（命中 ${visualHits} 处强视觉词）`,
      sourceIds: [chapter.chapterId],
    });
  } else if (visualHits >= 1) {
    score += 8;
    evidence.push({
      signalKey: 'visual_imagery_density',
      deltaScore: 8,
      summaryZh: `场景含一定具象画面意象（命中 ${visualHits} 处视觉词）`,
      sourceIds: [chapter.chapterId],
    });
  } else if (talkingHits >= 1) {
    score -= 15;
    evidence.push({
      signalKey: 'talking_head_penalty',
      deltaScore: -15,
      summaryZh: '偏室内议事/纯对话独白章，无强视觉动作奇观，自动降权防口水图',
      sourceIds: [chapter.chapterId],
    });
  }

  // Signal 7: Present Cast Faction Tension (+12)
  const tiers = chapter.presentCharacterTiers ?? [];
  const tierSCount = tiers.filter((t) => t === 'S').length;
  const tierSACount = tiers.filter((t) => t === 'S' || t === 'A').length;
  if (tierSCount >= 1 || tierSACount >= 2) {
    score += 12;
    evidence.push({
      signalKey: 'cast_faction_tension',
      deltaScore: 12,
      summaryZh: `核心阵营同框张力（Tier S=${tierSCount}，S/A 共 ${tierSACount} 名）`,
      sourceIds: [...(chapter.presentCharacterIds ?? [chapter.chapterId])].slice(0, 8),
    });
  }

  const rawScore = clampScore(score);

  // Signal 8: Anti-Flood Cooldown Window & Per-Volume Cap (-35 .. -60)
  let cooldownBlocked = false;
  let volumeCapExhausted = false;
  let penalty = 0;

  const totalVolumeCap = quota.maxColorCgsPerVolume + quota.maxMonoSketchPlatesPerVolume;
  const usedVolumeCount = context.volumeColorCount + context.volumeMonoCount;

  if (!quota.allowEventCgProposals) {
    volumeCapExhausted = true;
    penalty = -60;
    evidence.push({
      signalKey: 'cadence_disabled',
      deltaScore: -60,
      summaryZh: `当前节奏预设 ${context.cadencePreset} 关闭章内事件 CG 提案（仅保留封面与头像）`,
      sourceIds: [chapter.chapterId],
    });
  } else if (usedVolumeCount >= totalVolumeCap) {
    volumeCapExhausted = true;
    penalty = -55;
    evidence.push({
      signalKey: 'volume_cg_cap_reached',
      deltaScore: -55,
      summaryZh: `本卷事件插图配额已满（${usedVolumeCount}/${totalVolumeCap}），自动抑制泛滥`,
      sourceIds: [chapter.chapterId],
    });
  } else if (
    context.lastEventCgOrdinal !== null &&
    chapter.ordinal - context.lastEventCgOrdinal < quota.minChaptersBetweenEventCgs &&
    !chapter.isVolumeClimax
  ) {
    cooldownBlocked = true;
    penalty = -40;
    evidence.push({
      signalKey: 'cadence_cooldown_window',
      deltaScore: -40,
      summaryZh: `距上一张事件 CG 仅隔 ${chapter.ordinal - context.lastEventCgOrdinal} 章（低于 ${context.cadencePreset} 最小冷却 ${quota.minChaptersBetweenEventCgs} 章）`,
      sourceIds: [chapter.chapterId],
    });
  }

  if (evidence.length === 0) {
    evidence.push({
      signalKey: 'baseline_chapter_scan',
      deltaScore: 0,
      summaryZh: '常规推进章节，无显著高潮或强视觉事件信号',
      sourceIds: [chapter.chapterId],
    });
  }

  return {
    rawScore,
    finalScore: clampScore(score + penalty),
    cooldownBlocked,
    volumeCapExhausted,
    evidence,
  };
}

// ── 4. Deterministic Topological DAG Sorter ──

/**
 * Topologically sorts scheduled candidates so every dependency appears strictly before its dependents,
 * tie-breaking deterministically by lifecycle stage rank -> descending score -> candidateId.
 */
export function topologicalSortCandidates(
  candidates: readonly VisualOpportunityCandidate[],
  scheduledIds: ReadonlySet<string>,
): string[] {
  const scheduled = candidates.filter((c) => scheduledIds.has(c.candidateId));
  const byId = new Map(scheduled.map((c) => [c.candidateId, c]));
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();

  for (const c of scheduled) {
    inDegree.set(c.candidateId, 0);
    dependents.set(c.candidateId, []);
  }

  for (const c of scheduled) {
    for (const depId of c.dependsOnCandidateIds) {
      if (!byId.has(depId)) continue;
      inDegree.set(c.candidateId, (inDegree.get(c.candidateId) ?? 0) + 1);
      dependents.get(depId)!.push(c.candidateId);
    }
  }

  const comparePriority = (idA: string, idB: string): number => {
    const a = byId.get(idA)!;
    const b = byId.get(idB)!;
    const rankDiff = ASSET_STAGE_PRIORITY[a.assetClass] - ASSET_STAGE_PRIORITY[b.assetClass];
    if (rankDiff !== 0) return rankDiff;
    if (b.score !== a.score) return b.score - a.score;
    return a.candidateId.localeCompare(b.candidateId);
  };

  const ready: string[] = [];
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) ready.push(id);
  }
  ready.sort(comparePriority);

  const order: string[] = [];
  while (ready.length > 0) {
    const current = ready.shift()!;
    order.push(current);
    for (const nextId of dependents.get(current) ?? []) {
      const nextDeg = (inDegree.get(nextId) ?? 1) - 1;
      inDegree.set(nextId, nextDeg);
      if (nextDeg === 0) {
        ready.push(nextId);
        ready.sort(comparePriority);
      }
    }
  }

  return order;
}

// ── 5. Main VisualDirectorEngine Assessment & Production Plan Builder ──

function isMilestoneCandidate(c: VisualOpportunityCandidate): boolean {
  if (c.assetClass === 'book_cover' || c.assetClass === 'volume_cover') return true;
  if (c.assetClass === 'character_sheet_multi_view' && c.characterTier === 'S') return true;
  if (c.assetClass === 'event_cg' && c.score >= 85) return true;
  return false;
}

function buildDirectorCandidatePromptDraft(
  candidate: VisualOpportunityCandidate,
  input: VisualDirectorAssessmentInput,
): { compiledPrompt: string; negativePrompt: string; stylePackId?: string } {
  const baseTags: string[] = [];
  const extraNeg: string[] = [];

  if (candidate.assetClass === 'character_sheet_multi_view') {
    baseTags.push(
      'character sheet',
      'reference sheet',
      'multiple views',
      'turnaround',
      'full body',
      'simple background',
      'clean lineart',
    );
  } else if (candidate.assetClass === 'character_portrait') {
    baseTags.push(
      '1person',
      'upper body',
      'portrait',
      'detailed eyes',
      'looking at viewer',
      'cinematic lighting',
    );
  } else if (candidate.assetClass === 'master_background') {
    baseTags.push(
      'no humans',
      'scenery',
      'wide shot',
      'detailed background',
      'atmospheric perspective',
    );
    extraNeg.push('1girl', '1boy', 'multiple people', 'crowd');
  } else if (candidate.assetClass === 'lighting_variant') {
    baseTags.push(
      'no humans',
      'scenery',
      'atmospheric lighting',
      'weather lighting shift',
      'detailed background',
    );
  } else if (candidate.assetClass === 'book_cover' || candidate.assetClass === 'volume_cover') {
    const spaceTag =
      candidate.coverSpec?.titlePosition === 'bottom' ? 'empty lower space' : 'empty upper space';
    baseTags.push(
      'book cover',
      spaceTag,
      'negative space',
      'dramatic lighting',
      'clean focus',
      'no text',
    );
  } else if (candidate.assetClass === 'event_cg') {
    if (candidate.eventCgVariant === 'mono_sketch_plate') {
      baseTags.push(
        'light novel illustration',
        'monochrome',
        'greyscale',
        'ink sketch',
        'dramatic angle',
        'dynamic composition',
      );
    } else {
      baseTags.push(
        'visual novel cg',
        'cinematic composition',
        'dramatic lighting',
        'dynamic action',
        'detailed background',
      );
    }
  }

  if (input.bookMeta?.genre?.trim()) baseTags.push(input.bookMeta.genre.trim());
  if (input.bookMeta?.tone?.trim()) baseTags.push(input.bookMeta.tone.trim());
  baseTags.push('very aesthetic', 'masterpiece');

  const rawPrompt = baseTags.join(', ');
  const rawNeg = [DEFAULT_DIRECTOR_NEGATIVE_UC, ...extraNeg].join(', ');
  if (input.lockedStylePack) {
    const styled = applyLockedStylePackToRawPrompt({
      prompt: rawPrompt,
      negativePrompt: rawNeg,
      stylePack: input.lockedStylePack,
    });
    return {
      compiledPrompt: styled.prompt,
      negativePrompt: styled.negativePrompt,
      stylePackId: styled.stylePackId,
    };
  }
  return { compiledPrompt: rawPrompt, negativePrompt: rawNeg };
}

/**
 * Pure deterministic visual director assessment across all 6 asset classes.
 * Always returns a Zod-validated `VisualProductionPlan` with `llmTokensConsumed: 0`
 * and a verified acyclic topological `executionOrder`, enriched with editable
 * `compiledPrompt` / `negativePrompt` / `stylePackId` drafts for Composer tab loading.
 */
export function assessVisualOpportunities(
  input: VisualDirectorAssessmentInput,
): VisualProductionPlanWithPrompts {
  const policy: VisualDirectorPolicy = input.policy ?? 'auto_propose';
  const cadencePreset: VisualCadencePreset = input.cadencePreset ?? 'balanced_webnovel';
  const quota = VISUAL_CADENCE_QUOTA_DEFAULTS[cadencePreset];
  const dismissed = new Set(input.dismissedCandidateIds ?? []);
  const nowIso = input.nowIso ?? new Date().toISOString();

  const rawCandidates: VisualOpportunityCandidate[] = [];
  const primaryCharAnchorByCardId = new Map<string, string>();
  const masterBgCandidateByLocId = new Map<string, string>();
  const tierSCardIds: string[] = [];

  // ── Asset Classes 1 & 2: Characters (Tier S / A / B / C) ──
  for (const ch of input.characters ?? []) {
    const tier = resolveEffectiveCharacterTier(ch);
    if (tier === 'S') tierSCardIds.push(ch.cardId);

    const chaptersCount = ch.appearanceChapterCount ?? 0;
    const degree = ch.graphDegree ?? 0;

    if (tier === 'S') {
      let sheetCandId: string | undefined;
      if (!ch.hasCharacterSheet) {
        sheetCandId = `char-sheet:${ch.cardId}`;
        const score = clampScore(96 + Math.min(4, Math.floor(chaptersCount / 5)));
        rawCandidates.push({
          candidateId: sheetCandId,
          assetClass: 'character_sheet_multi_view',
          subjectKind: 'character',
          subjectId: ch.cardId,
          subjectLabel: `${ch.name}（定妆三视图）`,
          characterTier: 'S',
          score,
          decision: 'propose',
          rationaleZh: `Tier S 核心主角/女主「${ch.name}」优先生成「4 全身 + 3 近景」定妆三视图作为全书 CRef/DNA 总锚点，防止后续插图换章变脸。`,
          evidence: [
            {
              signalKey: 'tier_s_master_anchor',
              deltaScore: score,
              summaryZh: `Tier S 角色（登场 ${chaptersCount} 章 / 关系边 ${degree}），置于人物锚点首位`,
              sourceIds: [ch.cardId],
            },
          ],
          dependsOnCandidateIds: [],
          requiresBookStyleKit: true,
          recommendedWidth: 1216,
          recommendedHeight: 832,
          opusZeroAnlasEligible: true,
          estimatedAnlas: 0,
          asOfStoryTime: ch.asOfStoryTime ?? null,
          spoilerGuardChecked: true,
        });
        primaryCharAnchorByCardId.set(ch.cardId, sheetCandId);
      }

      if (!ch.hasPortrait || ch.hasAppearanceDrift) {
        const portraitCandId = `char-portrait:${ch.cardId}`;
        const score = ch.hasAppearanceDrift ? 92 : 95;
        rawCandidates.push({
          candidateId: portraitCandId,
          assetClass: 'character_portrait',
          subjectKind: 'character',
          subjectId: ch.cardId,
          subjectLabel: `${ch.name}（核心定妆立绘）`,
          characterTier: 'S',
          score,
          decision: 'propose',
          rationaleZh: ch.hasAppearanceDrift
            ? `检测到「${ch.name}」设定外貌变动，建议更新核心半身定妆立绘。`
            : `为 Tier S 核心角色「${ch.name}」补齐竖版定妆立绘，复用三视图人脸锚点。`,
          evidence: [
            {
              signalKey: ch.hasAppearanceDrift ? 'appearance_source_hash_drift' : 'tier_s_portrait',
              deltaScore: score,
              summaryZh: ch.hasAppearanceDrift
                ? '角色外貌字段与旧图存在设定漂移'
                : `Tier S 角色核心展示立绘（832x1216 Opus 0-Anlas）`,
              sourceIds: [ch.cardId],
            },
          ],
          dependsOnCandidateIds: sheetCandId ? [sheetCandId] : [],
          requiresBookStyleKit: true,
          recommendedWidth: 832,
          recommendedHeight: 1216,
          opusZeroAnlasEligible: true,
          estimatedAnlas: 0,
          asOfStoryTime: ch.asOfStoryTime ?? null,
          spoilerGuardChecked: true,
        });
        if (!primaryCharAnchorByCardId.has(ch.cardId)) {
          primaryCharAnchorByCardId.set(ch.cardId, portraitCandId);
        }
      }

      // Active non-spoiler evolution stages only
      for (const stage of ch.evolutionStages ?? []) {
        if (stage.isFutureSpoiler || !stage.activeAtCurrentOrdinal || stage.hasVisualVariant) {
          continue;
        }
        const stageCandId = `char-stage:${ch.cardId}:${stage.stageId}`;
        rawCandidates.push({
          candidateId: stageCandId,
          assetClass: 'character_portrait',
          subjectKind: 'character',
          subjectId: ch.cardId,
          subjectLabel: `${ch.name} · ${stage.label}`,
          characterTier: 'S',
          score: 86,
          decision: 'propose',
          rationaleZh: `角色「${ch.name}」进入已生效演化阶段「${stage.label}」，建议产出阶段形态立绘（已过防剧透过滤）。`,
          evidence: [
            {
              signalKey: 'active_evolution_stage',
              deltaScore: 86,
              summaryZh: `已生效演化阶段 ${stage.stageId}（非未来剧透）`,
              sourceIds: [ch.cardId, stage.stageId],
            },
          ],
          dependsOnCandidateIds: sheetCandId ? [sheetCandId] : [],
          requiresBookStyleKit: true,
          recommendedWidth: 832,
          recommendedHeight: 1216,
          opusZeroAnlasEligible: true,
          estimatedAnlas: 0,
          asOfStoryTime: ch.asOfStoryTime ?? null,
          spoilerGuardChecked: true,
        });
      }
    } else if (tier === 'A') {
      if (!ch.hasPortrait || ch.hasAppearanceDrift) {
        const portraitCandId = `char-portrait:${ch.cardId}`;
        const score = clampScore(82 + Math.min(10, chaptersCount + degree));
        rawCandidates.push({
          candidateId: portraitCandId,
          assetClass: 'character_portrait',
          subjectKind: 'character',
          subjectId: ch.cardId,
          subjectLabel: `${ch.name}（人物定妆）`,
          characterTier: 'A',
          score,
          decision: 'propose',
          rationaleZh: `Tier A 重要同伴/反派「${ch.name}」建议生成独立人物半身定妆图（832x1216 Opus 0-Anlas）。`,
          evidence: [
            {
              signalKey: 'tier_a_portrait',
              deltaScore: score,
              summaryZh: `Tier A 角色（登场 ${chaptersCount} 章 / 关系边 ${degree}）`,
              sourceIds: [ch.cardId],
            },
          ],
          dependsOnCandidateIds: [],
          requiresBookStyleKit: true,
          recommendedWidth: 832,
          recommendedHeight: 1216,
          opusZeroAnlasEligible: true,
          estimatedAnlas: 0,
          asOfStoryTime: ch.asOfStoryTime ?? null,
          spoilerGuardChecked: true,
        });
        primaryCharAnchorByCardId.set(ch.cardId, portraitCandId);
      }
    } else if (tier === 'B') {
      const aboveThreshold = chaptersCount >= 3 || degree >= 2;
      if (!ch.hasAvatar && !ch.hasPortrait) {
        const score = aboveThreshold
          ? clampScore(58 + Math.min(14, chaptersCount * 2 + degree * 2))
          : 45;
        rawCandidates.push({
          candidateId: `char-avatar:${ch.cardId}`,
          assetClass: 'character_portrait',
          subjectKind: 'character',
          subjectId: ch.cardId,
          subjectLabel: `${ch.name}（批量头像）`,
          characterTier: 'B',
          score,
          decision: aboveThreshold ? 'batch_queue' : 'defer',
          rationaleZh: aboveThreshold
            ? `Tier B 常驻角色「${ch.name}」达到推荐阈值（登场 ${chaptersCount} 章 / 关系边 ${degree}），归入批量头像队列（1024x1024 Opus 0-Anlas，不单独占大 CG 预算）。`
            : `Tier B 角色「${ch.name}」当前戏份未达批量补图阈值，延后观察。`,
          evidence: [
            {
              signalKey: aboveThreshold ? 'tier_b_threshold_met' : 'tier_b_below_threshold',
              deltaScore: score,
              summaryZh: `Tier B 角色（登场 ${chaptersCount} 章，关系边 ${degree}）`,
              sourceIds: [ch.cardId],
            },
          ],
          dependsOnCandidateIds: [],
          requiresBookStyleKit: true,
          recommendedWidth: 1024,
          recommendedHeight: 1024,
          opusZeroAnlasEligible: true,
          estimatedAnlas: 0,
          asOfStoryTime: ch.asOfStoryTime ?? null,
          spoilerGuardChecked: true,
        });
      }
    } else {
      // Tier C: strict 0-waste skip
      rawCandidates.push({
        candidateId: `char-skip:${ch.cardId}`,
        assetClass: 'character_portrait',
        subjectKind: 'character',
        subjectId: ch.cardId,
        subjectLabel: `${ch.name}（龙套跳过）`,
        characterTier: 'C',
        score: clampScore(20 + Math.min(15, chaptersCount * 5)),
        decision: 'skip',
        rationaleZh: `Tier C 一次性/低频配角「${ch.name}」跳过独立生图（0 算力浪费），仅在群像场景中以背景众出镜。`,
        evidence: [
          {
            signalKey: 'tier_c_zero_waste_skip',
            deltaScore: 20,
            summaryZh: `Tier C 角色（登场 ${chaptersCount} 章），策略跳过防算力浪费`,
            sourceIds: [ch.cardId],
          },
        ],
        dependsOnCandidateIds: [],
        requiresBookStyleKit: false,
        recommendedWidth: 1024,
        recommendedHeight: 1024,
        opusZeroAnlasEligible: true,
        estimatedAnlas: 0,
        asOfStoryTime: ch.asOfStoryTime ?? null,
        spoilerGuardChecked: true,
      });
    }

    // Masquerade identity split (Tier S/A): public_mask always safe, true_form strictly spoiler-gated!
    if (tier === 'S' || tier === 'A') {
      for (const mask of ch.masqueradeIdentities ?? []) {
        if (!mask.hasPublicMaskPortrait) {
          rawCandidates.push({
            candidateId: `char-mask:${ch.cardId}:${mask.personaId}`,
            assetClass: 'character_portrait',
            subjectKind: 'character',
            subjectId: ch.cardId,
            subjectLabel: `${ch.name} · 公开马甲「${mask.publicLabel}」`,
            characterTier: tier,
            score: 84,
            decision: 'propose',
            rationaleZh: `为伪装人物「${ch.name}」生成公开伪装像「${mask.publicLabel}」，在未揭晓视角下保护真容零剧透。`,
            evidence: [
              {
                signalKey: 'masquerade_public_mask',
                deltaScore: 84,
                summaryZh: `公开马甲身份 ${mask.personaId}（POV 防剧透安全）`,
                sourceIds: [ch.cardId, mask.personaId],
              },
            ],
            dependsOnCandidateIds: [],
            requiresBookStyleKit: true,
            recommendedWidth: 832,
            recommendedHeight: 1216,
            opusZeroAnlasEligible: true,
            estimatedAnlas: 0,
            asOfStoryTime: ch.asOfStoryTime ?? null,
            spoilerGuardChecked: true,
          });
        }
        const canRevealTrueForm =
          mask.revealedAtOrdinal !== undefined &&
          mask.currentOrdinal !== undefined &&
          mask.currentOrdinal >= mask.revealedAtOrdinal;
        if (canRevealTrueForm && !mask.hasTrueFormPortrait) {
          rawCandidates.push({
            candidateId: `char-trueform:${ch.cardId}:${mask.personaId}`,
            assetClass: 'character_portrait',
            subjectKind: 'character',
            subjectId: ch.cardId,
            subjectLabel: `${ch.name} · 揭晓真容（${mask.publicLabel}）`,
            characterTier: tier,
            score: 88,
            decision: 'propose',
            rationaleZh: `当前进度（第 ${mask.currentOrdinal} 章）已过真容揭晓点（第 ${mask.revealedAtOrdinal} 章），可安全生成真容像。`,
            evidence: [
              {
                signalKey: 'masquerade_revealed_true_form',
                deltaScore: 88,
                summaryZh: `已越过揭晓章 ${mask.revealedAtOrdinal}，通过防剧透门禁`,
                sourceIds: [ch.cardId, mask.personaId],
              },
            ],
            dependsOnCandidateIds: [],
            requiresBookStyleKit: true,
            recommendedWidth: 832,
            recommendedHeight: 1216,
            opusZeroAnlasEligible: true,
            estimatedAnlas: 0,
            asOfStoryTime: ch.asOfStoryTime ?? null,
            spoilerGuardChecked: true,
          });
        }
      }
    }
  }

  // ── Asset Classes 3 & 4: Locations (`master_background` & `lighting_variant` img2img reuse) ──
  for (const loc of input.locations ?? []) {
    const isCoreHub =
      loc.sceneCount >= 3 || Boolean(loc.isCoreStoryUnitStage) || Boolean(loc.isNewVolumeMap);
    const existingMasterId = loc.masterBackgroundAssetId ?? loc.parentRegionMasterBackgroundAssetId;
    let proposedMasterCandId: string | undefined;

    if (!loc.hasMasterBackground && !existingMasterId) {
      if (isCoreHub) {
        proposedMasterCandId = `loc-bg:${loc.cardId}`;
        const score = clampScore(
          80 +
            Math.min(10, loc.sceneCount * 2) +
            (loc.isCoreStoryUnitStage ? 5 : 0) +
            (loc.isNewVolumeMap ? 5 : 0),
        );
        rawCandidates.push({
          candidateId: proposedMasterCandId,
          assetClass: 'master_background',
          subjectKind: 'location',
          subjectId: loc.cardId,
          subjectLabel: `${loc.name}（无人母背景）`,
          score,
          decision: 'propose',
          rationaleZh: `核心舞台地点「${loc.name}」（出现 ${loc.sceneCount} 场）建议先产出无人空镜母背景（1216x832, no humans, scenery, Opus 0-Anlas），供多章事件 CG 与昼夜光影变体复用。`,
          evidence: [
            {
              signalKey: loc.isNewVolumeMap ? 'new_volume_hub_location' : 'core_hub_location',
              deltaScore: score,
              summaryZh: `高频/核心舞台（${loc.sceneCount} 场${loc.isNewVolumeMap ? '，新卷换图主舞台' : ''}）`,
              sourceIds: [loc.cardId],
            },
          ],
          dependsOnCandidateIds: [],
          requiresBookStyleKit: true,
          recommendedWidth: 1216,
          recommendedHeight: 832,
          opusZeroAnlasEligible: true,
          estimatedAnlas: 0,
          asOfStoryTime: loc.asOfStoryTime ?? null,
          spoilerGuardChecked: true,
        });
        masterBgCandidateByLocId.set(loc.cardId, proposedMasterCandId);
      } else {
        rawCandidates.push({
          candidateId: `loc-skip:${loc.cardId}`,
          assetClass: 'master_background',
          subjectKind: 'location',
          subjectId: loc.cardId,
          subjectLabel: `${loc.name}（低频过场跳过）`,
          score: clampScore(25 + loc.sceneCount * 5),
          decision: 'skip',
          rationaleZh: `一次性过道/低频地点「${loc.name}」（仅 ${loc.sceneCount} 场）跳过独立母背景，直接继承父级大区背景省算力。`,
          evidence: [
            {
              signalKey: 'one_off_location_skip',
              deltaScore: 25,
              summaryZh: `地点出场不足 2 场，避免重复造轮子`,
              sourceIds: [loc.cardId],
            },
          ],
          dependsOnCandidateIds: [],
          requiresBookStyleKit: false,
          recommendedWidth: 1216,
          recommendedHeight: 832,
          opusZeroAnlasEligible: true,
          estimatedAnlas: 0,
          asOfStoryTime: loc.asOfStoryTime ?? null,
          spoilerGuardChecked: true,
        });
      }
    }

    // Lighting variant reuse via img2img (strength 0.35–0.48) whenever master_background exists or is newly proposed
    const canReuseMaster = Boolean(existingMasterId || proposedMasterCandId);
    if (quota.enableLightingVariantReuse && canReuseMaster) {
      for (const cond of loc.requestedLightingConditions ?? []) {
        if (cond.alreadyGenerated) continue;
        const lvCandId = `loc-light:${loc.cardId}:${cond.conditionId}`;
        const score = existingMasterId ? 84 : 78;
        rawCandidates.push({
          candidateId: lvCandId,
          assetClass: 'lighting_variant',
          subjectKind: 'location',
          subjectId: loc.cardId,
          subjectLabel: `${loc.name} · ${cond.labelZh}（光影变体复用）`,
          score,
          decision: 'propose',
          rationaleZh: existingMasterId
            ? `命中已有母背景（${existingMasterId}），自动分诊为光影变体 img2img 复用（推荐 strength=0.35–0.48 仅改「${cond.weatherOrTime}」光影气候，保持建筑结构零穿帮且降本 70%+）。`
            : `依赖新建母背景后走 img2img（strength=0.35–0.48）派生「${cond.weatherOrTime}」光影变体，保证跨章场景结构一致。`,
          evidence: [
            {
              signalKey: 'master_background_img2img_reuse',
              deltaScore: score,
              summaryZh: `命中母背景光影变体复用（${cond.weatherOrTime}，img2img 降本）`,
              sourceIds: [loc.cardId, cond.conditionId],
            },
          ],
          dependsOnCandidateIds: proposedMasterCandId ? [proposedMasterCandId] : [],
          requiresBookStyleKit: true,
          recommendedWidth: 1216,
          recommendedHeight: 832,
          opusZeroAnlasEligible: true,
          estimatedAnlas: 0,
          ...(existingMasterId ? { parentMasterBackgroundAssetId: existingMasterId } : {}),
          asOfStoryTime: loc.asOfStoryTime ?? null,
          spoilerGuardChecked: true,
        });
      }
    }
  }

  // ── Asset Class 6: Book Cover (Milestone A / B) & Volume Covers ──
  const bookMeta = input.bookMeta;
  const protagonistAnchorDeps = tierSCardIds
    .map((id) => primaryCharAnchorByCardId.get(id))
    .filter((cid): cid is string => Boolean(cid))
    .slice(0, 2);

  if (bookMeta) {
    const hasOverviewReady = Boolean(
      bookMeta.title?.trim() && (bookMeta.genre?.trim() || bookMeta.coreSellingPoint?.trim()),
    );
    const preferredPlatform = bookMeta.preferredCoverPlatform;
    const titleRenderMode = bookMeta.preferredTitleRenderMode ?? 'konva_vector_overlay_no_text';

    // Milestone A: Concept Cover (Score 96)
    if (hasOverviewReady && !bookMeta.hasFormalCover && !bookMeta.hasConceptCover) {
      const schemes = proposeCoverCompositionSchemes({
        milestone: 'milestone_a_concept',
        preferredPlatform,
        titleRenderMode,
        titlePosition: bookMeta.preferredTitlePosition,
        aspectRatio: bookMeta.preferredCoverAspectRatio,
      });
      const defaultScheme = tierSCardIds.length >= 2 && schemes[2] ? schemes[2] : schemes[0];

      rawCandidates.push({
        candidateId: `book-cover:milestone-a`,
        assetClass: 'book_cover',
        subjectKind: 'project',
        subjectId: input.projectId,
        subjectLabel: `《${bookMeta.title}》立项概念书封（Milestone A）`,
        score: 96,
        decision: 'propose',
        rationaleZh: `总览已具备书名与核心卖点，触发 Milestone A 概念封提案（提供 3 套商业构图方案、832x1216 Opus 0-Anlas、3 平台 100px 缩略图安全区与无损矢量书名层）。`,
        evidence: [
          {
            signalKey: 'cover_milestone_a_concept',
            deltaScore: 96,
            summaryZh: '总览立项完备且尚无书封，推荐 832x1216 Opus 0-Anlas + 3 平台安全区',
            sourceIds: [input.projectId],
          },
        ],
        dependsOnCandidateIds: protagonistAnchorDeps,
        requiresBookStyleKit: true,
        recommendedWidth: COVER_OPUS_FREE_SPEC.width,
        recommendedHeight: COVER_OPUS_FREE_SPEC.height,
        opusZeroAnlasEligible: true,
        estimatedAnlas: 0,
        coverSpec: defaultScheme.coverSpec,
        asOfStoryTime: null,
        spoilerGuardChecked: true,
      });
    } else if (
      !bookMeta.hasFormalCover &&
      (bookMeta.completedOpeningChaptersCount ?? 0) >= 3 &&
      input.bookStyleKitLocked
    ) {
      // Milestone B: Launch Final Cover (Score 92)
      const schemes = proposeCoverCompositionSchemes({
        milestone: 'milestone_b_launch_final',
        preferredPlatform,
        titleRenderMode,
      });
      rawCandidates.push({
        candidateId: `book-cover:milestone-b`,
        assetClass: 'book_cover',
        subjectKind: 'project',
        subjectId: input.projectId,
        subjectLabel: `《${bookMeta.title || '本书'}》首发定版书封（Milestone B）`,
        score: 92,
        decision: 'propose',
        rationaleZh: `开篇前三章已定稿且全书画风锁（BookStyleKit）已锁定，触发 Milestone B 首发精修定版书封提案（832x1216 Opus 0-Anlas + 本地 2x 超分印版）。`,
        evidence: [
          {
            signalKey: 'cover_milestone_b_launch_final',
            deltaScore: 92,
            summaryZh: `开篇 ${bookMeta.completedOpeningChaptersCount} 章完稿且画风已锁，适合定版精修封面`,
            sourceIds: [input.projectId],
          },
        ],
        dependsOnCandidateIds: protagonistAnchorDeps,
        requiresBookStyleKit: true,
        recommendedWidth: COVER_OPUS_FREE_SPEC.width,
        recommendedHeight: COVER_OPUS_FREE_SPEC.height,
        opusZeroAnlasEligible: true,
        estimatedAnlas: 0,
        coverSpec: schemes[0].coverSpec,
        asOfStoryTime: null,
        spoilerGuardChecked: true,
      });
    }
  }

  for (const vol of input.volumes ?? []) {
    if (vol.hasVolumeCover) continue;
    const volDeps = [
      ...(vol.featuredCharacterIds ?? [])
        .map((id) => primaryCharAnchorByCardId.get(id))
        .filter((cid): cid is string => Boolean(cid)),
      ...(vol.mapLocationRefs ?? [])
        .map((locId) => masterBgCandidateByLocId.get(locId))
        .filter((cid): cid is string => Boolean(cid)),
    ];
    const schemes = proposeCoverCompositionSchemes({
      milestone: 'volume_relay',
      preferredPlatform: bookMeta?.preferredCoverPlatform,
      titleRenderMode: bookMeta?.preferredTitleRenderMode ?? 'konva_vector_overlay_no_text',
    });
    const chosenScheme = vol.isNewMapArc ? schemes[1] : schemes[0];
    rawCandidates.push({
      candidateId: `volume-cover:${vol.volumeId}`,
      assetClass: 'volume_cover',
      subjectKind: 'volume',
      subjectId: vol.volumeId,
      subjectLabel: `第 ${vol.index} 卷「${vol.title}」分卷封面`,
      score: vol.isNewMapArc ? 86 : 84,
      decision: 'propose',
      rationaleZh: `分卷「${vol.title}」尚无卷封，提取本卷高亮角色与新地图意象生成统一系列卷封（832x1216 Opus 0-Anlas）。`,
      evidence: [
        {
          signalKey: 'volume_cover_relay',
          deltaScore: vol.isNewMapArc ? 86 : 84,
          summaryZh: `分卷封面接力${vol.protagonistTierIdentity ? `（主角阶段身份：${vol.protagonistTierIdentity}）` : ''}`,
          sourceIds: [vol.volumeId],
        },
      ],
      dependsOnCandidateIds: Array.from(new Set(volDeps)),
      requiresBookStyleKit: true,
      recommendedWidth: COVER_OPUS_FREE_SPEC.width,
      recommendedHeight: COVER_OPUS_FREE_SPEC.height,
      opusZeroAnlasEligible: true,
      estimatedAnlas: 0,
      coverSpec: chosenScheme.coverSpec,
      asOfStoryTime: null,
      spoilerGuardChecked: true,
    });
  }

  // ── Asset Class 5: Chapter Event CGs (8-Signal Scorer + Cooldown + 4 Cadence Presets + Color/Mono Routing) ──
  const sortedChapters = [...(input.chapters ?? [])].sort((a, b) => a.ordinal - b.ordinal);
  const existingOrdinals = [...(input.existingEventCgOrdinals ?? [])].sort((a, b) => a - b);
  const scheduledEventOrdinals: number[] = [...existingOrdinals];
  const volumeColorCounts = new Map<string, number>();
  const volumeMonoCounts = new Map<string, number>();

  for (const ch of sortedChapters) {
    if (ch.existingEventCgAssetId) {
      if (!scheduledEventOrdinals.includes(ch.ordinal)) {
        scheduledEventOrdinals.push(ch.ordinal);
      }
      continue;
    }

    const volKey = ch.volumeId ?? 'vol-default';
    const prevOrdinals = scheduledEventOrdinals.filter((ord) => ord < ch.ordinal);
    const lastEventCgOrdinal =
      prevOrdinals.length > 0 ? prevOrdinals[prevOrdinals.length - 1] : null;
    const volColor = volumeColorCounts.get(volKey) ?? 0;
    const volMono = volumeMonoCounts.get(volKey) ?? 0;

    const scored = scoreEventCgChapter(ch, {
      cadencePreset,
      lastEventCgOrdinal,
      volumeColorCount: volColor,
      volumeMonoCount: volMono,
    });

    const canColor = volColor < quota.maxColorCgsPerVolume;
    const canMono = volMono < quota.maxMonoSketchPlatesPerVolume;
    const qualifiesThreshold =
      quota.allowEventCgProposals &&
      !scored.volumeCapExhausted &&
      scored.finalScore >= 72 &&
      (canColor || canMono);

    // Route between `color_cg` (peak >= 82 or climax/opening hook while color quota remains) and `mono_sketch_plate`
    let variant: EventCgVariant = 'color_cg';
    let decision: VisualOpportunityCandidate['decision'] = 'skip';

    if (qualifiesThreshold) {
      const prefersColor =
        scored.finalScore >= 82 || Boolean(ch.isVolumeClimax) || Boolean(ch.isOpeningHookChapter);
      if (prefersColor && canColor) {
        variant = 'color_cg';
        volumeColorCounts.set(volKey, volColor + 1);
        scheduledEventOrdinals.push(ch.ordinal);
        decision = 'propose';
      } else if (canMono) {
        variant = 'mono_sketch_plate';
        volumeMonoCounts.set(volKey, volMono + 1);
        scheduledEventOrdinals.push(ch.ordinal);
        decision = 'propose';
      } else if (canColor) {
        variant = 'color_cg';
        volumeColorCounts.set(volKey, volColor + 1);
        scheduledEventOrdinals.push(ch.ordinal);
        decision = 'propose';
      }
    } else if (!quota.allowEventCgProposals) {
      variant = 'color_cg';
      decision = 'skip';
    } else if (scored.finalScore >= 62 || (scored.cooldownBlocked && scored.rawScore >= 72)) {
      variant = canMono && !canColor ? 'mono_sketch_plate' : 'color_cg';
      decision = 'defer';
    } else {
      variant = 'color_cg';
      decision = 'skip';
    }

    // Collect upstream character sheets/portraits & master background dependencies for CRef/Vibe grounding
    const cgDeps: string[] = [];
    for (const charId of ch.presentCharacterIds ?? []) {
      const anchor = primaryCharAnchorByCardId.get(charId);
      if (anchor) cgDeps.push(anchor);
    }
    if (ch.primaryLocationId) {
      const bgCand = masterBgCandidateByLocId.get(ch.primaryLocationId);
      if (bgCand) cgDeps.push(bgCand);
    }

    const width = variant === 'color_cg' ? 1216 : 832;
    const height = variant === 'color_cg' ? 832 : 1216;

    rawCandidates.push({
      candidateId: `event-cg:${ch.chapterId}`,
      assetClass: 'event_cg',
      eventCgVariant: variant,
      subjectKind: 'chapter',
      subjectId: ch.chapterId,
      subjectLabel: `第 ${ch.ordinal} 章「${ch.title}」${variant === 'color_cg' ? '全彩事件 CG' : '黑白素描插图'}`,
      score: scored.finalScore,
      decision,
      rationaleZh:
        decision === 'propose'
          ? `8 维叙事评分 ${scored.finalScore} 分（通过 ${cadencePreset} 节奏冷却校验），推荐产出 ${variant === 'color_cg' ? '全彩事件 CG (1216x832)' : '轻小说黑白素描插图 (832x1216, monochrome)'}。`
          : scored.cooldownBlocked
            ? `原叙事评分 ${scored.rawScore} 分，但处于 ${cadencePreset} 冷却期内（降权至 ${scored.finalScore} 分），延后以防密集水图。`
            : `8 维叙事评分 ${scored.finalScore} 分，不建议单独消耗事件 CG 配额。`,
      evidence: scored.evidence,
      dependsOnCandidateIds: Array.from(new Set(cgDeps)),
      requiresBookStyleKit: true,
      recommendedWidth: width,
      recommendedHeight: height,
      opusZeroAnlasEligible: true,
      estimatedAnlas: 0,
      asOfStoryTime: ch.asOfStoryTime ?? null,
      spoilerGuardChecked: true,
    });
  }

  // ── Filter Dismissed Candidates & Apply Policy (`auto_propose` / `milestone_only` / `manual_only`) ──
  const activeCandidates = rawCandidates.filter((c) => !dismissed.has(c.candidateId));
  const activeIdSet = new Set(activeCandidates.map((c) => c.candidateId));

  // First determine which candidates should be scheduled under the chosen policy
  const scheduledSet = new Set<string>();
  const byIdRaw = new Map(activeCandidates.map((c) => [c.candidateId, c]));

  const includeWithUpstreamDeps = (cid: string): void => {
    if (scheduledSet.has(cid)) return;
    const node = byIdRaw.get(cid);
    if (!node) return;
    scheduledSet.add(cid);
    for (const depId of node.dependsOnCandidateIds) {
      if (activeIdSet.has(depId)) {
        includeWithUpstreamDeps(depId);
      }
    }
  };

  if (policy === 'auto_propose') {
    for (const c of activeCandidates) {
      if (c.decision === 'propose' || c.decision === 'batch_queue') {
        includeWithUpstreamDeps(c.candidateId);
      }
    }
  } else if (policy === 'milestone_only') {
    for (const c of activeCandidates) {
      if ((c.decision === 'propose' || c.decision === 'batch_queue') && isMilestoneCandidate(c)) {
        includeWithUpstreamDeps(c.candidateId);
      }
    }
  }
  // policy === 'manual_only': scheduledSet remains empty (zero auto-scheduled proposals!)

  // Normalize final candidate list: strip dismissed/missing dependency refs & adjust decisions per policy
  const finalCandidates: VisualOpportunityCandidate[] = activeCandidates.map((c) => {
    const cleanDeps = c.dependsOnCandidateIds.filter(
      (depId) =>
        depId !== c.candidateId &&
        activeIdSet.has(depId) &&
        (!scheduledSet.has(c.candidateId) || scheduledSet.has(depId)),
    );

    let adjustedDecision = c.decision;
    if (
      policy === 'manual_only' &&
      (adjustedDecision === 'propose' || adjustedDecision === 'batch_queue')
    ) {
      adjustedDecision = 'defer';
    } else if (
      policy === 'milestone_only' &&
      (adjustedDecision === 'propose' || adjustedDecision === 'batch_queue') &&
      !scheduledSet.has(c.candidateId)
    ) {
      adjustedDecision = 'defer';
    }

    return visualOpportunityCandidateSchema.parse({
      ...c,
      decision: adjustedDecision,
      dependsOnCandidateIds: cleanDeps,
    });
  });

  const executionOrder = topologicalSortCandidates(finalCandidates, scheduledSet);
  const finalById = new Map(finalCandidates.map((c) => [c.candidateId, c]));

  let totalEstimatedAnlas = 0;
  let opusFreeCandidateCount = 0;
  let paidCandidateCount = 0;
  for (const cid of executionOrder) {
    const c = finalById.get(cid);
    if (!c) continue;
    totalEstimatedAnlas += c.estimatedAnlas;
    if (c.opusZeroAnlasEligible && c.estimatedAnlas === 0) {
      opusFreeCandidateCount += 1;
    } else {
      paidCandidateCount += 1;
    }
  }

  const dagCheck = validateVisualProductionDag(finalCandidates, executionOrder);
  if (!dagCheck.ok) {
    throw new Error(`VisualDirectorEngine produced invalid DAG: ${dagCheck.error}`);
  }

  const validatedPlan = visualProductionPlanSchema.parse({
    planId: `vplan-${input.projectId}-${cadencePreset}-${policy}`,
    projectId: input.projectId,
    policy,
    cadencePreset,
    bookStyleKitLocked: Boolean(input.bookStyleKitLocked || input.lockedStylePack),
    candidates: finalCandidates,
    executionOrder,
    totalEstimatedAnlas,
    opusFreeCandidateCount,
    paidCandidateCount,
    llmTokensConsumed: 0,
    generatedAt: nowIso,
  });

  const enrichedCandidates: VisualOpportunityCandidateWithPrompt[] = validatedPlan.candidates.map(
    (c) => {
      const draft = buildDirectorCandidatePromptDraft(c, input);
      return {
        ...c,
        compiledPrompt: draft.compiledPrompt,
        negativePrompt: draft.negativePrompt,
        ...(draft.stylePackId ? { stylePackId: draft.stylePackId } : {}),
      };
    },
  );

  return {
    ...validatedPlan,
    candidates: enrichedCandidates,
    ...(input.lockedStylePack ? { lockedStylePackId: input.lockedStylePack.packId } : {}),
  };
}

/**
 * Stateful convenience façade around deterministic `assessVisualOpportunities`
 * for main-process IPC & Agent tool handlers.
 */
export class VisualDirectorEngine {
  private policy: VisualDirectorPolicy;
  private cadencePreset: VisualCadencePreset;
  private readonly dismissedIds = new Set<string>();

  constructor(
    options: { policy?: VisualDirectorPolicy; cadencePreset?: VisualCadencePreset } = {},
  ) {
    this.policy = options.policy ?? 'auto_propose';
    this.cadencePreset = options.cadencePreset ?? 'balanced_webnovel';
  }

  public getPolicy(): VisualDirectorPolicy {
    return this.policy;
  }

  public setPolicy(policy: VisualDirectorPolicy): VisualDirectorPolicy {
    this.policy = policy;
    return this.policy;
  }

  public getCadencePreset(): VisualCadencePreset {
    return this.cadencePreset;
  }

  public setCadencePreset(preset: VisualCadencePreset): VisualCadencePreset {
    this.cadencePreset = preset;
    return this.cadencePreset;
  }

  public dismissCandidate(candidateId: string): void {
    this.dismissedIds.add(candidateId);
  }

  public assess(
    input: Omit<
      VisualDirectorAssessmentInput,
      'policy' | 'cadencePreset' | 'dismissedCandidateIds'
    > & {
      policy?: VisualDirectorPolicy;
      cadencePreset?: VisualCadencePreset;
      dismissedCandidateIds?: readonly string[];
    },
  ): VisualProductionPlanWithPrompts {
    return assessVisualOpportunities({
      ...input,
      policy: input.policy ?? this.policy,
      cadencePreset: input.cadencePreset ?? this.cadencePreset,
      dismissedCandidateIds: [...this.dismissedIds, ...(input.dismissedCandidateIds ?? [])],
    });
  }

  public proposeCoverSchemes(
    options: Parameters<typeof proposeCoverCompositionSchemes>[0],
  ): CoverCompositionProposal[] {
    return proposeCoverCompositionSchemes(options);
  }
}
