import { z } from 'zod';
import { extractAtlasBindingTargetId } from '../atlas/bindingTargetId';
import type { AtlasWorkspace } from '../atlas/types';
import { computeReadiness, type BriefReadiness, type ChapterBrief } from './chapter-brief';
import type { AssetCard } from './creativeFields/assetCardUnionSchema';
import type {
  creativeBriefSchema,
  worldSettingSchema,
} from './creativeFields/creativeBriefAndWorld';
import type { EpisodeOutline } from './creativeFields/outlineV2SchemaAndHelpers';
import type { OutlineDepthAxis } from './creative-preferences';
import type { SceneGraph } from './creativeFields/sceneGraph';
type CreativeBrief = z.infer<typeof creativeBriefSchema>;
type WorldSetting = z.infer<typeof worldSettingSchema>;
import { isSceneInEpisode } from './scene-graph-analytics';
import { findSettingCoverageGaps } from './setting-coverage';
import { collectRelevantDecisions, type StoryDecision } from './story-decision';
import type { CustomWorldTableDef } from './world-custom-tables';
import type { WritingRulesConfig } from './writing-rules';
import { isWritingStyleEstablished } from './writing-rules-presets';
import {
  evaluateCharacterDesignSchoolCheck,
  evaluateTextModelConfiguredCheck,
  inspectSoulCraftMissingAnchors,
  type StructuralCharacterCard,
} from './pre-write-valve-checks';

// ── 开写前检查（PreWriteReadinessValve）──
// 仅做确定性存在性、结构锚点、新鲜度与未决状态核查及 A/B 双轨路由；skeleton/skipReadinessValve 放宽 scene_graph。

export const preWriteGateDomainSchema = z.enum([
  'book_foundation',
  'plot_hierarchy',
  'entity_character_atlas',
  'world_and_system_engine',
  'pending_author_decisions',
]);
export type PreWriteGateDomain = z.infer<typeof preWriteGateDomainSchema>;

export const preWriteRemediationTrackSchema = z.enum([
  'auto_remediable_by_leader',
  'requires_author_input',
]);
export type PreWriteRemediationTrack = z.infer<typeof preWriteRemediationTrackSchema>;

export const preWriteNextActionSchema = z.enum([
  'PASS',
  'AUTO_REMEDIATE_THEN_RETRY',
  'ASK_AUTHOR_ONLY',
  'MIXED_REMEDIATE_AND_ASK',
]);
export type PreWriteNextAction = z.infer<typeof preWriteNextActionSchema>;

export const preWriteCheckResultSchema = z.object({
  domain: preWriteGateDomainSchema,
  checkId: z.string().min(1),
  passed: z.boolean(),
  remediationTrack: preWriteRemediationTrackSchema.optional(),
  summaryZh: z.string().min(1),
  suggestedTools: z.array(z.string().min(1)).default([]),
  authorQuestionHint: z.string().optional(),
  details: z.record(z.string(), z.unknown()).optional(),
});
export type PreWriteCheckResult = z.infer<typeof preWriteCheckResultSchema>;

export const preWriteFailedCheckSchema = preWriteCheckResultSchema.extend({
  passed: z.literal(false),
  remediationTrack: preWriteRemediationTrackSchema,
});
export type PreWriteFailedCheck = z.infer<typeof preWriteFailedCheckSchema>;

export const preWriteValveResultSchema = z.object({
  passed: z.boolean(),
  nextAction: preWriteNextActionSchema,
  checks: z.array(preWriteCheckResultSchema),
  failedChecks: z.array(preWriteFailedCheckSchema),
  autoRemediableChecks: z.array(preWriteFailedCheckSchema),
  authorInputChecks: z.array(preWriteFailedCheckSchema),
  legacyReadiness: z
    .enum([
      'needs_plot',
      'needs_world_anchor',
      'needs_world_context',
      'needs_chapter_brief',
      'ready',
    ])
    .optional(),
  summaryZh: z.string().min(1),
});
export type PreWriteValveResult = z.infer<typeof preWriteValveResultSchema>;

export interface MissingCharacterAnchorCheck {
  characterId: string;
  characterName?: string;
  characterTier?: 'S' | 'A' | 'B' | 'C';
  missingAnchors: readonly string[];
}

export interface PriorDraftedChapterStatus {
  chapterNumber: number;
  episodeId?: string;
  hasProse: boolean;
  hasFreshSummary: boolean;
  hasFreshWorldExtraction: boolean;
}

export interface PreWriteWorkbenchDraftRef {
  id: string;
  title?: string;
  status: 'candidate' | 'confirmed' | 'unverified' | 'abandoned';
  targetEpisodeId?: string;
  episodeId?: string;
  draftType?: string;
  deleted?: boolean;
  excluded?: boolean;
}

export interface PreWriteCustomTableStatus {
  def: Pick<CustomWorldTableDef, 'tableId' | 'name' | 'mode' | 'columns'>;
  rowCount: number;
}

export interface PreWriteValveInput {
  targetEpisodeId: string;
  /** 1-based 目标章序；缺省时由 episode.index + 1 推导。 */
  targetChapterNumber?: number;
  outlineDepth?: OutlineDepthAxis;
  /** 显式启用无分场降级放行（与 write-chapter.ts 1A 门禁口径统一）。 */
  skipReadinessValve?: boolean;
  creativeBrief?: Partial<CreativeBrief> & { core_selling_point?: string };
  worldSetting?: Partial<WorldSetting>;
  outlineV2?: {
    central_conflict?: string;
    main_goal?: string;
    phases?: ReadonlyArray<{ id: string; title: string; goal?: string }>;
  };
  episodeOutlines?: readonly EpisodeOutline[];
  sceneGraph?: SceneGraph;
  assetCards?: readonly AssetCard[];
  chapterBrief?: ChapterBrief;
  protagonistCardId?: string;
  povCharacterIds?: readonly string[];
  writingRulesInitialized?: boolean;
  writingRules?: unknown;
  writingStyleEstablished?: boolean;
  characterDesignSchoolEstablished?: boolean;
  enforceSoulCraftCore?: boolean;
  writingStyleMdText?: string;
  hasActiveStyleExemplars?: boolean;
  hasConfiguredTextModel?: boolean;
  configuredTextModelReason?: string;
  hasExistingChapters?: boolean;
  outlineMirrorStale?: boolean;
  /** 由上游 character-completeness 纯函数预检传入；未传时使用内置 S/A 结构兜底核查。 */
  missingAnchorChecks?: readonly MissingCharacterAnchorCheck[];
  /** Atlas 空间锚点校验输入。 */
  atlasEnabled?: boolean;
  atlasWorkspace?: AtlasWorkspace;
  activeAtlasLocationIds?: readonly string[];
  episodeLocationIds?: readonly string[];
  /** 系统面板与世界引擎状态。 */
  usesSystemPanel?: boolean;
  customSystemTables?: readonly PreWriteCustomTableStatus[];
  previousChapterProseLanded?: boolean;
  previousChapterSkipped?: boolean;
  explicitSkippedChapters?: readonly number[];
  priorDraftedChapters?: readonly PriorDraftedChapterStatus[];
  staleSummaryEpisodeIds?: readonly string[];
  staleWorldExtractionEpisodeIds?: readonly string[];
  /** 待确认状态。 */
  storyDecisions?: ReadonlyArray<StoryDecision & { blocking?: boolean }>;
  workbenchDrafts?: readonly PreWriteWorkbenchDraftRef[];
  /** 供 legacyReadiness 计算用；未传时按 assetCards / worldSetting / creativeBrief 推导。 */
  settingsPresent?: boolean;
}

const PLACEHOLDER_TEXT_RE = /^(?:待定|待补|待填|暂无|略|无|tbd|todo|placeholder|\?+|_+|\.+|-+)$/i;

function hasText(v: unknown): boolean {
  return typeof v === 'string' && v.trim().length > 0;
}

function hasSubstantiveText(v: unknown): boolean {
  return typeof v === 'string' && v.trim().length > 0 && !PLACEHOLDER_TEXT_RE.test(v.trim());
}

function isProtagonistCard(card: AssetCard, explicitId?: string): boolean {
  if (card.type !== 'character') return false;
  if (explicitId && card.id === explicitId) return true;
  const sc = card as StructuralCharacterCard;
  if (sc.characterTier === 'S') return true;
  const role = sc.basics?.functionalRole ?? card.narrative?.storyFunction ?? '';
  if (/主角|protagonist/i.test(role)) return true;
  return (
    Array.isArray(card.tags) &&
    card.tags.some((t) => typeof t === 'string' && /主角|protagonist/i.test(t))
  );
}

export function inspectStructuralMissingAnchors(
  card: StructuralCharacterCard,
  isProtagonist = false,
  enforceSoulCraftCore = true,
): string[] {
  const tier = card.characterTier ?? (isProtagonist ? 'S' : undefined);
  if (tier !== 'S' && tier !== 'A') return [];
  const missing: string[] = [];
  if (tier === 'S') {
    if (!hasText(card.desireAndBottomline?.coreDesire))
      missing.push('desireAndBottomline.coreDesire');
    if (!hasText(card.desireAndBottomline?.coreFear)) missing.push('desireAndBottomline.coreFear');
    if (!hasText(card.personality?.surface)) missing.push('personality.surface');
    if (!hasText(card.personality?.innerTruth)) missing.push('personality.innerTruth');
    if (
      !Array.isArray(card.background?.keyPastEvents) ||
      card.background.keyPastEvents.length === 0
    )
      missing.push('background.keyPastEvents');
    if (!hasText(card.voice?.speechStyle)) missing.push('voice.speechStyle');
    if (!hasText(card.voice?.behaviorStyle)) missing.push('voice.behaviorStyle');
    if (
      !Array.isArray(card.desireAndBottomline?.oocAnchors) ||
      card.desireAndBottomline.oocAnchors.length === 0
    )
      missing.push('desireAndBottomline.oocAnchors');
    if (!hasText(card.appearance?.visualSignature)) missing.push('appearance.visualSignature');
  } else {
    if (!hasText(card.basics?.functionalRole) && !hasText(card.personality?.personaApproach))
      missing.push('basics.functionalRole/personaApproach');
    if (!hasText(card.desireAndBottomline?.coreDesire))
      missing.push('desireAndBottomline.coreDesire');
    if (!hasText(card.voice?.speechStyle) && !hasText(card.appearance?.visualSignature))
      missing.push('voice.speechStyle/appearance.visualSignature');
    if (!hasText(card.npcAutonomy?.independentAgenda))
      missing.push('npcAutonomy.independentAgenda');
  }
  missing.push(...inspectSoulCraftMissingAnchors(card, tier, enforceSoulCraftCore));
  return missing;
}

function detectBookUsesSystemPanel(input: PreWriteValveInput): {
  usesSystem: boolean;
  usesGoldenFinger: boolean;
} {
  if (input.usesSystemPanel === true) return { usesSystem: true, usesGoldenFinger: true };
  if (input.usesSystemPanel === false) {
    const hasGf = (input.assetCards ?? []).some((c) => c.type === 'golden_finger');
    return { usesSystem: false, usesGoldenFinger: hasGf };
  }
  const powerType = input.creativeBrief?.power_system_type ?? '';
  const tags = [
    ...(input.creativeBrief?.genre_tags ?? []),
    ...(input.creativeBrief?.shuangdian_preferences ?? []),
  ];
  const gfCards = (input.assetCards ?? []).filter((c) => c.type === 'golden_finger');
  const systemGf = gfCards.some((c) => /系统|panel|system/i.test(c.basics?.type ?? ''));
  const systemSignal =
    /系统|网游|panel|system/i.test(powerType) ||
    tags.some((t) => /系统|面板|词条|网游/.test(t)) ||
    systemGf;
  return {
    usesSystem: systemSignal,
    usesGoldenFinger: gfCards.length > 0 || systemSignal || tags.some((t) => /金手指/.test(t)),
  };
}

function isAtlasActiveForBook(input: PreWriteValveInput): boolean {
  if (input.atlasEnabled !== undefined) return input.atlasEnabled;
  const ws = input.atlasWorkspace;
  if (!ws) return false;
  return (
    Object.keys(ws.domains).length > 0 ||
    Object.keys(ws.objects).length > 0 ||
    Object.keys(ws.maps).length > 0
  );
}

/**
 * 开写前五项检查纯函数评估器。
 * 归类每一项未通过检查到 A 轨（`auto_remediable_by_leader`）或 B 轨（`requires_author_input`），
 * 并在任何阻断项存在时阻止直接进入写章正文生成链路。
 */
export function evaluatePreWriteReadinessValve(input: PreWriteValveInput): PreWriteValveResult {
  const checks: PreWriteCheckResult[] = [];
  const assetCards = input.assetCards ?? [];
  const cardById = new Map(assetCards.map((c) => [c.id, c]));
  const episodes = input.episodeOutlines ?? [];
  const currentEpisode = episodes.find((e) => e.id === input.targetEpisodeId);
  const targetChapterNumber =
    input.targetChapterNumber ?? (currentEpisode ? currentEpisode.index + 1 : 1);

  const pushCheck = (entry: PreWriteCheckResult) => {
    checks.push(entry);
  };
  // ── 检查 1：基础设定（book_foundation）──
  pushCheck(evaluateTextModelConfiguredCheck(input));
  const brief = input.creativeBrief;
  const hasCorePremise = hasText(brief?.rawRequirement) || hasText(input.worldSetting?.premise);
  const hasGenre = hasText(brief?.genre) || (brief?.genre_tags?.length ?? 0) > 0;
  const hasToneOrTheme =
    hasText(brief?.tone) ||
    hasText(brief?.theme) ||
    hasText(brief?.core_selling_point) ||
    hasText(input.worldSetting?.premise);
  const briefReady = Boolean(brief) && hasCorePremise && hasGenre && hasToneOrTheme;
  pushCheck({
    domain: 'book_foundation',
    checkId: 'foundation.creative_brief_core',
    passed: briefReady,
    ...(briefReady
      ? {}
      : {
          remediationTrack: 'requires_author_input',
          authorQuestionHint:
            '请先明确本书的核心前提（rawRequirement）、题材方向（genre/genre_tags）与基调/卖点。',
        }),
    summaryZh: briefReady
      ? '基础创作简介的核心前提、题材与基调已就绪。'
      : '创作简介缺少核心前提、题材或基调，需要你确认补齐后再开写。',
    suggestedTools: briefReady ? [] : ['ask_author', 'creative_brief_update'],
  });

  const characterCards = assetCards.filter((c) => c.type === 'character');
  const hasAnyCharacter = characterCards.length > 0;
  const usesCharacterTiers = characterCards.some((c) =>
    Boolean((c as StructuralCharacterCard).characterTier),
  );
  const hasProtagonist = input.protagonistCardId
    ? Boolean(cardById.get(input.protagonistCardId)?.type === 'character')
    : hasAnyCharacter &&
      (!usesCharacterTiers ||
        characterCards.some((c) => isProtagonistCard(c) || c.tier === 'core'));

  pushCheck({
    domain: 'book_foundation',
    checkId: 'foundation.protagonist_card',
    passed: hasProtagonist,
    ...(hasProtagonist
      ? {}
      : {
          remediationTrack: 'requires_author_input',
          authorQuestionHint: hasAnyCharacter
            ? '当前仅有次要角色卡，请与作者共建或升格核心 S 级主角卡。'
            : '项目尚无任何人物设定卡，请调用 character-architect 与作者共创主角卡。',
        }),
    summaryZh: hasProtagonist ? '主角设定卡已就绪。' : '缺少主角设定卡（核心人物），补齐后再开写。',
    suggestedTools: hasProtagonist
      ? []
      : ['character_architect', 'ask_author', 'asset_cards_update'],
  });

  const writingRulesReady =
    input.writingRulesInitialized === true ||
    (input.writingRulesInitialized !== false &&
      input.writingRules !== undefined &&
      input.writingRules !== null);
  pushCheck({
    domain: 'book_foundation',
    checkId: 'foundation.writing_rules_initialized',
    passed: writingRulesReady,
    ...(writingRulesReady ? {} : { remediationTrack: 'auto_remediable_by_leader' }),
    summaryZh: writingRulesReady
      ? '项目写作规则（writing-rules.json）已初始化。'
      : '项目写作规则尚未初始化，可由 Leader 根据题材调用 configure_writing_style_and_rules 初始化默认规则配置后重试。',
    suggestedTools: writingRulesReady ? [] : ['configure_writing_style_and_rules'],
  });
  const hasAnyExistingChapters =
    input.hasExistingChapters === true ||
    (input.priorDraftedChapters?.some((c) => c.hasProse) ?? false) ||
    input.previousChapterProseLanded === true;
  const requiresFirstChapterStyleGate =
    targetChapterNumber <= 1 ||
    input.hasExistingChapters === false ||
    (!hasAnyExistingChapters && input.priorDraftedChapters !== undefined);
  const resolvedWritingStyleEstablished =
    input.writingStyleEstablished !== undefined
      ? input.writingStyleEstablished
      : input.hasActiveStyleExemplars === true
        ? true
        : input.writingRules !== undefined && input.writingRules !== null
          ? isWritingStyleEstablished(
              input.writingRules as WritingRulesConfig,
              input.writingStyleMdText,
              input.hasActiveStyleExemplars,
            )
          : input.writingRulesInitialized === true
            ? true
            : Boolean(input.writingStyleMdText?.trim());
  const writingStyleGatePassed = !requiresFirstChapterStyleGate || resolvedWritingStyleEstablished;
  pushCheck({
    domain: 'book_foundation',
    checkId: 'foundation.writing_style_established',
    passed: writingStyleGatePassed,
    ...(writingStyleGatePassed
      ? {}
      : {
          remediationTrack: 'requires_author_input',
          authorQuestionHint:
            '首章开写前还没选定本书文风，可以二选一：① 上传喜欢的参考小说前往「材料 → 拆书」选择「仅提取文风范段」，提取 12–20 段原文范段供本书参考（只学文风、不影响本书剧情）；② 结合本书题材推荐 2–3 套内置风格（或直接说明自定义偏好），确认后调用 configure_writing_style_and_rules(applyBuiltInSuiteId=...) 保存再开写。',
          details: { hardBlock: true, requiresStyleConfirmation: true },
        }),
    summaryZh: writingStyleGatePassed
      ? resolvedWritingStyleEstablished
        ? '本书写作风格已确立，可以开始写作。'
        : '非首章续写（已有已写章节），跳过首章文风检查。'
      : '第 1 章（或尚无已有章节）开写前尚未确立本书文风，请先确认文风并调用 configure_writing_style_and_rules 保存后再开写。',
    suggestedTools: writingStyleGatePassed
      ? []
      : ['ask_author', 'configure_writing_style_and_rules'],
  });
  pushCheck(evaluateCharacterDesignSchoolCheck(input, requiresFirstChapterStyleGate));

  // ── 检查 2：多层剧情锚点（plot_hierarchy）──

  const outline = input.outlineV2;
  const outlineCoreReady =
    hasSubstantiveText(outline?.central_conflict) && hasSubstantiveText(outline?.main_goal);
  pushCheck({
    domain: 'plot_hierarchy',
    checkId: 'plot.outline_core',
    passed: outlineCoreReady,
    ...(outlineCoreReady
      ? {}
      : {
          remediationTrack: 'requires_author_input',
          authorQuestionHint:
            '即使采用骨架模式，总纲的核心冲突（central_conflict）与主线目标（main_goal）仍必须由作者确认。',
        }),
    summaryZh: outlineCoreReady
      ? '总纲核心冲突与主线目标已就绪。'
      : '总纲缺少核心冲突（central_conflict）或主线目标（main_goal）（骨架模式下仍需填写）。',
    suggestedTools: outlineCoreReady ? [] : ['ask_author', 'outline_update'],
  });

  const isSkeleton = input.outlineDepth === 'skeleton';
  if (isSkeleton) {
    pushCheck({
      domain: 'plot_hierarchy',
      checkId: 'plot.volume_phase_goal',
      passed: true,
      summaryZh: '当前为骨架大纲模式（skeleton）：豁免多分卷阶段细化校验。',
      suggestedTools: [],
    });
  } else {
    const phases = outline?.phases ?? [];
    const activePhase = currentEpisode?.phase_ref
      ? phases.find((p) => p.id === currentEpisode.phase_ref)
      : phases[0];
    let phaseReady = phases.length > 0;
    let phaseFailReason = '当前非骨架模式，总纲尚未建立分卷阶段（phases）。';
    if (phaseReady && currentEpisode?.phase_ref && !activePhase) {
      phaseReady = false;
      phaseFailReason = `当前集关联的分卷 '${currentEpisode.phase_ref}' 在总纲中不存在。`;
    } else if (phaseReady && phases.length > 1) {
      const missingGoalPhase = phases.find((p) => !hasText(p.goal));
      if (missingGoalPhase) {
        phaseReady = false;
        phaseFailReason = `多分卷模式下分卷「${missingGoalPhase.title}」缺少阶段目标（phase.goal）。`;
      }
    } else if (phaseReady && activePhase && !hasText(activePhase.goal)) {
      phaseReady = false;
      phaseFailReason = `当前分卷「${activePhase.title}」缺少阶段目标（phase.goal）。`;
    }
    pushCheck({
      domain: 'plot_hierarchy',
      checkId: 'plot.volume_phase_goal',
      passed: phaseReady,
      ...(phaseReady
        ? {}
        : {
            remediationTrack: 'requires_author_input',
            authorQuestionHint: '请与作者对齐分卷目标（phase.goal）或切换为骨架大纲模式。',
          }),
      summaryZh: phaseReady ? '分卷阶段目标已就绪。' : phaseFailReason,
      suggestedTools: phaseReady ? [] : ['ask_author', 'outline_update'],
    });
  }

  const episodeSubstantive = Boolean(
    currentEpisode &&
      (hasSubstantiveText(currentEpisode.core_event) ||
        hasSubstantiveText(currentEpisode.summary) ||
        hasSubstantiveText(currentEpisode.purpose)),
  );
  pushCheck({
    domain: 'plot_hierarchy',
    checkId: 'plot.current_episode_substantive',
    passed: episodeSubstantive,
    ...(episodeSubstantive
      ? {}
      : {
          remediationTrack: 'requires_author_input',
          authorQuestionHint: currentEpisode
            ? `第 ${targetChapterNumber} 集「${currentEpisode.title}」只有空壳标题，请与作者敲定本集实质剧情节拍（core_event/summary/purpose）。`
            : `目标集 '${input.targetEpisodeId}' 尚未在集纲中建立，请先与作者排定本集节拍。`,
        }),
    summaryZh: episodeSubstantive
      ? `当前集「${currentEpisode!.title}」具备实质剧情节拍。`
      : '当前集不存在或缺少实质剧情节拍（core_event / summary / purpose），骨架模式下仍强制必齐。',
    suggestedTools: episodeSubstantive ? [] : ['ask_author', 'episode_outlines_update'],
  });

  const episodeScenes = (input.sceneGraph?.nodes ?? []).filter((n) =>
    isSceneInEpisode(n, input.targetEpisodeId),
  );
  const hasEpisodeScenes = episodeScenes.length > 0;
  const allowNoSceneDegradation =
    input.outlineDepth === 'skeleton' || input.skipReadinessValve === true;
  const episodeScenesPassed = hasEpisodeScenes || allowNoSceneDegradation;
  pushCheck({
    domain: 'plot_hierarchy',
    checkId: 'plot.episode_scenes',
    passed: episodeScenesPassed,
    ...(episodeScenesPassed
      ? {}
      : {
          remediationTrack: episodeSubstantive
            ? 'auto_remediable_by_leader'
            : 'requires_author_input',
          ...(episodeSubstantive
            ? {}
            : { authorQuestionHint: '需先确立本集集纲节拍，再为本章拆排场景节点。' }),
        }),
    summaryZh: hasEpisodeScenes
      ? `本章已在 scene_graph 排出 ${episodeScenes.length} 个场节点。`
      : allowNoSceneDegradation
        ? `当前处于骨架/无分场降级模式（${input.outlineDepth === 'skeleton' ? "outlineDepth='skeleton'" : 'skipReadinessValve=true'}）：本章尚无持久化 scene_graph 场节点，放行开写但信息释放、伏笔场景锚点与 Atlas 空间绑定精度将降级。`
        : '本章在 scene_graph 中尚无匹配场节点，请先调用 scene_graph_update 为本集排场（或显式启用骨架降级模式）。',
    suggestedTools: episodeScenesPassed ? [] : ['scene_graph_update'],
    ...(!hasEpisodeScenes && allowNoSceneDegradation
      ? {
          details: {
            degradedWithoutSceneGraph: true,
            warning: true,
            degradationReason:
              input.outlineDepth === 'skeleton' ? 'skeleton' : 'skipReadinessValve',
          },
        }
      : {}),
  });

  const hasBrief = input.chapterBrief !== undefined;
  const briefGoalReady = hasBrief ? hasText(input.chapterBrief?.goal) : episodeSubstantive;
  const briefSummary = !briefGoalReady
    ? '缺少 ChapterBrief.goal（本章核心目标与落点），Leader 可在动笔前自动补齐并重检。'
    : hasBrief
      ? '写章战术简报（ChapterBrief.goal）已就绪。'
      : '当前集已具备实质目标/节拍（独立预检免填瞬态 ChapterBrief.goal）。';
  pushCheck({
    domain: 'plot_hierarchy',
    checkId: 'plot.chapter_brief_goal',
    passed: briefGoalReady,
    ...(briefGoalReady ? {} : { remediationTrack: 'auto_remediable_by_leader' }),
    summaryZh: briefSummary,
    suggestedTools: briefGoalReady ? [] : ['write_chapter'],
  });

  const outlineMirrorFresh = input.outlineMirrorStale !== true;
  pushCheck({
    domain: 'plot_hierarchy',
    checkId: 'plot.outline_mirror_fresh',
    passed: outlineMirrorFresh,
    ...(outlineMirrorFresh ? {} : { remediationTrack: 'auto_remediable_by_leader' }),
    summaryZh: outlineMirrorFresh
      ? '大纲镜鉴（outlineMirror）处于最新同步状态。'
      : '大纲镜鉴（outlineMirror）已过期，需同步集纲与分卷大纲后重检。',
    suggestedTools: outlineMirrorFresh ? [] : ['episode_outlines_update', 'outline_update'],
  });

  // ── 检查 3：实体、S/A 立体度与地图锚点（entity_character_atlas）──

  const episodeSceneIds = new Set(episodeScenes.map((s) => s.id));
  const danglingGaps = findSettingCoverageGaps(input.sceneGraph, assetCards).filter(
    (gap) => gap.kind === 'dangling_ref' && gap.sceneIds.some((sid) => episodeSceneIds.has(sid)),
  );
  const noDanglingRefs = danglingGaps.length === 0;
  pushCheck({
    domain: 'entity_character_atlas',
    checkId: 'entity.scene_dangling_refs',
    passed: noDanglingRefs,
    ...(noDanglingRefs ? {} : { remediationTrack: 'auto_remediable_by_leader' }),
    summaryZh: noDanglingRefs
      ? '本章场景引用的设定卡零悬空。'
      : `本章场景存在 ${danglingGaps.length} 处悬空设定卡引用（${danglingGaps.map((g) => g.ref).join('、')}）。`,
    suggestedTools: noDanglingRefs ? [] : ['asset_cards_update', 'scene_graph_update'],
    ...(noDanglingRefs ? {} : { details: { danglingRefs: danglingGaps.map((g) => g.ref) } }),
  });

  // 关键出场角色与 S/A 立体度核查
  const missingKeyChars: string[] = [];
  const checkCharExists = (cid: string) => {
    if (!cardById.has(cid) && !missingKeyChars.includes(cid)) missingKeyChars.push(cid);
  };
  for (const cid of input.povCharacterIds ?? []) checkCharExists(cid);
  for (const prog of currentEpisode?.character_progressions ?? [])
    checkCharExists(prog.characterId);

  const onStageCharIds = new Set<string>(input.povCharacterIds ?? []);
  for (const prog of currentEpisode?.character_progressions ?? [])
    onStageCharIds.add(prog.characterId);
  for (const sc of episodeScenes)
    for (const ref of sc.assetRefs ?? [])
      if (cardById.get(ref)?.type === 'character') onStageCharIds.add(ref);
  for (const card of characterCards)
    if (isProtagonistCard(card, input.protagonistCardId)) onStageCharIds.add(card.id);

  const providedCheckMap = new Map(
    (input.missingAnchorChecks ?? []).map((item) => [item.characterId, item]),
  );
  const incompleteCharacters: Array<{
    readonly characterId: string;
    readonly characterName?: string;
    readonly missingAnchors: string[];
  }> = [];
  const pushIncomplete = (characterId: string, missingAnchors: string[], explicitName?: string) => {
    const card = cardById.get(characterId);
    const characterName =
      explicitName?.trim() || (card?.type === 'character' ? card.name?.trim() : undefined);
    incompleteCharacters.push({
      characterId,
      ...(characterName ? { characterName } : {}),
      missingAnchors,
    });
  };
  for (const cid of onStageCharIds) {
    const provided = providedCheckMap.get(cid);
    if (provided) {
      if (provided.missingAnchors.length > 0)
        pushIncomplete(cid, [...provided.missingAnchors], provided.characterName);
      continue;
    }
    const card = cardById.get(cid);
    const missing =
      card?.type === 'character'
        ? inspectStructuralMissingAnchors(
            card as StructuralCharacterCard,
            isProtagonistCard(card, input.protagonistCardId),
            input.enforceSoulCraftCore !== false,
          )
        : [];
    if (missing.length > 0) pushIncomplete(cid, missing);
  }
  for (const extra of input.missingAnchorChecks ?? []) {
    if (!onStageCharIds.has(extra.characterId) && extra.missingAnchors.length > 0)
      pushIncomplete(extra.characterId, [...extra.missingAnchors], extra.characterName);
  }

  const saCharactersReady = missingKeyChars.length === 0 && incompleteCharacters.length === 0;
  pushCheck({
    domain: 'entity_character_atlas',
    checkId: 'entity.sa_character_completeness',
    passed: saCharactersReady,
    ...(saCharactersReady
      ? {}
      : {
          remediationTrack: 'requires_author_input',
          authorQuestionHint:
            '本章主角/POV/质变人物或 S/A 级关键角色立体锚点尚未补齐，请通过 character-architect 与作者确认建卡后再写。',
          details: { missingKeyChars, incompleteCharacters },
        }),
    summaryZh: saCharactersReady
      ? '本章关键角色与 S/A 级人物立体建构已齐全。'
      : [
          missingKeyChars.length > 0 ? `未建卡关键人物：${missingKeyChars.join('、')}` : '',
          incompleteCharacters.length > 0
            ? `S/A 级立体锚点残缺：${incompleteCharacters.map((c) => `${c.characterName || c.characterId}(缺 ${c.missingAnchors.join('/')})`).join('；')}`
            : '',
        ]
          .filter(Boolean)
          .join('；'),
    suggestedTools: saCharactersReady
      ? []
      : ['character_architect', 'ask_author', 'asset_cards_update'],
  });

  if (isAtlasActiveForBook(input)) {
    const activeLocIds = new Set<string>(input.episodeLocationIds ?? []);
    for (const sc of episodeScenes)
      for (const ref of sc.assetRefs ?? [])
        if (cardById.get(ref)?.type === 'location') activeLocIds.add(cardById.get(ref)!.id);
    const ws = input.atlasWorkspace;
    const boundIds = new Set<string>();
    for (const rawId of input.activeAtlasLocationIds ?? []) {
      const extracted = extractAtlasBindingTargetId(rawId, 'location');
      if (extracted) boundIds.add(extracted);
    }
    if (ws) {
      for (const obj of Object.values(ws.objects)) if (obj.locationId) boundIds.add(obj.locationId);
      for (const binding of Object.values(ws.bindings)) {
        if (binding.targetKind !== 'location') continue;
        const extracted = extractAtlasBindingTargetId(binding, 'location');
        if (extracted) boundIds.add(extracted);
      }
    }
    const workspaceInitialized = !ws || Object.keys(ws.objects).length > 0;
    const unboundLocations = [...activeLocIds].filter((lid) => !boundIds.has(lid));
    const atlasReady = workspaceInitialized && unboundLocations.length === 0;
    pushCheck({
      domain: 'entity_character_atlas',
      checkId: 'entity.atlas_spatial_anchors',
      passed: atlasReady,
      ...(atlasReady
        ? {}
        : {
            remediationTrack: 'auto_remediable_by_leader',
            details: { workspaceInitialized, unboundLocations },
          }),
      summaryZh: atlasReady
        ? '世界地图（Atlas）空间锚点与本章地点绑定已就绪。'
        : !workspaceInitialized
          ? '已启用世界地图但尚未初始化基础域与底图，需先执行 bootstrap_workspace。'
          : `本章出场地点尚未绑定至世界地图：${unboundLocations.join('、')}。`,
      suggestedTools: atlasReady ? [] : ['atlas_operation', 'atlas_edit'],
    });
  } else {
    pushCheck({
      domain: 'entity_character_atlas',
      checkId: 'entity.atlas_spatial_anchors',
      passed: true,
      summaryZh: '项目未启用世界地图，跳过空间锚点阻断。',
      suggestedTools: [],
    });
  }

  // ── 检查 4：世界与系统引擎同步（world_and_system_engine）──

  const { usesSystem, usesGoldenFinger } = detectBookUsesSystemPanel(input);
  if (!usesSystem && !usesGoldenFinger) {
    pushCheck({
      domain: 'world_and_system_engine',
      checkId: 'world.system_panel_ready',
      passed: true,
      summaryZh: '非系统/外挂驱动流派，跳过系统面板表就绪检查。',
      suggestedTools: [],
    });
  } else {
    const gfCards = assetCards.filter((c) => c.type === 'golden_finger');
    const tables = input.customSystemTables ?? [];
    const hasInitializedTable = tables.some(
      (t) => t.def.columns.length > 0 && (t.def.mode !== 'singleton_kv' || t.rowCount > 0),
    );
    const systemReady = usesSystem
      ? (gfCards.length > 0 || assetCards.some((c) => c.type === 'rule')) && hasInitializedTable
      : gfCards.length > 0;

    pushCheck({
      domain: 'world_and_system_engine',
      checkId: 'world.system_panel_ready',
      passed: systemReady,
      ...(systemReady
        ? {}
        : {
            remediationTrack: 'requires_author_input',
            authorQuestionHint: usesSystem
              ? '本书使用系统面板流，请先用 world-system-architect 与作者确认系统规则/自定义系统表结构与初值。'
              : '本书声明含金手指设定，请先补建对应的金手指设定卡及限制代价。',
          }),
      summaryZh: systemReady
        ? '金手指规则与自定义系统表初值已就绪。'
        : usesSystem
          ? '系统面板流尚缺已初始化的自定义系统表（含初值行）或金手指规则卡。'
          : '已声明金手指流派但尚无金手指设定卡（golden_finger）。',
      suggestedTools: systemReady
        ? []
        : usesSystem
          ? ['world_system_architect', 'ask_author', 'world_custom_table_update']
          : ['ask_author', 'asset_cards_update'],
    });
  }

  if (targetChapterNumber > 1) {
    const prevNum = targetChapterNumber - 1;
    const prevFromPrior = input.priorDraftedChapters?.find((c) => c.chapterNumber === prevNum);
    const prevLanded =
      input.previousChapterProseLanded === true || Boolean(prevFromPrior?.hasProse);
    const prevSkipped =
      input.previousChapterSkipped === true ||
      Boolean(input.explicitSkippedChapters?.includes(prevNum));
    const prevOk = prevLanded || prevSkipped;

    pushCheck({
      domain: 'world_and_system_engine',
      checkId: 'world.previous_chapter_landed',
      passed: prevOk,
      ...(prevOk
        ? {}
        : {
            remediationTrack: 'requires_author_input',
            authorQuestionHint: `准备写第 ${targetChapterNumber} 章，但第 ${prevNum} 章还没有正文且未登记跳过，请确认先写第 ${prevNum} 章还是明确跳过。`,
          }),
      summaryZh: prevOk
        ? prevLanded
          ? `前序第 ${prevNum} 章正文已保存。`
          : `前序第 ${prevNum} 章已明确登记跳过。`
        : `第 ${prevNum} 章还没有正文且未记录跳过，暂不能跳过它直接写第 ${targetChapterNumber} 章。`,
      suggestedTools: prevOk ? [] : ['ask_author'],
    });

    const stalePrior = (input.priorDraftedChapters ?? []).filter(
      (c) =>
        c.chapterNumber < targetChapterNumber &&
        c.hasProse &&
        (!c.hasFreshSummary || !c.hasFreshWorldExtraction),
    );
    const staleSummaryIds = input.staleSummaryEpisodeIds ?? [];
    const staleWorldIds = input.staleWorldExtractionEpisodeIds ?? [];
    const priorFresh =
      stalePrior.length === 0 && staleSummaryIds.length === 0 && staleWorldIds.length === 0;

    pushCheck({
      domain: 'world_and_system_engine',
      checkId: 'world.prior_chapters_derived_fresh',
      passed: priorFresh,
      ...(priorFresh
        ? {}
        : {
            remediationTrack: 'auto_remediable_by_leader',
            details: {
              staleChapters: stalePrior.map((c) => c.chapterNumber),
              staleSummaryIds,
              staleWorldIds,
            },
          }),
      summaryZh: priorFresh
        ? `前序 1..${prevNum} 章摘要与 5 轴世界提取均同步最新。`
        : `前序已写章节存在未提取或过期的章摘要/世界状态（章序：${[
            ...stalePrior.map((c) => `第${c.chapterNumber}章`),
            ...staleSummaryIds,
            ...staleWorldIds,
          ].join('、')}），需自动补提取后再写。`,
      suggestedTools: priorFresh ? [] : ['materialize_chapter_summary', 'backfill_world_state'],
    });
  } else {
    pushCheck({
      domain: 'world_and_system_engine',
      checkId: 'world.previous_chapter_landed',
      passed: true,
      summaryZh: '第 1 章冷启，无需前章正文校验。',
      suggestedTools: [],
    });
    pushCheck({
      domain: 'world_and_system_engine',
      checkId: 'world.prior_chapters_derived_fresh',
      passed: true,
      summaryZh: '第 1 章冷启，无前序章节派生缓存校验需求。',
      suggestedTools: [],
    });
  }

  // ── 检查 5：待确认事项清零（pending_author_decisions）──

  const openDecisions = collectRelevantDecisions(input.storyDecisions, {
    status: 'open',
    episodeId: input.targetEpisodeId,
  }).filter((d) => (d as StoryDecision & { blocking?: boolean }).blocking !== false);
  const decisionsClear = openDecisions.length === 0;
  pushCheck({
    domain: 'pending_author_decisions',
    checkId: 'decisions.open_story_decisions',
    passed: decisionsClear,
    ...(decisionsClear
      ? {}
      : {
          remediationTrack: 'requires_author_input',
          authorQuestionHint: `存在 ${openDecisions.length} 条影响本章的待定创作分歧，需要你逐条确认。`,
          details: { openDecisionIds: openDecisions.map((d) => d.id) },
        }),
    summaryZh: decisionsClear
      ? '无影响本章的未决创作决策（open story_decisions）。'
      : `存在 ${openDecisions.length} 条阻塞性未决创作决策：${openDecisions.map((d) => d.summary).join('；')}。`,
    suggestedTools: decisionsClear ? [] : ['story_decisions_update', 'ask_author'],
  });

  const pendingDrafts = (input.workbenchDrafts ?? []).filter((d) => {
    if (d.deleted || d.excluded) return false;
    if (d.status !== 'candidate' && d.status !== 'unverified') return false;
    const ep = d.targetEpisodeId ?? d.episodeId;
    return ep === input.targetEpisodeId;
  });
  const draftsClear = pendingDrafts.length === 0;
  pushCheck({
    domain: 'pending_author_decisions',
    checkId: 'decisions.pending_workbench_drafts',
    passed: draftsClear,
    ...(draftsClear
      ? {}
      : {
          remediationTrack: 'requires_author_input',
          authorQuestionHint: `工作台尚有针对本集的未确认/未核验方案草稿（${pendingDrafts.map((d) => d.title ?? d.id).join('、')}），请作者确认应用或废弃。`,
          details: { pendingDraftIds: pendingDrafts.map((d) => d.id) },
        }),
    summaryZh: draftsClear
      ? '无针对本章的挂起工作台方案草稿。'
      : `存在 ${pendingDrafts.length} 条针对本集的待确认工作台草稿：${pendingDrafts.map((d) => d.title ?? d.id).join('、')}。`,
    suggestedTools: draftsClear ? [] : ['ask_author', 'apply_workbench_draft'],
  });

  // ── 汇总结果与双轨路由 ──

  const failedChecks = checks.filter(
    (c): c is PreWriteFailedCheck => c.passed === false && c.remediationTrack !== undefined,
  );
  const autoRemediableChecks = failedChecks.filter(
    (c) => c.remediationTrack === 'auto_remediable_by_leader',
  );
  const authorInputChecks = failedChecks.filter(
    (c) => c.remediationTrack === 'requires_author_input',
  );
  const nextAction: PreWriteNextAction =
    failedChecks.length === 0
      ? 'PASS'
      : autoRemediableChecks.length > 0 && authorInputChecks.length > 0
        ? 'MIXED_REMEDIATE_AND_ASK'
        : autoRemediableChecks.length > 0
          ? 'AUTO_REMEDIATE_THEN_RETRY'
          : 'ASK_AUTHOR_ONLY';
  const inferredSettingsPresent =
    input.settingsPresent ??
    (assetCards.length > 0 ||
      hasText(input.worldSetting?.premise) ||
      hasText(brief?.rawRequirement));
  const legacyReadiness: BriefReadiness = computeReadiness(
    input.chapterBrief ?? {},
    input.sceneGraph,
    input.targetEpisodeId,
    inferredSettingsPresent,
  );
  const summaryZh =
    failedChecks.length === 0
      ? !hasEpisodeScenes && allowNoSceneDegradation
        ? `开写前检查通过（第 ${targetChapterNumber} 章；当前处于骨架/无分场模式），可以开始写作。`
        : `开写前检查通过（第 ${targetChapterNumber} 章），可以开始写作。`
      : `开写前还有 ${failedChecks.length} 项未就绪（可自动补齐 ${autoRemediableChecks.length} 项，需要你确认 ${authorInputChecks.length} 项）。`;
  return {
    passed: failedChecks.length === 0,
    nextAction,
    checks,
    failedChecks,
    autoRemediableChecks,
    authorInputChecks,
    legacyReadiness,
    summaryZh,
  };
}
