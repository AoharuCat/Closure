import {
  emotionCurveSchema,
  resolveChapterAuthorialGovernance,
  resolveEffectiveAuthorTaboos,
  type AssetCard,
  type ChapterAuthorialGovernance,
  type ChapterWorkMode,
  type DramaticBudget,
  type EpisodeOutline,
  type RatingScopeTag,
  type SceneGraph,
} from '@closure/shared-contracts';
import type { RunSnapshot } from '../contracts/run';
import { compileDepictionDeltaView, type DepictionDeltaViewResult } from './depictionDeltaView';
import { getDepictionExposurePort } from './depictionExposurePort';
import {
  asRecord,
  deriveAuthorialQuotaHistory,
  matchEmotionPointForChapter,
  preserveFormalTitleInPureProseResult,
  readAuthorTasteProfileFromBrief,
  type StoryUnitLike,
} from './briefAuthorialQuota';

export { preserveFormalTitleInPureProseResult, readAuthorTasteProfileFromBrief };

export const AUTHORIAL_GOVERNANCE_ARTIFACT_KEY = 'authorial_governance' as const;
export const AUTHORIAL_TIER_S_BLOCK_ARTIFACT_KEY = 'authorial_tier_s_block' as const;
export const AUTHORIAL_TIER_D_BLOCK_ARTIFACT_KEY = 'authorial_tier_d_block' as const;
export const DEPICTION_DELTA_VIEW_ARTIFACT_KEY = 'depiction_delta_view' as const;
const RELAXED_DIMS_ARTIFACT_KEY = 'tavern_relaxed_audit_dimensions' as const;

const ORIENTATION_LABELS = {
  commercial: '商业节奏紧凑',
  living_human_default: '活人感默认（稳健主干+偏爱呼吸）',
  expressive: '强个人表达（放宽留白与私货空间）',
} as const;

const BRIDGE_LABELS = {
  crisp_skip: '干脆快切',
  balanced: '均衡衔接',
  atmospheric_slow: '保留氛围缓切',
} as const;

const WORK_MODE_LABELS: Readonly<Record<ChapterWorkMode, string>> = {
  compressed_bridge: '省墨过门（compressed_bridge）',
  craft_backbone: '职业素养主干（craft_backbone）',
  craft_with_seam: '主干嵌缝隙（craft_with_seam）',
  indulgent_essay: '散文化/偏爱留白（indulgent_essay）',
  dual_climax: '双重要核爆点（dual_climax）',
};

/**
 * Tier S (KV-Cache stable prefix): ONLY book-level taste profile & resolved taboos.
 * Never mixes chapter-level `authorPulse`, `authorImpulseNote`, or `depictionDeltaView`.
 */
export function buildAuthorialTierSPrefixBlock(input: {
  creativeBrief?: unknown;
  worldSetting?: unknown;
  allowAdult: boolean;
}): string {
  const profile = readAuthorTasteProfileFromBrief(input.creativeBrief);
  const briefRec = asRecord(input.creativeBrief) as
    | Parameters<typeof resolveEffectiveAuthorTaboos>[0]['creativeBrief']
    | undefined;
  const worldRec = asRecord(input.worldSetting) as
    | Parameters<typeof resolveEffectiveAuthorTaboos>[0]['worldSetting']
    | undefined;
  const taboos = resolveEffectiveAuthorTaboos({
    creativeBrief: briefRec,
    worldSetting: worldRec,
    allowAdult: input.allowAdult,
  });

  if (!profile && taboos.length === 0) return '';
  const lines: string[] = ['【全书作者审美与底线（静态稳定前缀）】'];
  if (profile) {
    lines.push(
      `- 创作取向：${ORIENTATION_LABELS[profile.writingOrientation]} ｜ 过门偏好：${BRIDGE_LABELS[profile.bridgePreference]}`,
    );
    if (profile.originDrive.trim()) {
      lines.push(`- 灵感原欲锚：${profile.originDrive.trim()}`);
    }
    const visibleObsessions = profile.obsessions.filter(
      (item) => item.ratingScope !== 'adult_only' || input.allowAdult,
    );
    if (visibleObsessions.length > 0) {
      const confirmed = visibleObsessions.filter((o) => o.confidence === 'author_confirmed');
      const inferred = visibleObsessions.filter((o) => o.confidence !== 'author_confirmed');
      if (confirmed.length > 0) {
        lines.push(
          `- 已确认偏爱白名单：${confirmed.map((o) => `${o.title}（${o.cadence}）`).join('；')}`,
        );
      }
      if (inferred.length > 0) {
        lines.push(`- 候选推断偏爱（待轻确认）：${inferred.map((o) => o.title).join('；')}`);
      }
    }
  }
  if (taboos.length > 0) {
    lines.push('- 负向毒点红线（仅叙事背书硬拦，角色言行/伏笔铺垫标提醒）：');
    for (const t of taboos.slice(0, 12)) {
      lines.push(`  * ${t.title}：${t.description}`);
    }
  }
  return lines.join('\n');
}

/**
 * Tier D (dynamic user tail): chapter work mode, word budget, breath seam,
 * impulse note, cold-craft radar warning, and delta-only depiction view.
 */
export function buildAuthorialTierDDynamicBlock(input: {
  governance: ChapterAuthorialGovernance;
  authorImpulseNote?: string;
  deltaMarkdown?: string;
  allowAdult: boolean;
  hasExplicitAuthorialConfig?: boolean;
}): string {
  const g = input.governance;
  const isDefaultNoopCraft =
    !input.hasExplicitAuthorialConfig &&
    g.workMode === 'craft_backbone' &&
    g.wordBudgetRatioRange.min === 1 &&
    g.wordBudgetRatioRange.max === 1 &&
    !g.downgradedFromIndulgentByQuotaOrLock &&
    !g.coldCraftStreakWarning &&
    !input.authorImpulseNote?.trim() &&
    !input.deltaMarkdown?.trim();
  // Omission over stub: keep cold-start briefs without authorial config free of boilerplate.
  if (isDefaultNoopCraft) return '';
  const lines: string[] = [
    `【本章作者治理工作态（动态尾段）】`,
    `- 工作模式：${WORK_MODE_LABELS[g.workMode]}（剧情权重=${g.plotSignificance} × 作者脉搏=${g.authorPulse}）`,
    '- 统一叙述声音不变量：主干段与偏爱段始终保持同一底噪叙述声音，仅调节镜头倍速、感官微距、效率剪刀松紧与自然物理气口过渡。',
  ];

  if (g.wordBudgetRatioRange.min !== 1 || g.wordBudgetRatioRange.max !== 1) {
    const minPct = Math.round(g.wordBudgetRatioRange.min * 100);
    const maxPct = Math.round(g.wordBudgetRatioRange.max * 100);
    lines.push(`- 篇幅弹性区间：常规字数的 ${minPct}%–${maxPct}%。`);
  }

  if (g.workMode === 'compressed_bridge') {
    lines.push(
      '- 过门减料指令：仅保留时空定位锚、核心事实与自然衔接（允许单压缩过场节拍），事实清晰即完整，不硬塞风土清单与强反转；严守不瞬移、认知与 OOC 底线。',
    );
  } else if (g.workMode === 'craft_with_seam') {
    lines.push(
      '- 缝隙切换指令：主干段紧守戏剧效率；借自然物理气口（如门合上、硝烟落定、视线停在物件）切入微距偏爱私货，再顺滑收回主线。',
    );
  } else if (g.workMode === 'indulgent_essay') {
    lines.push(
      `- 散文化/偏爱留白指令：拉慢镜头倍速与感官微距，允许零主线推进；非效率硬锚点=每 ${g.newBeatIntervalChars ?? 200} 字须有新意象、新立场摩擦或新情感递进，禁空转车轱辘抒情。`,
    );
  } else if (g.workMode === 'dual_climax') {
    if (g.dualClimaxInChapterMode === 'intertwined') {
      lines.push(
        '- 双重要骨肉缠绕指令：严守硬因果与伏笔底线，同时撤除效率与紧字数剪刀；严防笔墨倒挂（核心偏爱/执念须吃足笔墨）。',
      );
    } else {
      lines.push(
        '- 双重要骨肉分拍指令：前半承重拍 100% 职业素养打穿因果伏笔 → 留自然物理气口 → 后半倾泻拍放慢倍速发狠写透偏爱；严防笔墨倒挂。',
      );
    }
  } else {
    lines.push('- 主干执行指令：常规满配戏剧理论生效，干净紧凑推进。');
  }

  if (g.downgradedFromIndulgentByQuotaOrLock) {
    lines.push('- 配额回落说明：受开篇黄金锁或单元/滚动窗配额限制，本章已自动回落至主干工作态。');
  }
  if (g.coldCraftStreakWarning) {
    lines.push(
      `- 心流提醒：已连续 ${g.quotaStatus.coldCraftStreak} 章处于纯 craft 态，可在合适缝隙保留一口微热私货，避免流水线匠气。`,
    );
  }
  if (input.authorImpulseNote && input.authorImpulseNote.trim().length > 0) {
    lines.push(`- 作者当章冲动备注：${input.authorImpulseNote.trim()}`);
  }
  if (input.deltaMarkdown && input.deltaMarkdown.trim().length > 0) {
    lines.push('', input.deltaMarkdown.trim());
  }
  return lines.join('\n');
}

export interface ChapterAuthorialContextResult {
  governance: ChapterAuthorialGovernance;
  tierSBlock: string;
  tierDBlock: string;
  relaxedAuditDimensions: string[];
  deltaViewEnabled: boolean;
  compressedBridgeMode: boolean;
  deltaView?: DepictionDeltaViewResult;
}

/**
 * Resolves full chapter authorial governance + KV-Cache split Tier S/D blocks
 * + optional Delta-Only View for `brief-compiler-node` (zero-bloat delegation).
 */
export async function resolveChapterAuthorialContextForRun(input: {
  run: RunSnapshot;
  creativeBrief?: unknown;
  worldSetting?: unknown;
  episode?: {
    id?: string;
    index?: number;
    phase_ref?: string;
    dramaticBudget?: DramaticBudget;
    freeform_override?: boolean;
  };
  chapterId?: string;
  chapterOrdinal?: number;
  sceneIds?: readonly string[];
  onStageEntities?: readonly AssetCard[];
  outlineText?: string;
  outlineNamedEntityIds?: readonly string[];
  changedStateEntityIds?: readonly string[];
  isFlashback?: boolean;
  episodeOutlines?: readonly EpisodeOutline[];
  storyUnits?: readonly StoryUnitLike[];
  outlinePhases?: unknown;
  sceneGraph?: SceneGraph;
  allowAdult: boolean;
  povKind: 'author' | 'reader' | 'character';
}): Promise<ChapterAuthorialContextResult> {
  const briefRec = asRecord(input.creativeBrief);
  const profile = readAuthorTasteProfileFromBrief(input.creativeBrief);
  const parsedCurve = emotionCurveSchema.safeParse(input.run.artifacts['emotion_curve']);
  const emotionCurve = parsedCurve.success ? parsedCurve.data : undefined;
  const structureStrictness =
    briefRec?.structure_strictness === 'commercial_tight' ||
    briefRec?.structure_strictness === 'balanced_organic' ||
    briefRec?.structure_strictness === 'literary_freeform'
      ? briefRec.structure_strictness
      : undefined;
  const rawOpeningMode = asRecord(briefRec?.creative_philosophy)?.openingMode;
  const openingMode =
    rawOpeningMode === 'newbie_contract' ||
    rawOpeningMode === 'commercial_general' ||
    rawOpeningMode === 'literary_freeform'
      ? rawOpeningMode
      : undefined;
  const emotionPoint = matchEmotionPointForChapter({
    emotionCurve,
    episodeId: input.episode?.id,
    chapterId: input.chapterId,
    chapterOrdinal: input.chapterOrdinal ?? input.episode?.index,
    phaseRef: input.episode?.phase_ref,
    sceneIds: input.sceneIds,
    episodes: input.episodeOutlines,
    sceneGraph: input.sceneGraph,
  });
  const history = deriveAuthorialQuotaHistory({
    run: input.run,
    episode: input.episode,
    chapterOrdinal: input.chapterOrdinal,
    emotionCurve,
    authorTasteProfile: profile,
    structureStrictness,
    openingMode,
    episodeOutlines: input.episodeOutlines,
    storyUnits: input.storyUnits,
    outlinePhases: input.outlinePhases,
    sceneGraph: input.sceneGraph,
  });
  const globalChapterOrder =
    typeof input.chapterOrdinal === 'number' &&
    Number.isInteger(input.chapterOrdinal) &&
    input.chapterOrdinal >= 0
      ? input.chapterOrdinal + 1
      : typeof input.episode?.index === 'number' &&
          Number.isInteger(input.episode.index) &&
          input.episode.index >= 0
        ? input.episode.index + 1
        : undefined;
  const governance = resolveChapterAuthorialGovernance({
    dramaticBudget: input.episode?.dramaticBudget,
    emotionPoint,
    authorTasteProfile: profile,
    structureStrictness,
    openingMode,
    globalChapterOrder,
    ...history,
    freeformOverride: input.episode?.freeform_override === true,
  });

  const ratingScope: RatingScopeTag = input.allowAdult ? 'adult_only' : 'general';
  const deltaViewEnabled =
    Boolean(getDepictionExposurePort()) && input.onStageEntities !== undefined;
  let deltaView: DepictionDeltaViewResult | undefined;
  if (deltaViewEnabled && input.run.projectPath && input.chapterId && input.onStageEntities) {
    deltaView = await compileDepictionDeltaView({
      projectDir: input.run.projectPath,
      chapterId: input.chapterId,
      onStageEntities: input.onStageEntities,
      ratingScope,
      povKind: input.povKind,
      ...(globalChapterOrder !== undefined
        ? { horizonMaxOrdinal: globalChapterOrder, currentChapterOrdinal: globalChapterOrder }
        : {}),
      outlineText: input.outlineText,
      outlineNamedEntityIds: input.outlineNamedEntityIds,
      changedStateEntityIds: input.changedStateEntityIds,
      isFlashback: input.isFlashback,
      obsessions: profile?.obsessions,
    });
  }

  const tierSBlock = buildAuthorialTierSPrefixBlock({
    creativeBrief: input.creativeBrief,
    worldSetting: input.worldSetting,
    allowAdult: input.allowAdult,
  });
  const tierDBlock = buildAuthorialTierDDynamicBlock({
    governance,
    authorImpulseNote: emotionPoint?.authorImpulseNote,
    deltaMarkdown: deltaView?.markdown,
    allowAdult: input.allowAdult,
    hasExplicitAuthorialConfig: Boolean(profile || emotionPoint || input.episode?.dramaticBudget),
  });

  input.run.artifacts[AUTHORIAL_GOVERNANCE_ARTIFACT_KEY] = governance;
  if (tierSBlock) input.run.artifacts[AUTHORIAL_TIER_S_BLOCK_ARTIFACT_KEY] = tierSBlock;
  if (tierDBlock) input.run.artifacts[AUTHORIAL_TIER_D_BLOCK_ARTIFACT_KEY] = tierDBlock;
  if (deltaView) input.run.artifacts[DEPICTION_DELTA_VIEW_ARTIFACT_KEY] = deltaView;
  if (governance.relaxedAuditDimensions.length > 0) {
    const existing = Array.isArray(input.run.artifacts[RELAXED_DIMS_ARTIFACT_KEY])
      ? (input.run.artifacts[RELAXED_DIMS_ARTIFACT_KEY] as string[])
      : [];
    input.run.artifacts[RELAXED_DIMS_ARTIFACT_KEY] = [
      ...new Set([...existing, ...governance.relaxedAuditDimensions]),
    ];
  }

  return {
    governance,
    tierSBlock,
    tierDBlock,
    relaxedAuditDimensions: governance.relaxedAuditDimensions,
    deltaViewEnabled: Boolean(deltaView?.active),
    compressedBridgeMode: governance.compressLocationEnvironment,
    ...(deltaView ? { deltaView } : {}),
  };
}

/** Sync pre-check for `setting-prefix.ts` split flags before async delta view query completes. */
export function resolveSettingPrefixSplitFlagsSync(input: {
  run: RunSnapshot;
  episode?: { id?: string; index?: number; phase_ref?: string; dramaticBudget?: DramaticBudget };
  chapterOrdinal?: number;
  episodes?: readonly EpisodeOutline[];
}): { deltaViewEnabled: boolean; compressedBridgeMode: boolean } {
  const deltaViewEnabled = Boolean(getDepictionExposurePort());
  const parsedCurve = emotionCurveSchema.safeParse(input.run.artifacts['emotion_curve']);
  const emotionPoint = matchEmotionPointForChapter({
    emotionCurve: parsedCurve.success ? parsedCurve.data : undefined,
    episodeId: input.episode?.id,
    chapterOrdinal: input.chapterOrdinal ?? input.episode?.index,
    phaseRef: input.episode?.phase_ref,
    episodes: input.episodes,
  });
  const plotSig =
    emotionPoint?.plotSignificance ??
    (input.episode?.dramaticBudget === 'functional_summary' ? 'transition' : undefined);
  const pulse = emotionPoint?.authorPulse ?? 'craft';
  return {
    deltaViewEnabled,
    compressedBridgeMode: plotSig === 'transition' && pulse === 'skip',
  };
}
