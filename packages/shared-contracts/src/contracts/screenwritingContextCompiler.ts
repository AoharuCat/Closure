import type { z } from 'zod';
import {
  collectAllStoryUnits,
  normalizeStoryUnitSixSteps,
  resolveEpisodeUnitRef,
  type EpisodeClimaxStakesCard,
  type EpisodeConflictChain,
  type EpisodeOutline,
  type EpisodePayoffSettlement,
  type OutlinePhase,
  type OutlineV2,
} from './creativeFields/outlineV2SchemaAndHelpers';
import type { AssetCard } from './creativeFields/assetCardUnionSchema';
import type {
  creativeBriefSchema,
  MapChangePrecursors,
  SpatialTransition,
  StoryUnitAntiBlockLock,
  StoryUnitAntiDeflationRenewal,
  StoryUnitFunctionalCastMember,
  StoryUnitSixSteps,
  StoryUnitSpatialTrajectory,
} from './creativeFields/creativeBriefAndWorld';
import type {
  EmotionCurve,
  EmotionPoint,
  GrowthCurve,
  InfoReleaseEntry,
  InfoReleaseMap,
} from './creativeFields/curvesAndInfoRelease';
import type { RelationshipGraph } from './creativeFields/relationshipGraph';
import type { SceneGraph, SceneNode } from './creativeFields/sceneGraph';
import { isSceneInEpisode } from './scene-graph-analytics';
import {
  COMPLEMENTARY_PHILOSOPHY_PAIR,
  normalizeCreativePhilosophyArchetypes,
  PERFORMANCE_MOTIVATION_LABELS,
  PHILOSOPHY_ARCHETYPE_LABELS,
  PHILOSOPHY_OPERATIONAL_RULES,
  PHILOSOPHY_SHORT_LABELS,
  PHILOSOPHY_SIGNAL_RULES,
  type BoxScriptBudget,
  type CanonicalCreativePhilosophyArchetype,
  type CreativePhilosophy,
  type CreativePhilosophyArchetype,
  type DramaticBudget,
  type EpisodeDramaticBudget,
  type ExpressionLightMode,
  type OpeningMode,
  type ProseRulerAxis,
  type ProseScaleCalibration,
  type SceneCraftBlueprint,
} from './screenwritingBlueprint';
import type { ArcBeat, ArcRegistry } from './arc-registry';
import {
  deriveCharacterPipelineRadar,
  type CharacterPipelineRadarResult,
  type CharacterPresenceRecord,
} from './character-pipeline-radar';
import {
  buildCharacterSchoolRemediationQuestion,
  classifyScenePhaseKind,
  composeSectionedExecutionContractMarkdown,
  formatCharacterPipelineRadarReminders,
  formatCharacterSchoolConstitutionSection,
  type ContractSectionEntry,
} from './characterSchoolContextHelpers';
import type { NarrativePov } from './read-context';
import {
  cleanStr,
  cleanStrList,
  compileOnStageCharacters,
  compileOnStageRelationStates,
  EMOTIONAL_OPENNESS_LABELS,
  formatCharacterMicroBibleBlock,
  formatOnStageRelationStatesMarkdown,
  formatRelationAdvanceCapLine,
  pickCleanObj,
  type CompiledOnStageRelationState,
  type OnStageCharacterMicroBible,
} from './screenwritingOnStageContext';
export {
  buildCharacterSchoolRemediationQuestion,
  classifyScenePhaseKind,
  EMOTIONAL_OPENNESS_LABELS,
  formatCharacterPipelineRadarReminders,
  type CompiledOnStageRelationState,
  type OnStageCharacterMicroBible,
};
import type { WritingRulesConfig } from './writing-rules';

export type CreativeBriefLike = Partial<z.infer<typeof creativeBriefSchema>>;

/**
 * Wave 19B Single-Source Screenwriting Context Compiler (zero Node/FS deps):
 * - Tier S (`compileBookScreenwritingConstitution`): KV-cache-safe constitution (<= 600 tokens / ~1400 CJK chars)
 * - Tier D (`compileChapterScreenwritingContext`): dynamic chapter execution contract (<= 1400 tokens)
 * - Formatter (`formatSceneExecutionContractMarkdown`): imperative Chinese 《导演场次执行单》
 */
export const TIER_S_CONSTITUTION_DEFAULT_MAX_CHARS = 1600;
export const TIER_S_PINNED_CRAFT_DEFAULT_MAX_CHARS = 300;
export const TIER_D_CONTRACT_DEFAULT_MAX_CHARS = 4000;

const OPENING_MODE_LABELS: Readonly<Record<OpeningMode, string>> = {
  newbie_contract: '新人签约强钩开局',
  commercial_general: '商业连载常规开局',
  literary_freeform: '文学自由慢热开局',
};
const DRAMATIC_BUDGET_LABELS: Readonly<Record<DramaticBudget, string>> = {
  heavy_dramatize: '重场剧场化写透',
  standard: '标准推进',
  functional_summary: '功能过场压缩交代',
};
const EXPRESSION_LIGHT_LABELS: Readonly<Record<ExpressionLightMode, string>> = {
  popular_clarity: '大众清晰直达',
  dramatic_immersion: '剧场沉浸临场',
  literary_resonance: '文学余味共鸣',
  custom: '自定义表达光源',
};
const PROSE_RULER_LABELS: Readonly<Record<ProseRulerAxis, string>> = {
  thickness: '句段厚度与潜台词',
  space_camera: '空间调度与镜头运动',
  speed_pacing: '叙事速度与张弛节奏',
  performability_distance: '表演感与叙事视距',
  paragraph_clarity: '段落清晰与信息承载',
  voice_restraint: '叙述克制与去解释腔',
};
const UNIT_PHASE_LABELS: Readonly<Record<string, string>> = {
  setup: '起（立局定欲）',
  escalate: '承（阻力升级）',
  climax: '转（高潮破局）',
  harvest: '合（结算留钩）',
};

// ── Multi-Scale Effective Philosophy Lens & 0-LLM Philosophy Signal Detector (Wave 21A) ──

export interface EffectivePhilosophyLensResolution {
  effectiveArchetypes: CanonicalCreativePhilosophyArchetype[];
  source: 'scene' | 'episode' | 'phase' | 'book' | 'default';
  bookBaseline: CanonicalCreativePhilosophyArchetype[];
  inherited: boolean;
}

/** Resolve nearest non-empty philosophy lens override (`scene > episode > phase > book`), normalized & deduped. */
export function resolveEffectivePhilosophyLens(input: {
  book?: CreativePhilosophy | null;
  phaseBudget?: BoxScriptBudget | null;
  episodeBudget?: EpisodeDramaticBudget | null;
  scene?: SceneCraftBlueprint | null;
}): EffectivePhilosophyLensResolution {
  const bookBaseline = normalizeCreativePhilosophyArchetypes(input.book?.archetypes);
  const sceneLens = normalizeCreativePhilosophyArchetypes(input.scene?.activePhilosophyLens);
  if (sceneLens.length > 0)
    return { effectiveArchetypes: sceneLens, source: 'scene', bookBaseline, inherited: false };
  const episodeLens = normalizeCreativePhilosophyArchetypes(
    input.episodeBudget?.activePhilosophyLens,
  );
  if (episodeLens.length > 0)
    return { effectiveArchetypes: episodeLens, source: 'episode', bookBaseline, inherited: false };
  const phaseLens = normalizeCreativePhilosophyArchetypes(input.phaseBudget?.activePhilosophyLens);
  if (phaseLens.length > 0)
    return { effectiveArchetypes: phaseLens, source: 'phase', bookBaseline, inherited: false };
  if (bookBaseline.length > 0)
    return { effectiveArchetypes: bookBaseline, source: 'book', bookBaseline, inherited: true };
  return { effectiveArchetypes: [], source: 'default', bookBaseline: [], inherited: true };
}

export interface CreativePhilosophyDetectionCandidate {
  primary: CanonicalCreativePhilosophyArchetype;
  secondary?: CanonicalCreativePhilosophyArchetype;
  confidence: 'low' | 'medium' | 'high';
  evidence: string[];
  followUpQuestions: string[];
}

function buildEp11FollowUpQuestions(
  primary: CanonicalCreativePhilosophyArchetype,
  secondary?: CanonicalCreativePhilosophyArchetype,
): string[] {
  const pairLabel = secondary
    ? `${PHILOSOPHY_SHORT_LABELS[primary]} + ${PHILOSOPHY_SHORT_LABELS[secondary]}`
    : PHILOSOPHY_SHORT_LABELS[primary];
  return [
    '【EP11 从哪来】这个故事最不能改、一改就变成另一个故事的「原始原点」是什么？',
    `【EP11 我喜欢】构思时最让你兴奋的推进点，是否接近「${pairLabel}」，还是更偏向其他流派组合？`,
    '【EP11 我擅长】实际动笔时你最顺手的是哪种写感？创作观非互斥，全书基线与单卷/单场可随时按需切换，欢迎挑选或微调。',
  ];
}

/** 0-LLM deterministic narrative-engine signal analyzer (strictly ignores bare genre tags per EP11). */
export function inferCreativePhilosophyCandidates(input: {
  rawColloquialSeed?: string;
  premise?: string;
  logline?: string;
  synopsis?: string;
  existingChaptersSample?: string;
}): CreativePhilosophyDetectionCandidate[] {
  const fields: Array<readonly [string, number]> = (
    [
      [input.rawColloquialSeed ?? '', 1.3],
      [input.premise ?? '', 1.1],
      [input.logline ?? '', 1.1],
      [input.synopsis ?? '', 1.0],
      [input.existingChaptersSample ?? '', 0.9],
    ] as const
  ).filter(([txt]) => txt.trim().length > 0);
  if (!fields.length) return [];
  const scored = PHILOSOPHY_SIGNAL_RULES.map((rule) => {
    let score = 0;
    let matchedFieldCount = 0;
    const matchedTerms = new Set<string>();
    for (const [text, weight] of fields) {
      let fieldHit = false;
      for (const regex of rule.cues) {
        regex.lastIndex = 0;
        for (let m = regex.exec(text); m !== null; m = regex.exec(text)) {
          const term = m[0].trim();
          if (term && !matchedTerms.has(term)) {
            matchedTerms.add(term);
            score += weight;
          }
          fieldHit = true;
          if (matchedTerms.size >= 6) break;
        }
      }
      if (fieldHit) matchedFieldCount += 1;
    }
    if (matchedFieldCount >= 2) score += 0.5;
    return { rule, score, terms: Array.from(matchedTerms).slice(0, 4) };
  })
    .filter((e) => e.score > 0)
    .sort((a, b) => b.score - a.score);
  if (!scored.length) return [];
  const toConf = (s: number, n: number): 'low' | 'medium' | 'high' =>
    n >= 3 || s >= 3.2 ? 'high' : n >= 2 || s >= 1.8 ? 'medium' : 'low';
  const [top, second, third] = scored;
  const topSec = second
    ? second.rule.archetype
    : COMPLEMENTARY_PHILOSOPHY_PAIR[top!.rule.archetype];
  const out: CreativePhilosophyDetectionCandidate[] = [
    {
      primary: top!.rule.archetype,
      secondary: topSec,
      confidence: toConf(top!.score, top!.terms.length),
      evidence: [
        `${top!.rule.evidencePrefix}：${top!.terms.join('、')}`,
        second
          ? `同时检测到非互斥辅轴（${second.rule.evidencePrefix}：${second.terms.join('、')}），建议组合使用并按卷/场灵活切换`
          : `创作观非互斥，可按卷/场与「${PHILOSOPHY_SHORT_LABELS[topSec]}」灵活混配（避免凭题材标签贴流派）`,
      ],
      followUpQuestions: buildEp11FollowUpQuestions(top!.rule.archetype, topSec),
    },
  ];
  if (second) {
    const altSec = third?.rule.archetype ?? top!.rule.archetype;
    out.push({
      primary: second.rule.archetype,
      secondary: altSec,
      confidence: toConf(second.score, second.terms.length),
      evidence: [
        `${second.rule.evidencePrefix}：${second.terms.join('、')}`,
        `备选主次倒置/混配方案：以「${PHILOSOPHY_SHORT_LABELS[second.rule.archetype]}」为主轴，局部配合「${PHILOSOPHY_SHORT_LABELS[altSec]}」`,
      ],
      followUpQuestions: buildEp11FollowUpQuestions(second.rule.archetype, altSec),
    });
  }
  return out.slice(0, 3);
}

function formatLensSwitchLine(lens: EffectivePhilosophyLensResolution): string | undefined {
  if (lens.inherited || !lens.effectiveArchetypes.length) return undefined;
  const base = lens.bookBaseline.length ? `[${lens.bookBaseline.join(', ')}]` : '未设';
  return `- 局部创作观切换：当前段位局部切换为 [${lens.effectiveArchetypes.join(', ')}]（全书基线：${base}，非互斥按需切换）`;
}
function formatPhilosophyOperationalRuleLines(
  archetypes: readonly CanonicalCreativePhilosophyArchetype[],
): string[] {
  return archetypes.map(
    (arch) =>
      `- 【${PHILOSOPHY_SHORT_LABELS[arch]}】${PHILOSOPHY_OPERATIONAL_RULES[arch].join('；')}。`,
  );
}
function pushLabeled(
  lines: string[],
  prefix: string,
  pairs: ReadonlyArray<readonly [string, unknown]>,
  sep = '；',
): void {
  const parts = pairs.flatMap(([k, v]) => (cleanStr(v) ? [`${k}=${cleanStr(v)}`] : []));
  if (parts.length) lines.push(`${prefix}${parts.join(sep)}`);
}
/** Deterministic token estimate (CJK ≈ 0.43 tok/char, ASCII ≈ 0.28 tok/char). */
export function estimateScreenwritingTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0,
    other = 0;
  for (const ch of text)
    if (ch.charCodeAt(0) > 0x2e7f) cjk += 1;
    else other += 1;
  return Math.ceil(cjk * 0.43 + other * 0.28);
}
function clampText(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (maxChars <= 0 || text.length <= maxChars) return { text, truncated: false };
  const suffix = '\n…（已按预算裁剪）';
  return {
    text: `${text.slice(0, Math.max(0, maxChars - suffix.length)).trimEnd()}${suffix}`,
    truncated: true,
  };
}

// ── Tier S: Book Screenwriting Constitution ──

export interface PinnedCraftGuideSummaryInput {
  id?: string;
  title?: string;
  summary: string;
}
export interface BookScreenwritingConstitutionInput {
  creativeBrief?: CreativeBriefLike | Record<string, unknown> | null;
  writingRules?: Partial<WritingRulesConfig> | Record<string, unknown> | null;
  pinnedCraftGuideSummaries?: ReadonlyArray<PinnedCraftGuideSummaryInput | string> | null;
  effectiveAuthorOpinionsBlock?: string | null;
  phaseBudget?: BoxScriptBudget | null;
  episodeBudget?: EpisodeDramaticBudget | null;
  scene?: SceneCraftBlueprint | null;
  maxChars?: number;
  pinnedCraftMaxChars?: number;
}
export interface BookScreenwritingConstitution {
  markdown: string;
  charCount: number;
  estimatedTokens: number;
  truncated: boolean;
  sectionsIncluded: string[];
  effectivePhilosophyLens: EffectivePhilosophyLensResolution;
}

function formatCreativePhilosophyLines(
  p: CreativePhilosophy | undefined,
  lens: EffectivePhilosophyLensResolution,
): string[] {
  const lines: string[] = [];
  const active = lens.effectiveArchetypes;
  if (active.length)
    lines.push(`- 构思主轴：${active.map((a) => PHILOSOPHY_ARCHETYPE_LABELS[a] ?? a).join(' + ')}`);
  const switchLine = formatLensSwitchLine(lens);
  if (switchLine) lines.push(switchLine);
  if (!p) return lines;
  if (p.openingMode)
    lines.push(`- 开局策略：${OPENING_MODE_LABELS[p.openingMode] ?? p.openingMode}`);
  for (const [label, val] of [
    ['主题短句（意短）', p.themePhrase],
    ['全书主导命题', p.controllingIdea],
    ['目标高潮靶心', p.targetClimaxAnchor],
    ['情绪红线', p.emotionalRedline],
    ['表达光源', p.expressionLightSource],
    ['分卷混配说明', p.volumeMixNotes],
  ] as const) {
    const s = cleanStr(val);
    if (s) lines.push(`- ${label}：${s}`);
  }
  const rubrics = cleanStrList(p.coreProseRubrics);
  if (rubrics.length) lines.push(`- 核心认知标尺：${rubrics.join('；')}`);
  return lines;
}

function formatProseCalibrationLines(cal: ProseScaleCalibration): string[] {
  const lines: string[] = [];
  if (cal.expressionLight) {
    const note = cleanStr(cal.customLightNote);
    lines.push(
      `- 文笔光源：${EXPRESSION_LIGHT_LABELS[cal.expressionLight] ?? cal.expressionLight}${note ? `（${note}）` : ''}`,
    );
  }
  if (cal.primaryRulers?.length)
    lines.push(`- 主标尺：${cal.primaryRulers.map((r) => PROSE_RULER_LABELS[r] ?? r).join('、')}`);
  if (cal.guardrailRuler)
    lines.push(`- 护栏标尺：${PROSE_RULER_LABELS[cal.guardrailRuler] ?? cal.guardrailRuler}`);
  if (cal.targetProjection) {
    const tp = cal.targetProjection;
    const parts = [
      tp.cadence ? (tp.cadence === 'steady_cool' ? '冷稳节拍' : '动感蓄涌') : '',
      tp.distance ? (tp.distance === 'close_subjective' ? '贴身主观视距' : '全景抽离视距') : '',
      tp.thickness ? (tp.thickness === 'single_direct' ? '单层直达' : '多层潜台词') : '',
    ].filter(Boolean);
    if (parts.length) lines.push(`- 目标质感投影：${parts.join(' / ')}`);
  }
  return lines;
}

export function compileBookScreenwritingConstitution(
  input: BookScreenwritingConstitutionInput,
): BookScreenwritingConstitution {
  const maxChars = input.maxChars ?? TIER_S_CONSTITUTION_DEFAULT_MAX_CHARS;
  const pinnedMax = input.pinnedCraftMaxChars ?? TIER_S_PINNED_CRAFT_DEFAULT_MAX_CHARS;
  const sections: string[] = [];
  const sectionsIncluded: string[] = [];

  const brief = (input.creativeBrief ?? {}) as CreativeBriefLike;
  const bookPhilosophy =
    brief.creative_philosophy && typeof brief.creative_philosophy === 'object'
      ? brief.creative_philosophy
      : undefined;
  const effectivePhilosophyLens = resolveEffectivePhilosophyLens({
    book: bookPhilosophy,
    phaseBudget: input.phaseBudget,
    episodeBudget: input.episodeBudget,
    scene: input.scene,
  });
  const briefLines: string[] = [];
  if (bookPhilosophy || effectivePhilosophyLens.effectiveArchetypes.length > 0) {
    briefLines.push(...formatCreativePhilosophyLines(bookPhilosophy, effectivePhilosophyLens));
  }
  if (cleanStr(brief.core_selling_point))
    briefLines.push(`- 核心卖点：${cleanStr(brief.core_selling_point)}`);
  if (cleanStr(brief.tone)) briefLines.push(`- 整体基调：${cleanStr(brief.tone)}`);
  const taboos = cleanStrList(brief.taboos);
  if (taboos.length) briefLines.push(`- 创作禁忌：${taboos.join('；')}`);
  if (Array.isArray(brief.commitments) && brief.commitments.length > 0) {
    const cLines = brief.commitments
      .filter((c): c is { type: string; content: string } =>
        Boolean(c && cleanStr(c.type) && cleanStr(c.content)),
      )
      .slice(0, 5)
      .map((c) => `${c.type.trim()}：${c.content.trim()}`);
    if (cLines.length) briefLines.push(`- 读者承诺：${cLines.join('；')}`);
  }
  if (briefLines.length) {
    sections.push(`### 全书构思宪章\n${briefLines.join('\n')}`);
    sectionsIncluded.push('conception');
  }
  if (effectivePhilosophyLens.effectiveArchetypes.length > 0) {
    sections.push(
      `### 生效创作观操作律\n${formatPhilosophyOperationalRuleLines(effectivePhilosophyLens.effectiveArchetypes).join('\n')}`,
    );
    sectionsIncluded.push('philosophy_operational_rules');
  }
  const schoolConstSection = formatCharacterSchoolConstitutionSection(
    bookPhilosophy?.characterDesignSchools,
  );
  if (schoolConstSection) {
    sections.push(schoolConstSection);
    sectionsIncluded.push('character_design_schools');
  }

  const rules = (input.writingRules ?? {}) as Partial<WritingRulesConfig>;
  const ruleLines: string[] = [];
  if (rules.proseScaleCalibration && typeof rules.proseScaleCalibration === 'object') {
    ruleLines.push(...formatProseCalibrationLines(rules.proseScaleCalibration));
  }
  const cam = rules.cameraDiscipline;
  if (cam && typeof cam === 'object') {
    pushLabeled(
      ruleLines,
      '- 镜头与叙事纪律：',
      [
        ['视角', cam.pov?.mode],
        ['视距', cam.pov?.cameraDistance],
        ['心理权限', cam.mind?.introspectionMode],
        ['推进速度', cam.pacing?.eventSpeed],
        ['收尾纪律', cam.pacing?.endingDiscipline],
        ['对白密度', cam.dialogue?.dialogueRatioTier],
      ],
      '，',
    );
    const rhetParts = [
      cam.rhetoric?.registerPurityMode ? `语体=${cam.rhetoric.registerPurityMode}` : '',
      cam.rhetoric?.modifierAusterity ? '克制修饰语' : '',
      typeof cam.rhetoric?.inSceneMetaphorQuota === 'number'
        ? `单场比喻上限=${cam.rhetoric.inSceneMetaphorQuota}`
        : '',
      cam.rhetoric?.banReportAndFinanceMetaphor ? '禁报告/金融腔' : '',
    ].filter(Boolean);
    if (rhetParts.length) ruleLines.push(`- 修辞底线：${rhetParts.join('，')}`);
  }
  if (ruleLines.length) {
    sections.push(`### 文笔与镜头刻度\n${ruleLines.join('\n')}`);
    sectionsIncluded.push('prose_and_camera');
  }

  if (
    Array.isArray(input.pinnedCraftGuideSummaries) &&
    input.pinnedCraftGuideSummaries.length > 0
  ) {
    const guideItems: string[] = [];
    for (const entry of input.pinnedCraftGuideSummaries) {
      if (typeof entry === 'string') {
        const s = cleanStr(entry);
        if (s) guideItems.push(`- ${s}`);
      } else if (entry && typeof entry === 'object') {
        const summary = cleanStr(entry.summary);
        if (!summary) continue;
        const label = cleanStr(entry.title) ?? cleanStr(entry.id);
        guideItems.push(label ? `- 【${label}】${summary}` : `- ${summary}`);
      }
    }
    if (guideItems.length) {
      sections.push(`### 常驻手艺指南\n${clampText(guideItems.join('\n'), pinnedMax).text}`);
      sectionsIncluded.push('pinned_craft_guides');
    }
  }

  const opinions = cleanStr(input.effectiveAuthorOpinionsBlock);
  if (opinions) {
    sections.push(`### 作者常驻创作偏好\n${opinions}`);
    sectionsIncluded.push('author_opinions');
  }

  if (!sections.length) {
    return {
      markdown: '',
      charCount: 0,
      estimatedTokens: 0,
      truncated: false,
      sectionsIncluded: [],
      effectivePhilosophyLens,
    };
  }
  const { text, truncated } = clampText(
    `## 《全书编剧宪章》\n\n${sections.join('\n\n')}`,
    maxChars,
  );
  return {
    markdown: text,
    charCount: text.length,
    estimatedTokens: estimateScreenwritingTokens(text),
    truncated,
    sectionsIncluded,
    effectivePhilosophyLens,
  };
}

// ── Tier D: Dynamic Chapter Screenwriting Execution Contract ──

export interface CompiledPhaseContext {
  id: string;
  title: string;
  goal?: string;
  climax?: string;
  protagonist_tier_identity?: string;
  map_power_ceiling?: string;
  map_change_precursors?: MapChangePrecursors;
  boxScriptBudget?: BoxScriptBudget;
}
export interface CompiledStoryUnitContext {
  id: string;
  title: string;
  six_steps?: StoryUnitSixSteps;
  anti_block_lock?: StoryUnitAntiBlockLock;
  anti_deflation_renewal?: StoryUnitAntiDeflationRenewal;
  functional_cast?: StoryUnitFunctionalCastMember[];
  spatial_trajectory?: StoryUnitSpatialTrajectory;
  boxScriptBudget?: BoxScriptBudget;
}
export interface CompiledEpisodeContext {
  id: string;
  index: number;
  title: string;
  purpose?: string;
  core_event?: string;
  unit_ref?: string;
  unit_phase?: string;
  dramaticBudget?: DramaticBudget;
  activePhilosophyLens?: CreativePhilosophyArchetype[];
  lensShiftReason?: string;
  sceneRefs?: string[];
  conflict_chain?: EpisodeConflictChain;
  climax_stakes_card?: EpisodeClimaxStakesCard;
  payoff_settlement?: EpisodePayoffSettlement | string;
  emotional_beats: string[];
  pacing_beats: string[];
  hook?: string;
  foreshadowing: string[];
  payoffs: string[];
}
export interface CompiledSceneExecutionDirective {
  sceneId: string;
  title?: string;
  summary?: string;
  role: SceneNode['role'];
  outcomeType?: string;
  pacingRole?: string;
  storyTimeLabel?: string;
  assetRefs: string[];
  location_refs: string[];
  spatialTransition?: SpatialTransition;
  craftBlueprint?: SceneCraftBlueprint;
  emotionPoint?: EmotionPoint;
  infoReleaseEntries: InfoReleaseEntry[];
}
export interface ChapterSceneExecutionContract {
  episodeId?: string;
  chapterId?: string;
  phase?: CompiledPhaseContext;
  storyUnit?: CompiledStoryUnitContext;
  episode?: CompiledEpisodeContext;
  episodeEmotionPoint?: EmotionPoint;
  scenes: CompiledSceneExecutionDirective[];
  onStageCharacters: OnStageCharacterMicroBible[];
  onStageRelationStates?: CompiledOnStageRelationState[];
  effectivePhilosophyLens?: EffectivePhilosophyLensResolution;
}
export interface ChapterScreenwritingContextInput {
  episodeId?: string;
  chapterId?: string;
  episode?: EpisodeOutline | null;
  episodes?: ReadonlyArray<EpisodeOutline> | null;
  outline?: OutlineV2 | null;
  sceneGraph?: SceneGraph | null;
  emotionCurve?: EmotionCurve | null;
  infoReleaseMap?: InfoReleaseMap | null;
  assetCards?: ReadonlyArray<AssetCard> | null;
  growthCurves?: ReadonlyArray<GrowthCurve> | null;
  relationshipGraph?: RelationshipGraph | null;
  sceneIds?: ReadonlyArray<string>;
  creativePhilosophy?: CreativePhilosophy | null;
  creativeBrief?: CreativeBriefLike | Record<string, unknown> | null;
  pov?: NarrativePov;
  arcRegistry?: Pick<ArcRegistry, 'beats'> | readonly ArcBeat[] | null;
  mentionRows?: readonly CharacterPresenceRecord[] | null;
  currentOrdinal?: number;
  characterPipelineRadar?: CharacterPipelineRadarResult | null;
}

function resolveMountedScenes(
  input: ChapterScreenwritingContextInput,
  episode: EpisodeOutline | undefined,
): SceneNode[] {
  const graph = input.sceneGraph;
  if (!graph?.nodes?.length) return [];
  const byId = new Map(graph.nodes.map((n) => [n.id, n] as const));
  const seen = new Set<string>();
  const ordered: SceneNode[] = [];
  const push = (node: SceneNode | undefined) => {
    if (node && !seen.has(node.id)) {
      seen.add(node.id);
      ordered.push(node);
    }
  };
  for (const refId of episode?.sceneRefs ?? []) push(byId.get(refId));
  for (const refId of input.sceneIds ?? []) push(byId.get(refId));
  const targetEpId = episode?.id ?? input.episodeId;
  if (targetEpId) {
    const epCtx = input.episodes
      ? { episodes: input.episodes.map((e) => ({ id: e.id, index: e.index })) }
      : episode
        ? { episodes: [{ id: episode.id, index: episode.index }] }
        : undefined;
    for (const node of graph.nodes) if (isSceneInEpisode(node, targetEpId, epCtx)) push(node);
  }
  return ordered;
}

function resolveActivePhaseAndUnit(
  outline: OutlineV2 | null | undefined,
  episode: EpisodeOutline | undefined,
): { phase?: CompiledPhaseContext; storyUnit?: CompiledStoryUnitContext } {
  if (!outline) return {};
  const phases = Array.isArray(outline.phases) ? outline.phases : [];
  const unitRef = episode ? resolveEpisodeUnitRef(episode) : undefined;
  const matchedUnit = unitRef
    ? collectAllStoryUnits(outline).find((u) => u.id === unitRef)
    : undefined;
  let matchedPhase: OutlinePhase | undefined = episode?.phase_ref
    ? phases.find((p) => p.id === episode.phase_ref)
    : undefined;
  if (!matchedPhase && matchedUnit?.phase_ref)
    matchedPhase = phases.find((p) => p.id === matchedUnit.phase_ref);
  if (
    !matchedPhase &&
    matchedUnit?.source === 'phase' &&
    typeof matchedUnit.phaseIndex === 'number'
  ) {
    matchedPhase = phases[matchedUnit.phaseIndex];
  }

  const phase: CompiledPhaseContext | undefined = matchedPhase
    ? {
        id: matchedPhase.id,
        title: matchedPhase.title,
        ...pickCleanObj(matchedPhase, [
          'goal',
          'climax',
          'protagonist_tier_identity',
          'map_power_ceiling',
        ]),
        ...(matchedPhase.map_change_precursors
          ? { map_change_precursors: matchedPhase.map_change_precursors }
          : {}),
        ...(matchedPhase.boxScriptBudget ? { boxScriptBudget: matchedPhase.boxScriptBudget } : {}),
      }
    : undefined;
  const sixSteps = matchedUnit ? normalizeStoryUnitSixSteps(matchedUnit) : undefined;
  const storyUnit: CompiledStoryUnitContext | undefined = matchedUnit
    ? {
        id: matchedUnit.id,
        title: matchedUnit.title,
        ...(sixSteps ? { six_steps: sixSteps } : {}),
        ...(matchedUnit.anti_block_lock ? { anti_block_lock: matchedUnit.anti_block_lock } : {}),
        ...(matchedUnit.anti_deflation_renewal
          ? { anti_deflation_renewal: matchedUnit.anti_deflation_renewal }
          : {}),
        ...(matchedUnit.functional_cast?.length
          ? { functional_cast: matchedUnit.functional_cast }
          : {}),
        ...(matchedUnit.spatial_trajectory
          ? { spatial_trajectory: matchedUnit.spatial_trajectory }
          : {}),
        ...(matchedUnit.boxScriptBudget ? { boxScriptBudget: matchedUnit.boxScriptBudget } : {}),
      }
    : undefined;
  return { phase, storyUnit };
}

export function compileChapterScreenwritingContext(
  input: ChapterScreenwritingContextInput,
): ChapterSceneExecutionContract {
  const episode =
    input.episode ??
    (input.episodeId ? (input.episodes ?? []).find((ep) => ep.id === input.episodeId) : undefined);
  const resolvedEpisodeId = episode?.id ?? input.episodeId;
  const { phase, storyUnit } = resolveActivePhaseAndUnit(input.outline, episode);
  const mountedScenes = resolveMountedScenes(input, episode);

  const emotionByRef = new Map<string, EmotionPoint>();
  for (const pt of input.emotionCurve?.points ?? []) if (pt.refId) emotionByRef.set(pt.refId, pt);
  const infoBySceneRef = new Map<string, InfoReleaseEntry[]>();
  for (const entry of input.infoReleaseMap?.entries ?? []) {
    if (!entry.sceneRef) continue;
    const list = infoBySceneRef.get(entry.sceneRef) ?? [];
    list.push(entry);
    infoBySceneRef.set(entry.sceneRef, list);
  }

  const scenes: CompiledSceneExecutionDirective[] = mountedScenes.map((node) => ({
    sceneId: node.id,
    role: node.role,
    ...(node.title ? { title: node.title } : {}),
    ...(node.summary ? { summary: node.summary } : {}),
    ...(node.outcomeType ? { outcomeType: node.outcomeType } : {}),
    ...(node.pacingRole ? { pacingRole: node.pacingRole } : {}),
    ...(node.storyTimeLabel ? { storyTimeLabel: node.storyTimeLabel } : {}),
    assetRefs: [...(node.assetRefs ?? [])],
    location_refs: [...(node.location_refs ?? [])],
    ...(node.spatialTransition ? { spatialTransition: node.spatialTransition } : {}),
    ...(node.craftBlueprint ? { craftBlueprint: node.craftBlueprint } : {}),
    ...(emotionByRef.has(node.id) ? { emotionPoint: emotionByRef.get(node.id) } : {}),
    infoReleaseEntries: infoBySceneRef.get(node.id) ?? [],
  }));

  const presentIds: string[] = [];
  const seenIds = new Set<string>();
  const addId = (id: string | undefined) => {
    if (id && !seenIds.has(id)) {
      seenIds.add(id);
      presentIds.push(id);
    }
  };
  for (const sc of scenes) for (const ref of sc.assetRefs) addId(ref);
  for (const prog of episode?.character_progressions ?? []) addId(prog.characterId);

  const compiledEpisode: CompiledEpisodeContext | undefined = episode
    ? {
        id: episode.id,
        index: episode.index,
        title: episode.title,
        ...pickCleanObj(episode, [
          'purpose',
          'core_event',
          'unit_ref',
          'unit_phase',
          'hook',
          'lensShiftReason',
        ]),
        ...(episode.dramaticBudget ? { dramaticBudget: episode.dramaticBudget } : {}),
        ...(episode.activePhilosophyLens?.length
          ? { activePhilosophyLens: [...episode.activePhilosophyLens] }
          : {}),
        ...(episode.sceneRefs?.length ? { sceneRefs: [...episode.sceneRefs] } : {}),
        ...(episode.conflict_chain ? { conflict_chain: episode.conflict_chain } : {}),
        ...(episode.climax_stakes_card ? { climax_stakes_card: episode.climax_stakes_card } : {}),
        ...(episode.climax_stakes_card?.payoff_settlement
          ? { payoff_settlement: episode.climax_stakes_card.payoff_settlement }
          : cleanStr(episode.conflict_chain?.payoff_settlement)
            ? { payoff_settlement: cleanStr(episode.conflict_chain?.payoff_settlement) }
            : {}),
        emotional_beats: cleanStrList(episode.emotional_beats),
        pacing_beats: cleanStrList(episode.pacing_beats),
        foreshadowing: cleanStrList(episode.foreshadowing),
        payoffs: cleanStrList(episode.payoffs),
      }
    : undefined;

  const episodeEmotionPoint = resolvedEpisodeId ? emotionByRef.get(resolvedEpisodeId) : undefined;
  const bookPhilosophy =
    input.creativePhilosophy ??
    (input.creativeBrief as CreativeBriefLike | null | undefined)?.creative_philosophy;
  const activePhaseBudget = storyUnit?.boxScriptBudget?.activePhilosophyLens?.length
    ? storyUnit.boxScriptBudget
    : phase?.boxScriptBudget;
  const chapterLens = resolveEffectivePhilosophyLens({
    book: bookPhilosophy,
    phaseBudget: activePhaseBudget,
    episodeBudget: compiledEpisode,
  });
  const onStageRelationStates = compileOnStageRelationStates(
    presentIds,
    input.relationshipGraph,
    input.assetCards,
  );
  const phaseKind = classifyScenePhaseKind({
    unitPhase: compiledEpisode?.unit_phase,
    dramaticBudget: compiledEpisode?.dramaticBudget,
    hasClimaxCard: Boolean(compiledEpisode?.climax_stakes_card),
    sceneGoals: scenes.map((s) => s.craftBlueprint?.goal ?? s.summary ?? ''),
    sceneMoods: scenes.map((s) => s.emotionPoint?.sceneMood ?? ''),
    episodeTone: cleanStr((input.creativeBrief as CreativeBriefLike | null | undefined)?.tone),
  });
  const radar =
    input.characterPipelineRadar ??
    (input.arcRegistry || input.mentionRows
      ? deriveCharacterPipelineRadar({
          assetCards: input.assetCards,
          growthCurves: input.growthCurves,
          arcRegistry: input.arcRegistry,
          mentionRows: input.mentionRows,
          relationshipGraph: input.relationshipGraph,
          currentOrdinal: input.currentOrdinal ?? compiledEpisode?.index ?? 0,
          episodeOutlines: input.episodes ?? (episode ? [episode] : undefined),
        })
      : undefined);
  return {
    ...(resolvedEpisodeId ? { episodeId: resolvedEpisodeId } : {}),
    ...(input.chapterId ? { chapterId: input.chapterId } : {}),
    ...(phase ? { phase } : {}),
    ...(storyUnit ? { storyUnit } : {}),
    ...(compiledEpisode ? { episode: compiledEpisode } : {}),
    ...(episodeEmotionPoint ? { episodeEmotionPoint } : {}),
    ...(chapterLens.effectiveArchetypes.length > 0 ? { effectivePhilosophyLens: chapterLens } : {}),
    scenes,
    onStageCharacters: compileOnStageCharacters(presentIds, input.assetCards, input.growthCurves, {
      pov: input.pov,
      phaseKind,
      bookSchools: bookPhilosophy?.characterDesignSchools,
      radar,
    }),
    ...(onStageRelationStates.length > 0 ? { onStageRelationStates } : {}),
  };
}

// ── Imperative 《导演场次执行单》 Markdown Formatter ──

function formatBudgetLines(b: BoxScriptBudget): string[] {
  const lines: string[] = [];
  const lens = normalizeCreativePhilosophyArchetypes(b.activePhilosophyLens);
  if (lens.length) {
    const reason = cleanStr(b.lensShiftReason);
    lines.push(
      `- 局部创作观透镜：${lens.map((a) => PHILOSOPHY_SHORT_LABELS[a]).join(' + ')}${reason ? `（切换理由：${reason}）` : ''}`,
    );
  }
  for (const [label, val] of [
    ['卷内调性混配', b.volumePhilosophyMix],
    ['欲扬先抑蓄压', b.dipBeforeRise],
    ['过场压缩策略', b.functionalSummaryNotes],
    ['人物因果接力', b.characterCausalBridges],
  ] as const) {
    const s = cleanStr(val);
    if (s) lines.push(`- ${label}：${s}`);
  }
  if (b.heavyFocusSceneIds?.length) lines.push(`- 重场焦点：${b.heavyFocusSceneIds.join('、')}`);
  if (typeof b.castCapacityMax === 'number')
    lines.push(`- 同场人物容量上限：${b.castCapacityMax} 人`);
  return lines;
}

function formatSceneDirectiveBlock(
  scene: CompiledSceneExecutionDirective,
  idx: number,
  bookBaseline: readonly CanonicalCreativePhilosophyArchetype[] = [],
): string {
  const lines: string[] = [
    `#### 场 ${idx + 1}：${scene.title ? `${scene.title}（${scene.sceneId}）` : scene.sceneId}`,
  ];
  const bp = scene.craftBlueprint;
  const meta = [
    bp?.weight ? `篇幅重量：${DRAMATIC_BUDGET_LABELS[bp.weight] ?? bp.weight}` : '',
    cleanStr(scene.pacingRole) ? `节奏位：${cleanStr(scene.pacingRole)}` : '',
    cleanStr(scene.outcomeType) ? `场结果：${cleanStr(scene.outcomeType)}` : '',
    cleanStr(scene.storyTimeLabel) ? `故事时点：${cleanStr(scene.storyTimeLabel)}` : '',
  ].filter(Boolean);
  if (meta.length) lines.push(`- 场次定性：${meta.join('｜')}`);
  if (cleanStr(scene.summary)) lines.push(`- 场次概要：${cleanStr(scene.summary)}`);
  if (bp) {
    const sceneLens = normalizeCreativePhilosophyArchetypes(bp.activePhilosophyLens);
    if (sceneLens.length > 0) {
      const switchLine = formatLensSwitchLine({
        effectiveArchetypes: sceneLens,
        source: 'scene',
        bookBaseline: [...bookBaseline],
        inherited: false,
      });
      if (switchLine) lines.push(switchLine);
      lines.push(...formatPhilosophyOperationalRuleLines(sceneLens));
    }
    const drive = [
      cleanStr(bp.goal) ? `人物目标「${cleanStr(bp.goal)}」` : '',
      cleanStr(bp.obstacle) ? `即时阻力「${cleanStr(bp.obstacle)}」` : '',
      cleanStr(bp.tacticShift) ? `策略转折「${cleanStr(bp.tacticShift)}」` : '',
    ].filter(Boolean);
    if (drive.length) lines.push(`- 戏剧驱动：${drive.join(' → ')}`);
    if (bp.polarity)
      lines.push(
        `- 极性反转：入场「${bp.polarity.entry}」 → 拐点「${bp.polarity.turnPoint}」 → 离场「${bp.polarity.exit}」`,
      );
    if (bp.scenario3x3) {
      pushLabeled(lines, '- 空间与因果支点：', [
        ['场景功能', bp.scenario3x3.functionNeed],
        ['物理走位约束', bp.scenario3x3.physicalBlockingConstraint],
        ['空间象征', bp.scenario3x3.spatialSymbolism],
        ['因果回响', bp.scenario3x3.causalEcho],
      ]);
    }
    if (bp.staging) {
      pushLabeled(lines, '- 场面调度：', [
        ['舞台气口', bp.staging.stageTonePermit],
        ['道具走位', bp.staging.physicalBlockingProps],
        ['潜台词', bp.staging.subtext],
        ['画面揭示', bp.staging.imageReveal],
      ]);
      const pm = bp.staging.performanceMotivation;
      if (pm && cleanStr(pm.beatHook)) {
        const tag =
          pm.respectsStoryMotive === false
            ? '（未服从故事动机，须校准主线因果）'
            : pm.respectsStoryMotive === true
              ? '（服从故事动机）'
              : '';
        lines.push(
          `- 表演动机：策源=${PERFORMANCE_MOTIVATION_LABELS[pm.source]}；抓手=${cleanStr(pm.beatHook)}${tag}`,
        );
      }
    }
    if (bp.cadenceAndAnchors) {
      pushLabeled(lines, '- 节奏与定格：', [
        ['节拍波形', bp.cadenceAndAnchors.rhythmWave],
        ['缓冲配角/杂音', bp.cadenceAndAnchors.foilNoiseBuffer],
        ['一石二鸟拍点', bp.cadenceAndAnchors.doubleDutyBeat],
        ['高潮定格画面', bp.cadenceAndAnchors.climaxFreezeFrame],
      ]);
    }
    if (bp.infoGapHook) {
      pushLabeled(lines, '- 信息差钩子：', [
        ['读者已知', bp.infoGapHook.readerKnows],
        ['人物盲区', bp.infoGapHook.characterBlinds],
        ['戏剧反讽', bp.infoGapHook.dramaticIrony],
      ]);
    }
    if (bp.relationAdvanceCap) {
      lines.push(formatRelationAdvanceCapLine(bp.relationAdvanceCap, bp.relationAdvanceCapNote));
    }
    const cues = cleanStrList(bp.novelTranslationCues);
    if (cues.length) lines.push(`- 去剧本味小说转译：${cues.join('；')}`);
  }
  if (scene.emotionPoint) {
    const emoParts: string[] = [];
    if (cleanStr(scene.emotionPoint.sceneMood))
      emoParts.push(`读者氛围=${cleanStr(scene.emotionPoint.sceneMood)}`);
    for (const ch of scene.emotionPoint.characters.slice(0, 4))
      emoParts.push(
        `${ch.characterId}：${ch.emotionEnd ? `${ch.emotion}→${ch.emotionEnd}` : ch.emotion}`,
      );
    if (emoParts.length) lines.push(`- 本场情绪靶：${emoParts.join('；')}`);
  }
  if (scene.infoReleaseEntries.length) {
    const irParts: string[] = [];
    for (const entry of scene.infoReleaseEntries.slice(0, 3)) {
      if (entry.reveal?.length) irParts.push(`明示[${entry.reveal.join('、')}]`);
      if (entry.withhold?.length) irParts.push(`严守隐瞒[${entry.withhold.join('、')}]`);
      if (entry.dramaticIrony?.length) irParts.push(`反讽[${entry.dramaticIrony.join('、')}]`);
      if (entry.directive?.mode) irParts.push(`手法=${entry.directive.mode}`);
    }
    if (irParts.length) lines.push(`- 信息释放纪律：${irParts.join('；')}`);
  }
  return lines.join('\n');
}

export function formatSceneExecutionContractMarkdown(
  contract: ChapterSceneExecutionContract,
  options?: { maxChars?: number },
): string {
  const maxChars = options?.maxChars ?? TIER_D_CONTRACT_DEFAULT_MAX_CHARS;
  const sectionEntries: ContractSectionEntry[] = [];
  const headerTag = [
    contract.chapterId ? `章=${contract.chapterId}` : '',
    contract.episode
      ? `第${contract.episode.index}集《${contract.episode.title}》`
      : (contract.episodeId ?? ''),
  ]
    .filter(Boolean)
    .join(' · ');

  const epLines: string[] = [];
  if (contract.effectivePhilosophyLens?.effectiveArchetypes.length) {
    const switchLine = formatLensSwitchLine(contract.effectivePhilosophyLens);
    if (switchLine) epLines.push(switchLine);
    epLines.push(
      ...formatPhilosophyOperationalRuleLines(contract.effectivePhilosophyLens.effectiveArchetypes),
    );
  }
  if (contract.episode) {
    const ep = contract.episode;
    if (ep.dramaticBudget)
      epLines.push(`- 本集篇幅档位：${DRAMATIC_BUDGET_LABELS[ep.dramaticBudget]}`);
    if (ep.unit_phase)
      epLines.push(`- 单元相位：${UNIT_PHASE_LABELS[ep.unit_phase] ?? ep.unit_phase}`);
    if (ep.purpose) epLines.push(`- 本集写作任务：${ep.purpose}`);
    if (ep.core_event) epLines.push(`- 核心事件：${ep.core_event}`);
    if (ep.conflict_chain) {
      pushLabeled(
        epLines,
        '- 冲突因果链：',
        [
          ['起因', ep.conflict_chain.inciting_cause],
          ['导火索', ep.conflict_chain.trigger_fuse],
          ['阻力升级', ep.conflict_chain.obstacle_escalation],
          ['破局手段', ep.conflict_chain.solution_means],
          ['反转', ep.conflict_chain.twist_type],
        ],
        ' → ',
      );
    }
    if (ep.climax_stakes_card) {
      pushLabeled(epLines, '- 高潮筹码卡：', [
        ['蓄势法', ep.climax_stakes_card.build_mode],
        ['主角赌注', ep.climax_stakes_card.protagonist_at_stake],
        ['目标回报', ep.climax_stakes_card.target_reward],
      ]);
    }
    if (ep.payoff_settlement) {
      if (typeof ep.payoff_settlement === 'string')
        epLines.push(`- 爽点结算：${ep.payoff_settlement}`);
      else {
        pushLabeled(epLines, '- 高潮结算：', [
          ['直接收益', ep.payoff_settlement.direct_gain],
          ['心理释放', ep.payoff_settlement.psychological_release],
          ['分层烘托', ep.payoff_settlement.layered_reactions],
          ['续钩', ep.payoff_settlement.next_hook],
        ]);
      }
    }
    if (ep.emotional_beats.length) epLines.push(`- 情绪拍点：${ep.emotional_beats.join(' → ')}`);
    if (ep.pacing_beats.length) epLines.push(`- 节奏拍点：${ep.pacing_beats.join(' → ')}`);
    if (ep.hook) epLines.push(`- 章末钩子：${ep.hook}`);
    if (ep.foreshadowing.length) epLines.push(`- 须埋伏笔：${ep.foreshadowing.join('；')}`);
    if (ep.payoffs.length) epLines.push(`- 须兑现回收：${ep.payoffs.join('；')}`);
  }
  if (contract.storyUnit) {
    const u = contract.storyUnit;
    epLines.push(`- 所属故事单元：《${u.title}》（${u.id}）`);
    if (u.six_steps) {
      const steps = [
        u.six_steps.incident,
        u.six_steps.desire,
        u.six_steps.obstacle,
        u.six_steps.solution,
        u.six_steps.climax_twist,
        u.six_steps.harvest_hook,
      ]
        .map(cleanStr)
        .filter(Boolean);
      if (steps.length) epLines.push(`- 单元六步脉络：${steps.join(' → ')}`);
    }
    if (u.anti_block_lock) {
      pushLabeled(
        epLines,
        '- 防卡文因果锁：',
        [
          ['冲突型', u.anti_block_lock.conflict_category],
          ['阻碍型', u.anti_block_lock.obstacle_category],
          ['破局源', u.anti_block_lock.solution_source],
        ],
        '｜',
      );
    }
    if (cleanStr(u.anti_deflation_renewal?.next_desire_seed))
      epLines.push(`- 防贤者时间续命种：${cleanStr(u.anti_deflation_renewal?.next_desire_seed)}`);
    if (u.boxScriptBudget) epLines.push(...formatBudgetLines(u.boxScriptBudget));
  }
  if (epLines.length)
    sectionEntries.push({
      key: 'episode',
      text: `### 一、本集与单元执行目标\n${epLines.join('\n')}`,
    });
  const bookBaseline = contract.effectivePhilosophyLens?.bookBaseline ?? [];
  if (contract.scenes.length) {
    sectionEntries.push({
      key: 'scenes',
      text: `### 二、逐场导演执行指令\n${contract.scenes.map((sc, i) => formatSceneDirectiveBlock(sc, i, bookBaseline)).join('\n\n')}`,
    });
  }
  if (contract.onStageCharacters.length)
    sectionEntries.push({
      key: 'characters',
      text: `### 三、在场人物执行微档案\n${contract.onStageCharacters.map(formatCharacterMicroBibleBlock).join('\n')}`,
    });
  if (contract.onStageRelationStates?.length) {
    sectionEntries.push({
      key: 'relations',
      text: formatOnStageRelationStatesMarkdown(contract.onStageRelationStates),
    });
  }
  if (contract.phase) {
    const p = contract.phase;
    const pLines = [`- 当前分卷：《${p.title}》（${p.id}）`];
    if (p.protagonist_tier_identity) pLines.push(`- 主角当前身位：${p.protagonist_tier_identity}`);
    if (p.map_power_ceiling) pLines.push(`- 本卷战力上限：${p.map_power_ceiling}`);
    if (p.map_change_precursors) {
      const pre = [
        p.map_change_precursors.next_map_hint,
        p.map_change_precursors.current_map_exhausted,
        p.map_change_precursors.protagonist_ready,
      ]
        .map(cleanStr)
        .filter(Boolean);
      if (pre.length) pLines.push(`- 换图前兆：${pre.join('；')}`);
    }
    if (p.boxScriptBudget) pLines.push(...formatBudgetLines(p.boxScriptBudget));
    sectionEntries.push({ key: 'phase', text: `### 四、分卷坐标与约束\n${pLines.join('\n')}` });
  }
  if (!sectionEntries.length) return '';
  const titleLine = headerTag ? `## 《导演场次执行单》（${headerTag}）` : '## 《导演场次执行单》';
  return composeSectionedExecutionContractMarkdown(titleLine, sectionEntries, maxChars);
}
