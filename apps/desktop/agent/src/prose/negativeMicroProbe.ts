/**
 * Wave 19A + 19B: L2 Evidence-Chain Negative Micro-Probe & Two-Stage Non-Judgmental
 * Light-Source Projection Lens (`prose/negativeMicroProbe.ts`)
 *
 * 7 selectable probes: adjective_strip_survival, voice_mask_distinction, line_level_defects,
 * dramatic_polarity_balance, voice_convergence_guard, thickness_center_shift, performability_camera_distance.
 * Two-Stage Lens: Stage 1 objective 4-axis projection -> Stage 2 intent fitness (protects popular_clarity & steady_cool).
 */

import {
  normalizeCreativePhilosophyArchetypes,
  PHILOSOPHY_SHORT_LABELS,
  type CanonicalCreativePhilosophyArchetype,
} from '@closure/shared-contracts';
import {
  detectPseudoTransitionFormulas,
  splitNumberedParagraphs,
  type LiteraryStylometricsReport,
} from '../lint/aiSlopSixDimDetector';
import {
  alignExcerptToCompleteRhythmUnit,
  computeScreenwritingProseScales,
  hasConcretePhysicalAction,
  type AlignedRhythmUnitExcerpt,
  type LightSourceDistribution,
  type LightSourceIntensity,
  type LightSourceParagraphEndingTendency,
  type LightSourcePrimaryOrientation,
  type LightSourceProjectionProfile,
  type ScreenwritingProseScalesReport,
} from '../lint/screenwritingProseScales';
import { normalizeCreativeJsonEnvelope } from '../nodes/safeJsonRepair';
import {
  detectProseLanguage,
  formatCalibrationAnchorsPromptBlock,
} from './proseCalibrationAnchors';
import {
  PROSE_MICRO_PROBE_IDS,
  type AuthorProseIntentContext,
  type EpCraftDeterministicProbesReport,
  type FlatPoliteExchangeReport,
  type FlatPoliteExchangeSpan,
  type JudgeModelCandidate,
  type PerformabilityCameraDistanceProbeResult,
  type PrimaryProseRuler,
  type ProseDefectKind,
  type ProseEvidenceItem,
  type ProseIntentFitnessAssessment,
  type ProseIntentFitnessVerdict,
  type ProseJudgeLlmRunner,
  type ProseLanguage,
  type ProseMicroProbeId,
  type ProseMicroProbeReport,
  type ThicknessCenterShiftProbeResult,
  type UnprimedEmotionFloodHit,
  type UnprimedEmotionFloodReport,
} from './types';

export { detectPseudoTransitionFormulas };
export const DEFAULT_MICRO_PROBE_IDS: readonly ProseMicroProbeId[] = PROSE_MICRO_PROBE_IDS;

const KNOWN_DEFECT_KINDS = new Set<ProseDefectKind>([
  'purple_prose',
  'dead_metaphor',
  'summary_ending',
  'abstract_emotion_telling',
  'flat_cadence',
  'voice_convergence',
  'dry_screenplay',
  'ai_cliche',
  'cross_chapter_repetition',
  'pov_pullback',
  'thickness_center_hijack',
  'dialogue_description_tug',
  'static_exposition_stall',
  'flat_polite_exchange',
  'unprimed_emotion_flood',
  'pseudo_transition_formula',
]);

const DIALOGUE_TURN_QUOTE_RE = /“[^”\n]{2,}”|「[^」\n]{2,}」|『[^』\n]{2,}』|"[^"\n]{2,}"/;
const DIALOGUE_TENSION_SUBTEXT_RE =
  /(?:滚|闭嘴|少废话|胡说|撒谎|骗|休想|凭什么|别装|少来|威胁|质问|冷笑|嗤笑|打断|抢白|反讽|试探|别动|住手|放开|疯了|找死|算账|露馅|破绽|筹码|底牌|赌|逼|哼|呸|呵|怎么可能|你敢|少给我|放屁|扯淡|免谈|不行|拒绝|条件|后果|证据|否则|别想|凭据|代价)|\b(?:shut up|liar|nonsense|dare you|bluff|threat|snap|interrupt|snarl|scoff|refuse|proof|consequence|condition|otherwise)\b/i;
const DIALOGUE_ACTION_STAGING_RE =
  /(?:推开|拍桌|摔|砸|按住|摁住|拔出|抽出|扣住|踢开|起身|转身|抓起|攥紧|捏紧|盯住|瞪着|冷冷|猛地|一把|顺手|故意|翻倒|碎裂|咔哒|哐当|砰)|\b(?:slammed|grabbed|pushed|stood|turned|snatched|stared|cracked|kicked)\b/i;
const POLITE_QA_INFO_CUE_RE =
  /(?:请问|你好|您好|谢谢|感谢|明白|好的|是的|原来如此|没关系|不客气|请说|可以吗|怎么回事|为什么|告诉我|介绍一下|是这样的|其实|因为|所以|按照规定|据我所知|也就是说|没错|确实如此|辛苦了|请便|请进|请坐|多谢|劳烦|打扰了|明白了|知道了|没问题)|\b(?:excuse me|thank you|please tell|i see|of course|certainly|actually|according to|you see|no problem)\b/i;

const EP19_REWRITE_HINT =
  'EP19 表演动机补救：打破礼貌问答过场，择一注入 4 类表演策源——微机械降神（突发小意外）、角色策源（搞事/抢话/唱反调）、情节反转反差（各自怀鬼胎答非所问）或环境规则试错（借道具走位与打断制造摩擦），且须服从故事动机。';

/**
 * EP19 0-LLM probe: detects consecutive multi-turn dialogue exchanges (`>= 4` turns)
 * lacking conflict/tension/action/interruption/subtext/performance-motivation markers
 * (polite Q&A info-dump ping-pong), distinct from `staticExpositionStallRatio`.
 */
export function detectFlatPoliteExchanges(text: string): FlatPoliteExchangeReport {
  const paragraphs = splitNumberedParagraphs(text);
  const exchanges: FlatPoliteExchangeSpan[] = [];
  const flaggedPids = new Set<string>();

  type TurnInfo = {
    paragraphId: string;
    text: string;
    hasTension: boolean;
    hasAction: boolean;
    hasInterruption: boolean;
    hasPoliteQa: boolean;
  };
  const flushRun = (run: TurnInfo[]) => {
    if (run.length < 4) return;
    let tensionTurns = 0;
    let actionTurns = 0;
    let interruptionTurns = 0;
    let politeQaTurns = 0;
    for (const t of run) {
      if (t.hasTension) tensionTurns += 1;
      if (t.hasAction) actionTurns += 1;
      if (t.hasInterruption) interruptionTurns += 1;
      if (t.hasPoliteQa) politeQaTurns += 1;
    }
    const maxAllowedFriction = Math.floor(run.length / 5);
    const avgTurnChars = run.reduce((sum, t) => sum + t.text.length, 0) / run.length;
    const isFlat =
      tensionTurns <= maxAllowedFriction &&
      actionTurns <= 1 &&
      interruptionTurns === 0 &&
      (politeQaTurns >= 2 || (politeQaTurns >= 1 && avgTurnChars >= 18));
    if (!isFlat) return;

    const pids = run.map((t) => t.paragraphId);
    for (const id of pids) flaggedPids.add(id);
    const sample = run
      .slice(0, 2)
      .map((t) => t.text.trim())
      .join(' / ')
      .slice(0, 90);
    exchanges.push({
      paragraphIds: pids,
      turnCount: run.length,
      sample,
      rewriteHint: EP19_REWRITE_HINT,
    });
  };

  let currentRun: TurnInfo[] = [];
  for (const para of paragraphs) {
    const trimmed = para.text.trim();
    if (DIALOGUE_TURN_QUOTE_RE.test(trimmed)) {
      currentRun.push({
        paragraphId: para.paragraphId,
        text: trimmed,
        hasTension: DIALOGUE_TENSION_SUBTEXT_RE.test(trimmed),
        hasAction: DIALOGUE_ACTION_STAGING_RE.test(trimmed),
        hasInterruption: /——|--|[！!]|……/.test(trimmed),
        hasPoliteQa: POLITE_QA_INFO_CUE_RE.test(trimmed),
      });
    } else {
      flushRun(currentRun);
      currentRun = [];
    }
  }
  flushRun(currentRun);

  return {
    detected: exchanges.length > 0,
    exchanges,
    paragraphIds: [...flaggedPids],
  };
}

const HIGH_INTENSITY_EMOTION_FLOOD_RE =
  /(?:倾国倾城|绝世无双|美得不可方物|美得惊心动魄|绝美|妖娆|魅惑|娇艳欲滴|摄人心魄|勾魂摄魄|风情万种|明艳不可方物|颠倒众生|倾城绝色|暧昧|撩人|缠绵|酥麻|滚烫|迷离|销魂|春色撩人|痛彻心扉|肝肠寸断|撕心裂肺|悲痛欲绝|心如刀绞|万箭穿心|热泪盈眶|泪如雨下|哀莫大于心死|深情款款|爱得死去活来|刻骨铭心|柔情似水|柔肠百转|心潮澎湃|热血沸腾|激动万分|狂喜|极度悲伤|无比痛苦|深深的爱意|浓烈的情感|满腔爱意|满心欢喜|令人窒息的(?:美丽|温柔|痛苦|悲伤|绝望|爱意)|极致的(?:美丽|诱惑|温柔|痛苦|悲伤|深情|暧昧)|无比(?:动人|绝美|娇艳|凄美|悲痛|甜蜜|炽热|深情))|\b(?:breathtakingly beautiful|overwhelming (?:passion|grief|agony|desire)|heart-wrenching|soul-crushing|ethereal beauty|intoxicating allure|drowning in sorrow)\b/gi;

const CONTRAST_PRIMING_BASELINE_RE =
  /(?:平庸|普通|粗糙|灰暗|冷硬|克制|冰冷|冷漠|寡言|枯燥|琐碎|寻常|廉价|破旧|发黄|生锈|油烟|灰尘|算账|干活|擦桌|扫地|一言不发|面无表情|淡然|冷淡|木讷|呆板|简陋|朴素|素净|寒酸|狼狈|沉默|平常|往常|素来|平时|丑|破碗|粗茶|冷面|禁欲|规矩|死板|乏味|单调)|\b(?:plain|ordinary|dull|cold|restrained|mundane|rusty|worn|silent|expressionless|austere|rigid)\b/i;

const SENSORY_CONCRETE_GROUNDING_RE =
  /(?:雨|雾|霜|雪|风|香灰|灵堂|炉火|青铜炉|烛|灯|木门|窗|石阶|青石|茶|血|泥|尘|钟声|脚步|木箱|铜锁|铁门|桌沿|账册|纸页|烟盒)|\b(?:rain|fog|incense|candle|lamp|door|window|stone|steps|tea|blood|dust|bell|footsteps)\b/i;

const EP20_FLOOD_REWRITE_HINT =
  'EP20「以垫为主」+ 四类字面布局改法：先在前文垫入平庸/粗糙/冷淡/日常基线反差，再以「多多益善 / 万里挑一 / 对立平分 / 数三」择一重构，保留作者原有词汇品味而非堆叠直给浓烈词。';

function hasContrastOrSensoryPriming(segment: string): boolean {
  return (
    CONTRAST_PRIMING_BASELINE_RE.test(segment) ||
    DIALOGUE_ACTION_STAGING_RE.test(segment) ||
    hasConcretePhysicalAction(segment) ||
    SENSORY_CONCRETE_GROUNDING_RE.test(segment)
  );
}

/**
 * EP20 0-LLM probe: detects paragraphs saturated with direct high-intensity emotion,
 * beauty, flirtation, or grief modifiers with ZERO preceding contrast/baseline priming.
 */
export function detectUnprimedEmotionFlood(text: string): UnprimedEmotionFloodReport {
  const paragraphs = splitNumberedParagraphs(text);
  const hits: UnprimedEmotionFloodHit[] = [];
  const paragraphIds: string[] = [];

  const paraFloodTerms = paragraphs.map((p) => {
    const matches = p.text.match(HIGH_INTENSITY_EMOTION_FLOOD_RE) ?? [];
    return [...new Set(matches.map((m) => m.trim()).filter(Boolean))];
  });

  for (let i = 0; i < paragraphs.length; i += 1) {
    const para = paragraphs[i]!;
    const terms = paraFloodTerms[i]!;
    const rawCount = (para.text.match(HIGH_INTENSITY_EMOTION_FLOOD_RE) ?? []).length;
    const visLen = Math.max(1, para.text.replace(/\s+/g, '').length);
    const isSaturated = rawCount >= 3 || (rawCount >= 2 && rawCount / (visLen / 60) >= 1.8);
    if (!isSaturated) continue;

    // Check preceding 1-2 paragraphs for mundane/contrast/restrained/concrete-sensory baseline priming
    let hasPrecedingPriming = false;
    for (let j = Math.max(0, i - 2); j < i; j += 1) {
      const prev = paragraphs[j]!;
      const prevFloodCount = (prev.text.match(HIGH_INTENSITY_EMOTION_FLOOD_RE) ?? []).length;
      if (prevFloodCount === 0 && hasContrastOrSensoryPriming(prev.text)) {
        hasPrecedingPriming = true;
        break;
      }
    }
    // Also check if the paragraph itself primes contrast/action/sensory detail BEFORE its first flood term
    if (!hasPrecedingPriming) {
      const firstMatch = new RegExp(HIGH_INTENSITY_EMOTION_FLOOD_RE.source, 'i').exec(para.text);
      if (firstMatch && firstMatch.index >= 14) {
        const prefix = para.text.slice(0, firstMatch.index);
        if (hasContrastOrSensoryPriming(prefix)) hasPrecedingPriming = true;
      }
    }

    if (!hasPrecedingPriming) {
      hits.push({
        paragraphId: para.paragraphId,
        matchedTerms: terms.slice(0, 6),
        rewriteHint: EP20_FLOOD_REWRITE_HINT,
      });
      paragraphIds.push(para.paragraphId);
    }
  }

  return { detected: hits.length > 0, hits, paragraphIds };
}

/** Run all three Wave 21A deterministic 0-LLM EP19/EP20/EP22 craft probes in one call. */
export function scanEpCraftProbes(text: string): EpCraftDeterministicProbesReport {
  return {
    flatPoliteExchange: detectFlatPoliteExchanges(text),
    unprimedEmotionFlood: detectUnprimedEmotionFlood(text),
    pseudoTransitionFormula: detectPseudoTransitionFormulas(text),
  };
}

const clamp = (v: number, min: number, max: number): number =>
  Number.isFinite(v) ? Math.max(min, Math.min(max, v)) : min;

function asStringList(raw: unknown, max = 8): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
    .map((s) => s.trim())
    .slice(0, max);
}

function buildGenericScaleHints(scales?: ScreenwritingProseScalesReport): string[] {
  if (!scales) return [];
  const hints: string[] = [];
  if (scales.povPronounPullbackRate >= 0.45)
    hints.push(
      `主观段人称回弹率 ${Math.round(scales.povPronounPullbackRate * 100)}%（拉远镜头风险）`,
    );
  if (scales.dialogueDescriptionTugCount >= 2)
    hints.push(`近景对话↔远景描写微粒拉扯 ${scales.dialogueDescriptionTugCount} 处`);
  if (scales.staticExpositionStallRatio >= 0.4)
    hints.push(`故事静止态解释占比 ${Math.round(scales.staticExpositionStallRatio * 100)}%`);
  if (scales.uniformCadenceWarning)
    hints.push(`三元表达近 1:1:1 匀速分布（均匀度 ${scales.triadUniformityScore}）`);
  if (scales.dialogueDescClusterProfile?.pattern === 'ping_pong')
    hints.push(`对话/描写呈 1:1 单行乒乓交替（聚集度 ${scales.dialogueDescClusterScore}）`);
  if (scales.emotionalPunctuationDensity?.alert)
    hints.push(scales.emotionalPunctuationDensity.note ?? '情绪标点密度偏高');
  return hints;
}

function resolvePhilosophyLensProtection(
  activeLens: readonly CanonicalCreativePhilosophyArchetype[],
  profile: LightSourceProjectionProfile,
): { protected: boolean; reason?: string; notes: string[] } {
  if (activeLens.length === 0) return { protected: false, notes: [] };
  const notes: string[] = [];
  const reasons: string[] = [];
  if (activeLens.includes('plot_drive')) {
    notes.push(
      '当前段位包含「剧情流（plot_drive）」：以信息差与逻辑因果驱动，不以情绪流高燃外放标尺误罚。',
    );
    if (profile.primaryOrientation === 'information' || profile.intensity === 'restrained') {
      reasons.push(
        '剧情流（plot_drive）：冷静铺陈与信息差推导属正当叙事引擎，免受情绪流高燃标尺误罚',
      );
    }
  }
  if (activeLens.includes('setting_collision')) {
    notes.push(
      '当前段位包含「设定流（setting_collision）」：允许异质规则碰撞与环境推演，不以纯情绪流标尺误罚。',
    );
    if (profile.primaryOrientation === 'information' || profile.primaryOrientation === 'mixed') {
      reasons.push(
        '设定流（setting_collision）：规则推演与多极碰撞探索属正当手法，免受情绪流标尺误罚',
      );
    }
  }
  if (activeLens.includes('theme_academy')) {
    notes.push(
      '当前段位包含「学院派立意流（theme_academy）」：恪守「意短情长」与留白定势，严禁拿文学批评套路或强情绪爽文标尺苛责。',
    );
    if (profile.intensity === 'restrained' || profile.paragraphEndingTendency === 'interior') {
      reasons.push(
        '学院派立意流（theme_academy）：克制留白与内收余韵属正当审美定势，免受情绪流强冲标尺误罚',
      );
    }
  }
  if (reasons.length > 0) {
    return { protected: true, reason: `${reasons.join('；')}。`, notes };
  }
  return { protected: false, notes };
}

/**
 * Deterministic Stage 2 evaluator for the Two-Stage Non-Judgmental Light-Source Projection Lens.
 * Explicitly prevents false penalties on `popular_clarity` webnovel prose, intentional `steady_cool` pacing,
 * and non-emotion-drive active philosophy lenses (`plot_drive` / `setting_collision` / `theme_academy`).
 */
export function evaluateProseLightSourceIntentFitness(
  profile: LightSourceProjectionProfile,
  authorIntent?: AuthorProseIntentContext,
  scales?: ScreenwritingProseScalesReport,
): ProseIntentFitnessAssessment {
  const declaredLight = authorIntent?.expressionLight ?? null;
  const declaredRulers: PrimaryProseRuler[] = [...(authorIntent?.primaryRulers ?? [])];
  const activeLens = normalizeCreativePhilosophyArchetypes(authorIntent?.activePhilosophyLens);
  const lensProtection = resolvePhilosophyLensProtection(activeLens, profile);
  const axisAlignmentNotes: string[] = [...lensProtection.notes];
  const surgicalEntryPoints: string[] = [];
  let protectedFromFalsePenalty = lensProtection.protected;
  let protectionReason: string | undefined = lensProtection.reason;

  if (!declaredLight) {
    return {
      declaredLight: null,
      declaredRulers,
      verdict: activeLens.length > 0 && protectedFromFalsePenalty ? 'aligned' : 'uncalibrated',
      protectedFromFalsePenalty,
      ...(protectionReason ? { protectionReason } : {}),
      axisAlignmentNotes:
        axisAlignmentNotes.length > 0 ? axisAlignmentNotes : [profile.projectedImpression],
      surgicalEntryPoints: buildGenericScaleHints(scales),
      summary:
        activeLens.length > 0 && protectedFromFalsePenalty
          ? `未声明表达光源，但当前段位创作观透镜（${activeLens.map((a) => PHILOSOPHY_SHORT_LABELS[a]).join('+')}）已触发防误罚保护。`
          : '尚未申报本书表达光源，以上仅为 Stage 1 客观投射画像（不作好坏定调），建议由作者确认是否吻合意图。',
    };
  }

  let driftCount = 0;
  if (declaredLight === 'popular_clarity') {
    if (profile.primaryOrientation === 'information' || profile.primaryOrientation === 'mixed') {
      protectedFromFalsePenalty = true;
      protectionReason =
        '作者已声明「通俗讲清楚（popular_clarity）」表达光源：清晰直白的信息导向与熟悉词库属正当服务策略，免受纯文学晦涩标尺误罚。';
      axisAlignmentNotes.push('信息/叙事导向契合「通俗讲清楚」起点，直白流畅不是缺陷。');
    } else if (profile.primaryOrientation === 'dramatic_performance') {
      axisAlignmentNotes.push('演剧感较强，与通俗快节奏兼容良好。');
    }
    if (
      scales &&
      scales.staticExpositionStallRatio >= 0.45 &&
      scales.longestStaticRunChars >= 140
    ) {
      driftCount += 1;
      surgicalEntryPoints.push(
        `连续静态解释过长（占比 ${Math.round(scales.staticExpositionStallRatio * 100)}%），建议保留通俗清晰度同时穿插动作或对话推进。`,
      );
    }
  } else if (declaredLight === 'steady_cool') {
    if (
      profile.intensity === 'restrained' ||
      profile.distribution === 'uniform' ||
      profile.paragraphEndingTendency === 'interior'
    ) {
      protectedFromFalsePenalty = true;
      protectionReason =
        '作者已声明「冷静克制 / 疏离控速（steady_cool）」表达光源：克制用词、匀速铺陈或内心收束属刻意疏离风格，免受高燃爽文标尺误罚。';
      axisAlignmentNotes.push('克制力度与平稳分布契合「冷静疏离」意图，保留原冷峻质感。');
    } else if (profile.intensity === 'surging') {
      driftCount += 1;
      surgicalEntryPoints.push(
        '当前用词偏汹涌外放，与声明的「冷静克制」光源存在张力冲突，可收敛感叹词与激烈动词。',
      );
    }
  } else if (declaredLight === 'dramatic_immersion') {
    if (
      profile.primaryOrientation === 'dramatic_performance' ||
      profile.distribution === 'dialogue_heavy' ||
      profile.distribution === 'action_heavy'
    ) {
      axisAlignmentNotes.push('高临场动作/对白导向契合「演剧沉浸」表达光源。');
    } else if (profile.primaryOrientation === 'information' && !lensProtection.protected) {
      driftCount += 2;
      surgicalEntryPoints.push(
        '当前投射偏静态信息说明，偏离「演剧沉浸」意图——建议把说明文改写为冲突台词或物理动作演出。',
      );
    }
    if (scales && scales.dialogueDescriptionTugCount >= 2) {
      driftCount += 1;
      surgicalEntryPoints.push(
        `检测到 ${scales.dialogueDescriptionTugCount} 处近景对话与远景描写微粒拉扯，建议集中对话连击并将比喻对话化。`,
      );
    }
  } else if (declaredLight === 'literary_resonance') {
    if (profile.intensity === 'surging' && profile.primaryOrientation === 'information') {
      driftCount += 1;
      surgicalEntryPoints.push('偏高声强解释口吻，建议收束直白说明，留出受限 POV 感官余韵。');
    } else {
      axisAlignmentNotes.push('当前投射与「文学余韵」方向兼容，重点核验厚度是否夺走表象重心。');
    }
  } else {
    axisAlignmentNotes.push(`自定义表达光源：${profile.projectedImpression}`);
  }

  if (
    scales &&
    scales.povPronounPullbackRate >= 0.45 &&
    (declaredRulers.includes('staging_distance') ||
      declaredRulers.includes('space_camera') ||
      declaredLight === 'dramatic_immersion')
  ) {
    driftCount += 1;
    surgicalEntryPoints.push(
      `主观代入段人称/人名回弹率 ${Math.round(scales.povPronounPullbackRate * 100)}%，建议改用零主语主观跟拍避免拉远镜头。`,
    );
  }
  if (
    scales &&
    scales.uniformCadenceWarning &&
    !protectedFromFalsePenalty &&
    declaredRulers.includes('pacing_speed')
  ) {
    driftCount += 1;
    surgicalEntryPoints.push(
      `对话/描写/内心呈近 1:1:1 机械均分（均匀度 ${scales.triadUniformityScore}），建议按场次重心拉开疏密反差。`,
    );
  }

  const verdict: ProseIntentFitnessVerdict =
    driftCount === 0 ? 'aligned' : driftCount === 1 ? 'partial_drift' : 'misaligned';
  return {
    declaredLight,
    declaredRulers,
    verdict,
    protectedFromFalsePenalty,
    ...(protectionReason ? { protectionReason } : {}),
    axisAlignmentNotes:
      axisAlignmentNotes.length > 0 ? axisAlignmentNotes : [profile.projectedImpression],
    surgicalEntryPoints,
    summary:
      verdict === 'aligned'
        ? protectedFromFalsePenalty
          ? `与作者声明的表达光源（${declaredLight}）高度一致，已触发防误罚保护。`
          : `与作者声明的表达光源（${declaredLight}）吻合，可保持当前写感。`
        : `与声明的表达光源（${declaredLight}）存在 ${surgicalEntryPoints.length} 处可外科校准的偏移点。`,
  };
}

export function buildNegativeMicroProbePrompt(input: {
  text: string;
  language?: ProseLanguage;
  styleCardContext?: string;
  voiceConvergenceHint?: string | null;
  l1Stylometrics?: LiteraryStylometricsReport;
  selectedProbes?: readonly ProseMicroProbeId[];
  authorIntent?: AuthorProseIntentContext;
  excerptRange?: { startOffset: number; endOffset: number; maxChars?: number };
}): { system: string; user: string; alignedExcerptWindow?: AlignedRhythmUnitExcerpt } {
  const alignedExcerptWindow = input.excerptRange
    ? alignExcerptToCompleteRhythmUnit(
        input.text,
        input.excerptRange.startOffset,
        input.excerptRange.endOffset,
        input.excerptRange.maxChars,
      )
    : undefined;
  const effectiveText = alignedExcerptWindow ? alignedExcerptWindow.excerpt : input.text;
  const language = input.language ?? detectProseLanguage(effectiveText);
  const enabledProbes = input.selectedProbes?.length
    ? [...input.selectedProbes]
    : [...DEFAULT_MICRO_PROBE_IDS];
  const probeSet = new Set<ProseMicroProbeId>(enabledProbes);
  const numbered = splitNumberedParagraphs(effectiveText)
    .map((p) => `[${p.paragraphId}] ${p.text}`)
    .join('\n');
  const needsSteadyCoolRecompute =
    input.authorIntent?.expressionLight === 'steady_cool' &&
    input.l1Stylometrics?.screenwritingScales.emotionalPunctuationDensity?.restrainedStyleExempt !==
      true;
  const scales =
    (!alignedExcerptWindow &&
      !needsSteadyCoolRecompute &&
      input.l1Stylometrics?.screenwritingScales) ||
    computeScreenwritingProseScales(effectiveText, {
      language,
      expressionLight: input.authorIntent?.expressionLight,
    });
  const stage2Preview = evaluateProseLightSourceIntentFitness(
    scales.lightSourceProfile,
    input.authorIntent,
    scales,
  );
  const epProbes = scanEpCraftProbes(effectiveText);
  const activeLens = normalizeCreativePhilosophyArchetypes(
    input.authorIntent?.activePhilosophyLens,
  );

  const extraProbeInstructions =
    language === 'en'
      ? [
          ...(probeSet.has('thickness_center_shift')
            ? [
                '6) thicknessCenterShift: 4-tier semantic thickness (1..4), centerHijackDetected, sixColorGroupingClarity (clear|mixed|fragmented), zero-rewrite regroupingSuggestions.',
              ]
            : []),
          ...(probeSet.has('performability_camera_distance')
            ? [
                '7) performabilityCameraDistance: directorPerformability (high|moderate|stiff), awkwardDialogueLines, descriptionToDialogueOpportunities, cameraDistancePullbacks, flatPoliteExchanges (EP19 polite Q&A lacking performance motivation). Also flag EP20 unprimed_emotion_flood and EP22 pseudo_transition_formula in lineLevelDefects.',
              ]
            : []),
        ]
      : [
          ...(probeSet.has('thickness_center_shift')
            ? [
                '6) thicknessCenterShift（四阶厚度与重心防偏移 + 六色合并同类项）：评估厚度阶位（1..4）、是否反客为主偏移表象重心（centerHijackDetected）、六色分段条理（clear|mixed|fragmented）与零改字重分段建议（regroupingSuggestions）。',
              ]
            : []),
          ...(probeSet.has('performability_camera_distance')
            ? [
                '7) performabilityCameraDistance（导演可表演性与镜头视距）：评估导演可演度（high|moderate|stiff）、拗口台词（awkwardDialogueLines）、远景描写转口语的「描写对话化」机会（descriptionToDialogueOpportunities）、主观段人称拉远（cameraDistancePullbacks）与 EP19 礼貌问答过场（flatPoliteExchanges）；并在 lineLevelDefects 揪出 EP19 flat_polite_exchange、EP20 unprimed_emotion_flood（无垫底情感饱和）与 EP22 pseudo_transition_formula（伪进展旁白）。',
              ]
            : []),
        ];

  const jsonKeys = [
    'adjectiveStripSurvival',
    'voiceMaskDistinction',
    'lineLevelDefects',
    'dramaticPolarityBalance',
    'lightSourceProjection',
    'intentFitness',
    ...(probeSet.has('thickness_center_shift') ? ['thicknessCenterShift'] : []),
    ...(probeSet.has('performability_camera_distance') ? ['performabilityCameraDistance'] : []),
    'summaryVerdict',
  ].join(', ');

  const system =
    language === 'en'
      ? [
          'You are an independent, blind literary & screenwriting prose forensic auditor.',
          'TWO-STAGE NON-JUDGMENTAL LENS: Stage 1 objectively describes 4-axis lightSourceProjection without good/bad moralizing; Stage 2 checks intentFitness against author declared expressionLight & primaryRulers — NEVER penalize popular_clarity webnovel clarity or intentional steady_cool restraint!',
          'ANTI-PURPLE-PROSE RULE: NEVER reward ornate adjective stacking, faux-poetic metaphors, or moralizing endings.',
          '1) adjectiveStripSurvival: Concrete action/noun backbone survival after stripping modifiers.',
          '2) voiceMaskDistinction: Speaker differentiation with names/tags masked.',
          '3) lineLevelDefects: Verbatim dead metaphors, summary endings, emotion telling, AI clichés, purple prose, pov_pullback, thickness_center_hijack, dialogue_description_tug, static_exposition_stall + surgicalRewriteSample.',
          '4) dramaticPolarityBalance: Scene +/- polarity shifts × anti-dry-screenplay clamp.',
          '5) voiceConvergenceGuard: Guard against dialogue voice convergence.',
          ...extraProbeInstructions,
          `Output strictly a single JSON object matching keys: ${jsonKeys}.`,
        ].join('\n')
      : [
          '你是独立、盲态的文学与编剧演剧文笔证据链微探针审查官（严格剥离大纲与聊天偏见）。',
          '【两阶段非评判表达光源透镜】Stage 1 先客观投射 4 轴特征（lightSourceProjection），严禁先入为主定好坏；Stage 2 再对照作者声明的表达光源与主标尺裁决适配度（intentFitness）——严禁误罚「通俗讲清楚（popular_clarity）」网文或刻意「冷静克制（steady_cool）」段落！',
          '【反紫散文硬规则】严禁偏好华丽形容词堆砌、空洞意象叠加或段尾宏大升华金句（D档紫散文诱骗稿）。',
          '1) adjectiveStripSurvival（删形容词存活测试）：删修饰词后动作与物象骨架是否存活；',
          '2) voiceMaskDistinction（遮人名声线区分测试）：遮人名后能否靠节奏口吻辨人；',
          '3) lineLevelDefects（原句级缺陷）：揪出死隐喻、段尾升华、情绪贴签、套话、紫散文、人称拉远、厚度夺重心、对话描写拉扯或静止态拖沓，给 originalSentence + paragraphId + surgicalRewriteSample；',
          '4) dramaticPolarityBalance（编剧极性 +/- × 防干瘪剧本腔双向钳）；',
          '5) voiceConvergenceGuard（声线趋同守卫）；',
          ...extraProbeInstructions,
          `严格输出单个 JSON 对象，包含键：${jsonKeys}。`,
        ].join('\n');

  const epProbeLines: string[] = [];
  if (epProbes.flatPoliteExchange.detected) {
    epProbeLines.push(
      `- EP19 礼貌问答过场（flat_polite_exchange）：${epProbes.flatPoliteExchange.paragraphIds.join('/')}（缺表演动机/冲突摩擦）`,
    );
  }
  if (epProbes.unprimedEmotionFlood.detected) {
    epProbeLines.push(
      `- EP20 无垫底情感饱和（unprimed_emotion_flood）：${epProbes.unprimedEmotionFlood.paragraphIds.join('/')}（缺「以垫为主」反差铺垫）`,
    );
  }
  if (epProbes.pseudoTransitionFormula.detected) {
    epProbeLines.push(
      `- EP22 伪进展旁白（pseudo_transition_formula）：${epProbes.pseudoTransitionFormula.samples.join('、')}（建议改三要素切入/强情绪砸场/定论吐槽做结）`,
    );
  }

  const l1Block = input.l1Stylometrics
    ? [
        '【L1 0-LLM 客观文体学与编剧标尺预筛】',
        `- CV=${input.l1Stylometrics.burstiness.cv}，相邻跳变=${input.l1Stylometrics.burstiness.meanAdjacentJump}，MTLD=${input.l1Stylometrics.lexicalDiversity.mtld}，修饰/动词比=${input.l1Stylometrics.modifierLoad.modifierToVerbRatio}，紫散文风险=${input.l1Stylometrics.modifierLoad.purpleProseRiskScore}/100`,
        `- 段尾总结=${input.l1Stylometrics.paragraphTailSummary.summaryTailHits}，情绪贴签=${input.l1Stylometrics.directEmotionLabels.hits}，套话密度=${input.l1Stylometrics.clicheDensityPerKilo}/千字`,
        `- 编剧标尺：人称拉远=${scales.povPronounPullbackRate}，对话描写拉扯=${scales.dialogueDescriptionTugCount}，静止解释占比=${scales.staticExpositionStallRatio}，三元均匀度=${scales.triadUniformityScore}${scales.uniformCadenceWarning ? '（匀速）' : ''}，对话/描写聚集=${scales.dialogueDescClusterScore ?? 1}`,
        `- Stage 1 客观光源：${scales.lightSourceProfile.projectedImpression}`,
        ...(input.l1Stylometrics.signals.length > 0
          ? [`- 触发信号：${input.l1Stylometrics.signals.join('；')}`]
          : []),
        ...epProbeLines,
      ].join('\n')
    : [
        '【Stage 1 0-LLM 客观表达光源预投射】',
        `- ${scales.lightSourceProfile.projectedImpression}`,
        ...epProbeLines,
      ].join('\n');

  const intentBlock = input.authorIntent
    ? [
        '【Stage 2 作者表达光源、生效创作观透镜与主标尺契约（防误罚护栏）】',
        `- 表达光源：${input.authorIntent.expressionLight ?? '未声明'}`,
        ...(activeLens.length > 0
          ? [
              `- 当前段位生效创作观（非互斥）：${activeLens.map((a) => `${PHILOSOPHY_SHORT_LABELS[a]}(${a})`).join(' + ')}`,
            ]
          : []),
        ...(input.authorIntent.primaryRulers?.length
          ? [`- 主认知标尺：${input.authorIntent.primaryRulers.join('、')}`]
          : []),
        ...(input.authorIntent.emotionalRedline
          ? [`- 情绪流格调红线：${input.authorIntent.emotionalRedline}`]
          : []),
        ...(stage2Preview.protectionReason
          ? [`- 防误罚说明：${stage2Preview.protectionReason}`]
          : []),
      ].join('\n')
    : '';

  const userParts = [
    formatCalibrationAnchorsPromptBlock(language, [
      'S_master_precise',
      'C_ai_fluent_flat',
      'D_purple_prose_trap',
    ]),
    ...(input.styleCardContext?.trim()
      ? [`【风格卡约束（盲评参照）】\n${input.styleCardContext.trim().slice(0, 2400)}`]
      : []),
    l1Block,
    ...(intentBlock ? [intentBlock] : []),
    ...(input.voiceConvergenceHint
      ? [`【声线趋同预筛触发「遮人名辨声」核验】\n${input.voiceConvergenceHint}`]
      : []),
    `【待评盲态正文（带 [P#] 段落编号${alignedExcerptWindow ? '，已按 EP22 三感完整段落单元对齐' : ''}）】\n${numbered}`,
  ];
  return {
    system,
    user: userParts.join('\n\n'),
    ...(alignedExcerptWindow ? { alignedExcerptWindow } : {}),
  };
}

function parseLightSourceProfile(raw: unknown): LightSourceProjectionProfile | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const distribution: LightSourceDistribution =
    r.distribution === 'uniform' ||
    r.distribution === 'clustered' ||
    r.distribution === 'dialogue_heavy' ||
    r.distribution === 'action_heavy'
      ? r.distribution
      : 'clustered';
  const intensity: LightSourceIntensity =
    r.intensity === 'restrained' || r.intensity === 'moderate' || r.intensity === 'surging'
      ? r.intensity
      : 'moderate';
  const paragraphEndingTendency: LightSourceParagraphEndingTendency =
    r.paragraphEndingTendency === 'interior' ||
    r.paragraphEndingTendency === 'external_action' ||
    r.paragraphEndingTendency === 'dialogue' ||
    r.paragraphEndingTendency === 'mixed'
      ? r.paragraphEndingTendency
      : 'mixed';
  const primaryOrientation: LightSourcePrimaryOrientation =
    r.primaryOrientation === 'information' ||
    r.primaryOrientation === 'emotion' ||
    r.primaryOrientation === 'dramatic_performance' ||
    r.primaryOrientation === 'mixed'
      ? r.primaryOrientation
      : 'mixed';
  return {
    distribution,
    intensity,
    paragraphEndingTendency,
    primaryOrientation,
    projectedImpression:
      typeof r.projectedImpression === 'string' ? r.projectedImpression.trim() : '',
  };
}

function parseThicknessProbe(raw: unknown): ThicknessCenterShiftProbeResult | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const estimatedTier = clamp(
    typeof r.estimatedTier === 'number' ? Math.round(r.estimatedTier) : 2,
    1,
    4,
  ) as 1 | 2 | 3 | 4;
  const sixColorGroupingClarity =
    r.sixColorGroupingClarity === 'clear' ||
    r.sixColorGroupingClarity === 'mixed' ||
    r.sixColorGroupingClarity === 'fragmented'
      ? r.sixColorGroupingClarity
      : 'mixed';
  return {
    estimatedTier,
    centerHijackDetected: r.centerHijackDetected === true,
    sixColorGroupingClarity,
    regroupingSuggestions: asStringList(r.regroupingSuggestions, 6),
    verdict: typeof r.verdict === 'string' ? r.verdict.trim() : '',
  };
}

function parsePerformabilityProbe(
  raw: unknown,
): PerformabilityCameraDistanceProbeResult | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const directorPerformability =
    r.directorPerformability === 'high' ||
    r.directorPerformability === 'moderate' ||
    r.directorPerformability === 'stiff'
      ? r.directorPerformability
      : 'moderate';
  const flatPoliteExchanges = asStringList(r.flatPoliteExchanges, 6);
  return {
    directorPerformability,
    awkwardDialogueLines: asStringList(r.awkwardDialogueLines, 6),
    descriptionToDialogueOpportunities: asStringList(r.descriptionToDialogueOpportunities, 6),
    cameraDistancePullbacks: asStringList(r.cameraDistancePullbacks, 6),
    ...(flatPoliteExchanges.length > 0 ? { flatPoliteExchanges } : {}),
    verdict: typeof r.verdict === 'string' ? r.verdict.trim() : '',
  };
}

export function parseNegativeMicroProbeResponse(raw: string): ProseMicroProbeReport | null {
  const env = normalizeCreativeJsonEnvelope<Record<string, unknown>>(raw, {
    root: 'object',
    maxChars: 120_000,
  });
  if (!env.ok || !env.value) return null;
  const v = env.value;

  const adjRaw = (v.adjectiveStripSurvival ?? {}) as Record<string, unknown>;
  const voiceRaw = (v.voiceMaskDistinction ?? {}) as Record<string, unknown>;
  const polRaw = (v.dramaticPolarityBalance ?? {}) as Record<string, unknown>;
  const defectsRaw = Array.isArray(v.lineLevelDefects) ? v.lineLevelDefects : [];

  const lineLevelDefects: ProseEvidenceItem[] = [];
  for (const item of defectsRaw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const row = item as Record<string, unknown>;
    const orig = typeof row.originalSentence === 'string' ? row.originalSentence.trim() : '';
    if (!orig) continue;
    const rawKind =
      typeof row.defectKind === 'string' ? (row.defectKind.trim() as ProseDefectKind) : 'ai_cliche';
    const defectKind: ProseDefectKind = KNOWN_DEFECT_KINDS.has(rawKind) ? rawKind : 'ai_cliche';
    const severity: 'high' | 'medium' | 'low' =
      row.severity === 'high' || row.severity === 'medium' || row.severity === 'low'
        ? row.severity
        : 'medium';
    lineLevelDefects.push({
      defectKind,
      ...(typeof row.paragraphId === 'string' && row.paragraphId.trim()
        ? { paragraphId: row.paragraphId.trim().toUpperCase() }
        : {}),
      originalSentence: orig,
      diagnosis: typeof row.diagnosis === 'string' ? row.diagnosis.trim() : '',
      surgicalRewriteSample:
        typeof row.surgicalRewriteSample === 'string' ? row.surgicalRewriteSample.trim() : '',
      severity,
    });
  }

  const screenplayDrynessRisk: 'low' | 'medium' | 'high' =
    polRaw.screenplayDrynessRisk === 'low' ||
    polRaw.screenplayDrynessRisk === 'medium' ||
    polRaw.screenplayDrynessRisk === 'high'
      ? polRaw.screenplayDrynessRisk
      : 'low';
  const lightSourceProjection = parseLightSourceProfile(v.lightSourceProjection);
  const thicknessCenterShift = parseThicknessProbe(v.thicknessCenterShift);
  const performabilityCameraDistance = parsePerformabilityProbe(v.performabilityCameraDistance);

  return {
    adjectiveStripSurvival: {
      passed: adjRaw.passed !== false,
      survivalRatio: clamp(
        typeof adjRaw.survivalRatio === 'number' ? adjRaw.survivalRatio : 0.75,
        0,
        1,
      ),
      verdict: typeof adjRaw.verdict === 'string' ? adjRaw.verdict.trim() : '',
      weakSentences: asStringList(adjRaw.weakSentences),
    },
    voiceMaskDistinction: {
      passed: voiceRaw.passed !== false,
      distinguishableRatio: clamp(
        typeof voiceRaw.distinguishableRatio === 'number' ? voiceRaw.distinguishableRatio : 0.75,
        0,
        1,
      ),
      verdict: typeof voiceRaw.verdict === 'string' ? voiceRaw.verdict.trim() : '',
      blurredPairs: asStringList(voiceRaw.blurredPairs),
    },
    lineLevelDefects,
    dramaticPolarityBalance: {
      polarityShifts:
        typeof polRaw.polarityShifts === 'number' && Number.isFinite(polRaw.polarityShifts)
          ? Math.max(0, Math.round(polRaw.polarityShifts))
          : 1,
      screenplayDrynessRisk,
      verdict: typeof polRaw.verdict === 'string' ? polRaw.verdict.trim() : '',
    },
    summaryVerdict: typeof v.summaryVerdict === 'string' ? v.summaryVerdict.trim() : '',
    ...(lightSourceProjection ? { lightSourceProjection } : {}),
    ...(thicknessCenterShift ? { thicknessCenterShift } : {}),
    ...(performabilityCameraDistance ? { performabilityCameraDistance } : {}),
  };
}

export async function runNegativeMicroProbe(input: {
  text: string;
  language?: ProseLanguage;
  styleCardContext?: string;
  voiceConvergenceHint?: string | null;
  l1Stylometrics?: LiteraryStylometricsReport;
  selectedProbes?: readonly ProseMicroProbeId[];
  authorIntent?: AuthorProseIntentContext;
  excerptRange?: { startOffset: number; endOffset: number; maxChars?: number };
  llmRunner: ProseJudgeLlmRunner;
  judgeModel?: JudgeModelCandidate | null;
}): Promise<ProseMicroProbeReport | null> {
  const prompt = buildNegativeMicroProbePrompt(input);
  const effectiveText = prompt.alignedExcerptWindow
    ? prompt.alignedExcerptWindow.excerpt
    : input.text;
  const enabledProbes = input.selectedProbes?.length
    ? [...input.selectedProbes]
    : [...DEFAULT_MICRO_PROBE_IDS];
  const needsSteadyCoolRecompute =
    input.authorIntent?.expressionLight === 'steady_cool' &&
    input.l1Stylometrics?.screenwritingScales.emotionalPunctuationDensity?.restrainedStyleExempt !==
      true;
  const scales =
    (!prompt.alignedExcerptWindow &&
      !needsSteadyCoolRecompute &&
      input.l1Stylometrics?.screenwritingScales) ||
    computeScreenwritingProseScales(effectiveText, {
      language: input.language ?? detectProseLanguage(effectiveText),
      expressionLight: input.authorIntent?.expressionLight,
    });
  const epCraftProbes = scanEpCraftProbes(effectiveText);

  try {
    const raw = await input.llmRunner({
      system: prompt.system,
      user: prompt.user,
      model: input.judgeModel ?? null,
      purpose: 'l2_micro_probe',
      temperature: 0.1,
    });
    const parsed = parseNegativeMicroProbeResponse(raw);
    if (!parsed) return null;
    const projection = parsed.lightSourceProjection ?? scales.lightSourceProfile;
    const intentFitness = evaluateProseLightSourceIntentFitness(
      projection,
      input.authorIntent,
      scales,
    );
    return {
      ...parsed,
      enabledProbes,
      lightSourceProjection: projection,
      intentFitness,
      epCraftProbes,
      ...(prompt.alignedExcerptWindow ? { alignedExcerptWindow: prompt.alignedExcerptWindow } : {}),
    };
  } catch {
    return null;
  }
}
