import { z } from 'zod';
import { characterDesignSchoolIdSchema } from './character-design-schools';
import { relationAdvanceCapSchema, sceneInfoGapHookSchema } from './screenwritingRelationCap';

/**
 * First-Class Screenwriting Persistence Contracts.
 *
 * Pure Zod + TypeScript schemas with zero Node/FS dependencies so this module
 * stays safe across `@closure/shared-contracts`, renderer, agent, and shell.
 */

// ── L1: Book Conception & Creative Philosophy ──

export const CREATIVE_PHILOSOPHY_ARCHETYPES = [
  'plot_drive', // 剧情流：信息不对等/差异优势→行动→收获，以逻辑因果驱动看点
  'emotion_drive', // 情绪流：先定压抑→释放情绪弧线与情绪红线，再反推差异优势与冲突
  'target_climax', // 画靶流：先定名场面/高潮靶心，再以就近原则与零单一用途前戏倒推
  'setting_collision', // 设定流：把角色投入异质环境或极端规则，早期多极碰撞、定稿奥卡姆剃刀
  'character_study', // 人性旅程流：波×折曲线（奇折律/多波嵌套）驱动主角人性演进
  'theme_academy', // 学院派立意流：意短情长（1词–1句主题短句 + 精致情节与审美定势），防文青病
] as const;
export const LEGACY_CREATIVE_PHILOSOPHY_ARCHETYPES = [
  'idea_theme', // 历史兼容：映射至 setting_collision
  'immersion_exp', // 历史兼容：映射至 theme_academy
] as const;
export const ALL_CREATIVE_PHILOSOPHY_ARCHETYPES = [
  ...CREATIVE_PHILOSOPHY_ARCHETYPES,
  ...LEGACY_CREATIVE_PHILOSOPHY_ARCHETYPES,
] as const;

export const canonicalCreativePhilosophyArchetypeSchema = z.enum(CREATIVE_PHILOSOPHY_ARCHETYPES);
export type CanonicalCreativePhilosophyArchetype = z.infer<
  typeof canonicalCreativePhilosophyArchetypeSchema
>;
export const creativePhilosophyArchetypeSchema = z.enum(ALL_CREATIVE_PHILOSOPHY_ARCHETYPES);
export type CreativePhilosophyArchetype = z.infer<typeof creativePhilosophyArchetypeSchema>;

const LEGACY_PHILOSOPHY_ARCHETYPE_MAP: Readonly<
  Record<
    (typeof LEGACY_CREATIVE_PHILOSOPHY_ARCHETYPES)[number],
    CanonicalCreativePhilosophyArchetype
  >
> = {
  idea_theme: 'setting_collision',
  immersion_exp: 'theme_academy',
};
const CANONICAL_PHILOSOPHY_ARCHETYPE_SET: ReadonlySet<string> = new Set(
  CREATIVE_PHILOSOPHY_ARCHETYPES,
);

/** Normalize legacy or canonical creative philosophy archetype to one of the 6 canonical values. */
export function normalizeCreativePhilosophyArchetype(
  raw: CreativePhilosophyArchetype,
): CanonicalCreativePhilosophyArchetype {
  if (raw === 'idea_theme' || raw === 'immersion_exp') {
    return LEGACY_PHILOSOPHY_ARCHETYPE_MAP[raw];
  }
  return raw;
}

/** Normalize, filter invalid runtime values, deduplicate, and cap to at most 3 canonical entries. */
export function normalizeCreativePhilosophyArchetypes(
  raw?: readonly CreativePhilosophyArchetype[],
): CanonicalCreativePhilosophyArchetype[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const out: CanonicalCreativePhilosophyArchetype[] = [];
  const seen = new Set<CanonicalCreativePhilosophyArchetype>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const normalized: CanonicalCreativePhilosophyArchetype | undefined =
      item === 'idea_theme' || item === 'immersion_exp'
        ? LEGACY_PHILOSOPHY_ARCHETYPE_MAP[item]
        : CANONICAL_PHILOSOPHY_ARCHETYPE_SET.has(item)
          ? (item as CanonicalCreativePhilosophyArchetype)
          : undefined;
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
      if (out.length >= 3) break;
    }
  }
  return out;
}

export const OPENING_MODES = [
  'newbie_contract', // 新人签约/黄金三章强抓力开局
  'commercial_general', // 商业连载常规平衡开局
  'literary_freeform', // 文学/自由节奏慢热开局
] as const;
export const openingModeSchema = z.enum(OPENING_MODES);
export type OpeningMode = z.infer<typeof openingModeSchema>;

export const creativePhilosophyTriageNotesSchema = z.object({
  origin: z.string().max(400).optional(),
  enjoys: z.string().max(400).optional(),
  excels: z.string().max(400).optional(),
});
export type CreativePhilosophyTriageNotes = z.infer<typeof creativePhilosophyTriageNotesSchema>;

export const creativePhilosophySchema = z.object({
  archetypes: z.array(creativePhilosophyArchetypeSchema).max(3).optional(),
  volumeMixNotes: z.string().max(1200).optional(),
  controllingIdea: z.string().max(800).optional(),
  themePhrase: z.string().max(200).optional(),
  rawColloquialSeed: z.string().max(1200).optional(),
  triageNotes: creativePhilosophyTriageNotesSchema.optional(),
  authorConfirmed: z.boolean().optional(),
  targetClimaxAnchor: z.string().max(800).optional(),
  emotionalRedline: z.string().max(800).optional(),
  expressionLightSource: z.string().max(600).optional(),
  coreProseRubrics: z.array(z.string().min(1).max(200)).max(2).optional(),
  openingMode: openingModeSchema.optional(),
  characterDesignSchools: z.array(characterDesignSchoolIdSchema).max(2).optional(),
});
export type CreativePhilosophy = z.infer<typeof creativePhilosophySchema>;

// ── L2: Character Dramatic Bone & Four-Beat Journey ──

export const dramaticBoneSchema = z.object({
  physiology: z.string().max(500).optional(),
  sociology: z.string().max(500).optional(),
  psychology: z.string().max(500).optional(),
  dramaticFlaw: z.string().max(500).optional(),
  coreNeed: z.string().max(500).optional(),
});
export type DramaticBone = z.infer<typeof dramaticBoneSchema>;

export const fourBeatJourneySchema = z.object({
  origin: z.string().max(500).optional(),
  transition: z.string().max(500).optional(),
  turn: z.string().max(500).optional(),
  destination: z.string().max(500).optional(),
});
export type FourBeatJourney = z.infer<typeof fourBeatJourneySchema>;

// ── L3: Volume / Unit / Episode Box-Script Budget ──

export const DRAMATIC_BUDGETS = [
  'heavy_dramatize', // 重点剧场化展开（重场写透）
  'standard', // 标准叙事推进
  'functional_summary', // 功能性过场/压缩交代
] as const;
export const dramaticBudgetSchema = z.enum(DRAMATIC_BUDGETS);
export type DramaticBudget = z.infer<typeof dramaticBudgetSchema>;

export const boxScriptBudgetSchema = z.object({
  volumePhilosophyMix: z.string().max(800).optional(),
  activePhilosophyLens: z.array(creativePhilosophyArchetypeSchema).max(3).optional(),
  lensShiftReason: z.string().max(300).optional(),
  dipBeforeRise: z.string().max(800).optional(),
  heavyFocusSceneIds: z.array(z.string().min(1)).max(4).optional(),
  functionalSummaryNotes: z.string().max(1000).optional(),
  characterCausalBridges: z.string().max(1000).optional(),
  castCapacityMax: z.number().int().min(1).max(30).optional(),
});
export type BoxScriptBudget = z.infer<typeof boxScriptBudgetSchema>;

export const episodeDramaticBudgetSchema = z.object({
  dramaticBudget: dramaticBudgetSchema.optional(),
  activePhilosophyLens: z.array(creativePhilosophyArchetypeSchema).max(3).optional(),
  lensShiftReason: z.string().max(300).optional(),
});
export type EpisodeDramaticBudget = z.infer<typeof episodeDramaticBudgetSchema>;

// ── L4: Scene Execution Blueprint (Mounted on SceneNode.craftBlueprint) ──

export const SCENE_AUTHORED_BY_VALUES = [
  'author_discussion',
  'director_auto',
  'manual_ui',
] as const;
export const sceneAuthoredBySchema = z.enum(SCENE_AUTHORED_BY_VALUES);
export type SceneAuthoredBy = z.infer<typeof sceneAuthoredBySchema>;

export const scenePolaritySchema = z.object({
  entry: z.string().min(1).max(400),
  turnPoint: z.string().min(1).max(400),
  exit: z.string().min(1).max(400),
});
export type ScenePolarity = z.infer<typeof scenePolaritySchema>;

export const sceneScenario3x3Schema = z.object({
  functionNeed: z.string().max(500).optional(),
  physicalBlockingConstraint: z.string().max(500).optional(),
  spatialSymbolism: z.string().max(500).optional(),
  causalEcho: z.string().max(500).optional(),
});
export type SceneScenario3x3 = z.infer<typeof sceneScenario3x3Schema>;

export const PERFORMANCE_MOTIVATION_SOURCES = [
  'deus_ex_micro', // 微机械降神（绷紧→释放，核心在「神」但慎防露作者大手）
  'character_source', // 角色策源（整活/搞子角色推动场面，最自由）
  'plot_contrast', // 情节反转反差（借情境错位制造表演张力）
  'env_rule_trial', // 环境规则试错（群像 1..N-1 增色表演 + 第 N 次破局）
] as const;
export const performanceMotivationSourceSchema = z.enum(PERFORMANCE_MOTIVATION_SOURCES);
export type PerformanceMotivationSource = z.infer<typeof performanceMotivationSourceSchema>;

export const performanceMotivationSchema = z.object({
  source: performanceMotivationSourceSchema,
  beatHook: z.string().min(1).max(300),
  respectsStoryMotive: z.boolean().optional(),
});
export type PerformanceMotivation = z.infer<typeof performanceMotivationSchema>;

export const sceneStagingSchema = z.object({
  stageTonePermit: z.string().max(500).optional(),
  physicalBlockingProps: z.string().max(500).optional(),
  subtext: z.string().max(500).optional(),
  imageReveal: z.string().max(500).optional(),
  performanceMotivation: performanceMotivationSchema.optional(),
});
export type SceneStaging = z.infer<typeof sceneStagingSchema>;

export const sceneCadenceAndAnchorsSchema = z.object({
  rhythmWave: z.string().max(500).optional(),
  foilNoiseBuffer: z.string().max(500).optional(),
  doubleDutyBeat: z.string().max(500).optional(),
  climaxFreezeFrame: z.string().max(500).optional(),
});
export type SceneCadenceAndAnchors = z.infer<typeof sceneCadenceAndAnchorsSchema>;

export * from './screenwritingRelationCap';

export const sceneCraftBlueprintSchema = z.object({
  weight: dramaticBudgetSchema.optional(),
  activePhilosophyLens: z.array(creativePhilosophyArchetypeSchema).max(3).optional(),
  goal: z.string().max(600).optional(),
  obstacle: z.string().max(600).optional(),
  tacticShift: z.string().max(600).optional(),
  polarity: scenePolaritySchema.optional(),
  scenario3x3: sceneScenario3x3Schema.optional(),
  staging: sceneStagingSchema.optional(),
  cadenceAndAnchors: sceneCadenceAndAnchorsSchema.optional(),
  infoGapHook: sceneInfoGapHookSchema.optional(),
  relationAdvanceCap: relationAdvanceCapSchema.optional(),
  relationAdvanceCapNote: z.string().max(400).optional(),
  novelTranslationCues: z.array(z.string().min(1).max(300)).max(4).optional(),
  authoredBy: sceneAuthoredBySchema.optional(),
});
export type SceneCraftBlueprint = z.infer<typeof sceneCraftBlueprintSchema>;

// ── Prose Scale Calibration (Mounted on WritingRulesConfig.proseScaleCalibration) ──

export const EXPRESSION_LIGHT_MODES = [
  'popular_clarity', // 大众清晰直达
  'dramatic_immersion', // 剧场沉浸临场
  'literary_resonance', // 文学余味共鸣
  'custom', // 作者自定义光源
] as const;
export const expressionLightModeSchema = z.enum(EXPRESSION_LIGHT_MODES);
export type ExpressionLightMode = z.infer<typeof expressionLightModeSchema>;

export const PROSE_RULER_AXES = [
  'thickness', // 句段厚度与潜台词层次
  'space_camera', // 空间调度与镜头运动
  'speed_pacing', // 叙事速度与张弛节奏
  'performability_distance', // 表演感与叙事视距
  'paragraph_clarity', // 段落清晰度与信息承载
  'voice_restraint', // 叙述声音克制与去解释腔
] as const;
export const proseRulerAxisSchema = z.enum(PROSE_RULER_AXES);
export type ProseRulerAxis = z.infer<typeof proseRulerAxisSchema>;

export const proseTargetProjectionSchema = z.object({
  cadence: z.enum(['steady_cool', 'dynamic_surge']).optional(),
  distance: z.enum(['close_subjective', 'panoramic_detached']).optional(),
  thickness: z.enum(['single_direct', 'layered_subtext']).optional(),
});
export type ProseTargetProjection = z.infer<typeof proseTargetProjectionSchema>;

export const proseScaleCalibrationSchema = z.object({
  expressionLight: expressionLightModeSchema.optional(),
  customLightNote: z.string().max(600).optional(),
  primaryRulers: z.array(proseRulerAxisSchema).max(2).optional(),
  guardrailRuler: proseRulerAxisSchema.optional(),
  targetProjection: proseTargetProjectionSchema.optional(),
});
export type ProseScaleCalibration = z.infer<typeof proseScaleCalibrationSchema>;

// ── 1-Call Atomic Blueprint Commit Input Schema ──

export const blueprintConceptionPatchSchema = z.object({
  creativePhilosophy: creativePhilosophySchema.optional(),
  coreSellingPoint: z.string().max(1000).optional(),
  tone: z.string().max(400).optional(),
  taboos: z.array(z.string().min(1).max(300)).optional(),
  pinnedCraftGuideIds: z.array(z.string().min(1).max(160)).max(12).optional(),
  proseScaleCalibration: proseScaleCalibrationSchema.optional(),
});
export type BlueprintConceptionPatch = z.infer<typeof blueprintConceptionPatchSchema>;

export const blueprintCharacterBonePatchSchema = z.object({
  characterId: z.string().min(1),
  dramaticBone: dramaticBoneSchema.optional(),
  fourBeatJourney: fourBeatJourneySchema.optional(),
  /** Only honored for trusted `actor: 'author_ui'` callers; stripped/ignored for `agent_tool` / `story_sync`. */
  allowLockedOverwrite: z.boolean().optional(),
});
export type BlueprintCharacterBonePatch = z.infer<typeof blueprintCharacterBonePatchSchema>;

export const blueprintEpisodeBudgetPatchSchema = z.object({
  episodeId: z.string().min(1),
  dramaticBudget: dramaticBudgetSchema.optional(),
  activePhilosophyLens: z.array(creativePhilosophyArchetypeSchema).max(3).optional(),
  lensShiftReason: z.string().max(300).optional(),
  sceneRefs: z.array(z.string().min(1)).optional(),
  purpose: z.string().max(800).optional(),
  core_event: z.string().max(800).optional(),
  hook: z.string().max(600).optional(),
  emotional_beats: z.array(z.string().min(1).max(300)).optional(),
  pacing_beats: z.array(z.string().min(1).max(300)).optional(),
});
export type BlueprintEpisodeBudgetPatch = z.infer<typeof blueprintEpisodeBudgetPatchSchema>;

export const blueprintBoxScriptPatchSchema = z.object({
  phaseId: z.string().min(1).optional(),
  unitId: z.string().min(1).optional(),
  budget: boxScriptBudgetSchema.optional(),
  episodeUpdates: z.array(blueprintEpisodeBudgetPatchSchema).max(60).optional(),
});
export type BlueprintBoxScriptPatch = z.infer<typeof blueprintBoxScriptPatchSchema>;

export const blueprintSceneUpsertSchema = z.object({
  id: z.string().min(1),
  episodeId: z.string().min(1).optional(),
  title: z.string().min(1).max(200).optional(),
  summary: z.string().min(1).max(2000).optional(),
  storyTime: z.number().int().nonnegative().optional(),
  storyTimeLabel: z.string().max(160).optional(),
  presentationOrder: z
    .object({
      chapter: z.number().int().nonnegative(),
      pos: z.number().int().nonnegative(),
    })
    .optional(),
  lineTags: z.array(z.string().min(1)).optional(),
  role: z.enum(['normal', 'core-anchor', 'secondary-anchor', 'fork-point']).optional(),
  outcomeType: z.string().max(160).optional(),
  pacingRole: z.string().max(160).optional(),
  assetRefs: z.array(z.string().min(1)).optional(),
  location_refs: z.array(z.string().min(1)).optional(),
  craftBlueprint: sceneCraftBlueprintSchema.optional(),
});
export type BlueprintSceneUpsert = z.infer<typeof blueprintSceneUpsertSchema>;

export const blueprintDecisionPatchSchema = z.object({
  id: z.string().min(1).optional(),
  summary: z.string().min(1).max(600),
  reason: z.string().min(1).max(1200),
  risk: z.string().min(1).max(800),
  alternatives: z.array(z.string().min(1).max(400)).default([]),
  status: z.enum(['open', 'decided', 'superseded', 'dropped']).default('decided'),
  source: z
    .enum(['director', 'accept_as_truth', 'escalate_accepted', 'user', 'workbench'])
    .default('user'),
  relatedEpisodeId: z.string().min(1).optional(),
  landingState: z.string().max(400).optional(),
  sourceInquiryRunId: z.string().min(1).max(160).optional(),
});
export type BlueprintDecisionPatch = z.infer<typeof blueprintDecisionPatchSchema>;

export const blueprintCraftPreferenceItemSchema = z
  .object({
    content: z.string().min(1).max(1000),
    positiveReplacement: z.string().min(1).max(600).optional(),
    domain: z
      .enum([
        'prose_style',
        'narrative_craft',
        'character_voice',
        'world_canon',
        'opening_hook',
        'global_habit',
      ])
      .default('narrative_craft'),
    scope: z.enum(['chapter', 'project', 'global']).default('project'),
    ratingScope: z.enum(['general', 'adult_only']).default('general'),
    chapterId: z.string().min(1).optional(),
    entityRefs: z.array(z.string().min(1)).optional(),
    canonicalKey: z.string().min(1).max(160).optional(),
    locked: z.boolean().optional(),
  })
  .superRefine((item, ctx) => {
    if (item.scope === 'global' && item.ratingScope === 'adult_only') {
      ctx.addIssue({
        code: 'custom',
        path: ['scope'],
        message: 'adult_only craft preferences cannot use cross-book global scope',
      });
    }
  });
export type BlueprintCraftPreferenceItem = z.infer<typeof blueprintCraftPreferenceItemSchema>;

export const screenwritingBlueprintCommitInputSchema = z.object({
  conception: blueprintConceptionPatchSchema.optional(),
  characterBones: z.array(blueprintCharacterBonePatchSchema).max(30).optional(),
  boxScript: blueprintBoxScriptPatchSchema.optional(),
  scenes: z.array(blueprintSceneUpsertSchema).max(40).optional(),
  decision: blueprintDecisionPatchSchema.optional(),
  craftPreferences: z.array(blueprintCraftPreferenceItemSchema).max(20).optional(),
  sourceInquiryRunId: z.string().min(1).max(160).optional(),
});
export type ScreenwritingBlueprintCommitInput = z.infer<
  typeof screenwritingBlueprintCommitInputSchema
>;

/** Single-source deep-merge for partial `SceneNode.craftBlueprint` updates (prevents shallow-spread clobber). */
export function mergeSceneCraftBlueprint(
  existing: SceneCraftBlueprint | undefined,
  patch: SceneCraftBlueprint | undefined,
): SceneCraftBlueprint | undefined {
  if (!patch) return existing;
  if (!existing) return patch;
  const hasExplicitPolarity = Object.prototype.hasOwnProperty.call(patch, 'polarity');
  const nextPolarity = hasExplicitPolarity ? patch.polarity : existing.polarity;
  const merged: SceneCraftBlueprint = {
    ...existing,
    ...patch,
    ...(existing.scenario3x3 || patch.scenario3x3
      ? { scenario3x3: { ...(existing.scenario3x3 ?? {}), ...(patch.scenario3x3 ?? {}) } }
      : {}),
    ...(existing.staging || patch.staging
      ? { staging: { ...(existing.staging ?? {}), ...(patch.staging ?? {}) } }
      : {}),
    ...(existing.cadenceAndAnchors || patch.cadenceAndAnchors
      ? {
          cadenceAndAnchors: {
            ...(existing.cadenceAndAnchors ?? {}),
            ...(patch.cadenceAndAnchors ?? {}),
          },
        }
      : {}),
    ...(existing.infoGapHook || patch.infoGapHook
      ? { infoGapHook: { ...(existing.infoGapHook ?? {}), ...(patch.infoGapHook ?? {}) } }
      : {}),
  };
  if (nextPolarity !== undefined) {
    merged.polarity = nextPolarity;
  } else {
    delete merged.polarity;
  }
  return merged;
}

// ── Plan-vs-Draft 5-Signal Audit Verdict Schema ──

export const PLAN_VS_DRAFT_CLASSIFICATIONS = [
  'aligned',
  'organic_elevation',
  'execution_drift',
  'mixed',
] as const;
export const planVsDraftClassificationSchema = z.enum(PLAN_VS_DRAFT_CLASSIFICATIONS);
export type PlanVsDraftClassification = z.infer<typeof planVsDraftClassificationSchema>;

export const planVsDraftSignalStateSchema = z.enum(['pass', 'elevated', 'drifted', 'na']);
export type PlanVsDraftSignalState = z.infer<typeof planVsDraftSignalStateSchema>;

export const planVsDraftFiveSignalsSchema = z.object({
  goalAndObstacleHonor: planVsDraftSignalStateSchema,
  polarityTurnDelivered: planVsDraftSignalStateSchema,
  infoGapAndIronyIntact: planVsDraftSignalStateSchema,
  stagingAndBlockingGrounded: planVsDraftSignalStateSchema,
  voiceAndProseCalibrationMatch: planVsDraftSignalStateSchema,
});
export type PlanVsDraftFiveSignals = z.infer<typeof planVsDraftFiveSignalsSchema>;

export const sceneCraftAuditFindingSchema = z.object({
  sceneId: z.string().min(1),
  dimension: z.enum([
    'polarity',
    'goal_obstacle',
    'staging',
    'cadence',
    'info_gap',
    'novel_translation',
    'prose_scale',
    'character_bone',
  ]),
  classification: z.enum(['organic_elevation', 'execution_drift']),
  severity: z.enum(['info', 'warning', 'error']),
  evidence: z.string().min(1).max(800),
  recommendation: z.string().min(1).max(600),
});
export type SceneCraftAuditFinding = z.infer<typeof sceneCraftAuditFindingSchema>;

export const planVsDraftAuditVerdictSchema = z.object({
  chapterId: z.string().min(1).optional(),
  episodeId: z.string().min(1).optional(),
  classification: planVsDraftClassificationSchema,
  fiveSignals: planVsDraftFiveSignalsSchema,
  rationale: z.string().min(1).max(1200),
  organicElevationHighlights: z.array(z.string().min(1).max(400)).default([]),
  executionDriftBlockers: z.array(z.string().min(1).max(400)).default([]),
  sceneCraftFindings: z.array(sceneCraftAuditFindingSchema).default([]),
  recommendedAction: z.enum(['accept', 'accept_and_sync_plan', 'revise_draft', 'escalate_author']),
});
export type PlanVsDraftAuditVerdict = z.infer<typeof planVsDraftAuditVerdictSchema>;

// ── Wave 21A Philosophy Taxonomy Tables (labels, operational rules, EP11 signal rules) ──

export const PHILOSOPHY_ARCHETYPE_LABELS: Readonly<Record<CreativePhilosophyArchetype, string>> = {
  plot_drive: '剧情流（信息差/差异优势→行动→收获）',
  emotion_drive: '情绪流（压抑→释放情绪弧与红线驱动）',
  target_climax: '画靶流（名场面靶心→就近原则倒推）',
  setting_collision: '设定流（异质规则多极碰撞→定稿剃刀）',
  character_study: '人性旅程流（波×折曲线与人性纵深）',
  theme_academy: '学院派立意流（意短情长与主题统筹）',
  idea_theme: '设定流（兼容旧键 idea_theme）',
  immersion_exp: '学院派立意流（兼容旧键 immersion_exp）',
};

export const PHILOSOPHY_SHORT_LABELS: Readonly<
  Record<CanonicalCreativePhilosophyArchetype, string>
> = {
  plot_drive: '剧情流',
  emotion_drive: '情绪流',
  target_climax: '画靶流',
  setting_collision: '设定流',
  character_study: '人性旅程流',
  theme_academy: '学院派立意流',
};

export const PHILOSOPHY_OPERATIONAL_RULES: Readonly<
  Record<CanonicalCreativePhilosophyArchetype, readonly string[]>
> = {
  plot_drive: [
    '信息不对等/差异优势→行动→收获，以逻辑因果驱动看点',
    '不强行注水空洞情绪独白，情感起伏服从事件因果推进',
    '靠筹码置换与局势改写兑现爽点，禁无因巧合',
  ],
  emotion_drive: [
    '先定压抑→释放情绪弧线与情绪红线，再反推差异优势与冲突',
    '释放前须蓄压到位，严禁越过全书情绪红线破坏预期',
    '设定与信息差服务情绪张力，禁冗长说明冷却燃点/泪点',
  ],
  target_climax: [
    '就近原则（雪花法适配）：先推靶心前后一刻再逐圈外扩，禁过早堆孤立设定',
    '前戏零单一用途道具/角色整合，伏笔须多环复用',
    '控理解门槛≤1–2步、重质量反差，禁无聊说教稀释靶心',
  ],
  setting_collision: [
    '早期放开多极设定碰撞，忌过早自洽、显性禁硬套雪花法',
    '定稿期用奥卡姆剃刀狠剪冗余，防简单情节裹复杂设定',
    '单舞台只解一题，绝不把多余设定硬塞进同一舞台',
  ],
  character_study: [
    '波×折奇折律：优先1/3折，忌2折首尾雷同与≥4折反转疲劳',
    '长篇网文宜作单卷/支线多波嵌套，慎作孤立全书唯一主引擎',
    '聚焦事件推人物从A态向B态演变，结局靠趋势惯性留白',
  ],
  theme_academy: [
    '意短情长：1词–1句主题短句统筹，靠精致情节与审美定势兑现',
    '防文青病：禁拿文学批评指导创作、禁套公式求文学价值',
    '忌主题过度深埋或价值观骑脸说教',
  ],
};

export const PERFORMANCE_MOTIVATION_LABELS: Readonly<Record<PerformanceMotivationSource, string>> =
  {
    deus_ex_micro: '微机械降神',
    character_source: '角色策源',
    plot_contrast: '情节反转反差',
    env_rule_trial: '环境规则试错',
  };

export const COMPLEMENTARY_PHILOSOPHY_PAIR: Readonly<
  Record<CanonicalCreativePhilosophyArchetype, CanonicalCreativePhilosophyArchetype>
> = {
  plot_drive: 'emotion_drive',
  emotion_drive: 'plot_drive',
  target_climax: 'emotion_drive',
  setting_collision: 'plot_drive',
  character_study: 'theme_academy',
  theme_academy: 'character_study',
};

/** Narrative-engine signal table (strictly excludes bare genre tags per EP11 题材≠创作观). */
export const PHILOSOPHY_SIGNAL_RULES: ReadonlyArray<{
  archetype: CanonicalCreativePhilosophyArchetype;
  cues: readonly RegExp[];
  evidencePrefix: string;
}> = [
  {
    archetype: 'plot_drive',
    evidencePrefix: '命中剧情流驱动信号',
    cues: [
      /信息不对等|信息差|差异优势|先知优势/g,
      /步步为营|局中局|布局设局|提前布局|借势|筹码交换/g,
      /逻辑因果|因果链|推理破局|智斗|博弈|利用漏洞|以小博大|谋略|算计/g,
      /plot[- ]?drive|information asymmetry|tactical leverage|causal chain/gi,
    ],
  },
  {
    archetype: 'emotion_drive',
    evidencePrefix: '命中情绪流驱动信号',
    cues: [
      /压抑.{0,6}释放|先抑后扬|情绪曲线|情绪红线|情绪拉扯/g,
      /人前显圣|憋屈.{0,8}(?:爆发|反杀|打脸)|扬眉吐气|委屈.{0,8}爆发|羞辱.{0,8}反杀/g,
      /情绪宣泄|爽点|打脸爽感|虐心|意难平|催泪|燃点|共情拉满/g,
      /emotion[- ]?drive|emotional payoff|catharsis|emotional arc/gi,
    ],
  },
  {
    archetype: 'target_climax',
    evidencePrefix: '命中画靶流驱动信号',
    cues: [
      /名场面|靶心|先定高潮|高潮画面|定格画面|高燃一幕|震撼一幕|炸裂瞬间/g,
      /为了一碟醋|包饺子|节目效果|就近原则|倒推(?:前戏|结构|铺垫)/g,
      /先想到.{0,10}一幕|最想写.{0,10}(?:场面|一幕)|零单一用途|雪花法/g,
      /target[- ]?climax|set[- ]?piece|reverse[- ]?engineer/gi,
    ],
  },
  {
    archetype: 'setting_collision',
    evidencePrefix: '命中设定流驱动信号',
    cues: [
      /极端规则|规则碰撞|设定碰撞|异质环境|规则反噬|多极碰撞/g,
      /硬规则|规则漏洞|法则冲突|世界规则.{0,6}(?:冲突|逼迫|吞噬)|极端环境.{0,6}求生/g,
      /设定驱动|思想实验|社会实验|奥卡姆剃刀|超量创作/g,
      /setting[- ]?collision|rule collision|high[- ]?concept rule/gi,
    ],
  },
  {
    archetype: 'character_study',
    evidencePrefix: '命中人性旅程流驱动信号',
    cues: [
      /人性(?:转变|挣扎|波折|纵深|考验|弧光)|人物弧光|人物蜕变|人性旅程/g,
      /内心挣扎|道德困境|信念崩塌|自我怀疑|灵魂拷问|自我和解/g,
      /性格缺陷|从(?:善良|天真|理想|正义|克制|偏执|冷血|懦弱|麻木).{0,6}(?:沦为|蜕变为|变成)|(?:人性|人格|信念|底线).{0,4}(?:沦为|蜕变为)|堕落与救赎|救赎弧|波×折|奇折/g,
      /character[- ]?study|character arc|human nature|moral dilemma/gi,
    ],
  },
  {
    archetype: 'theme_academy',
    evidencePrefix: '命中学院派立意流驱动信号',
    cues: [
      /意短情长|主题短句|核心立意|主题统筹|以立意统筹/g,
      /社会隐喻|生活隐喻|寓言|时代切片|众生相|群像.{0,6}(?:主题|立意)/g,
      /价值叩问|存在意义|反战|讽刺|荒诞|审美定势|生活质感|现实隐喻/g,
      /theme[- ]?academy|thematic metaphor|allegory/gi,
    ],
  },
];

// ── EP18「脱字看形」Single-Source 10-Locale Typographic Skeleton Transformer ──

const TYPOGRAPHIC_SKELETON_CONTENT_RE = /[\p{L}\p{N}]/gu;

/**
 * Pure 0-LLM typographic skeleton transformer shared across Agent and UI (all 10 locales).
 * Masks letters and digits (CJK, Kana, Hangul, Latin+accents, Cyrillic) with `placeholderChar`
 * while preserving line breaks, quotes, whitespace, and punctuation.
 */
export function formatTextAsTypographicSkeleton(text: string, placeholderChar = '口'): string {
  if (!text) return '';
  const unit = Array.from(placeholderChar)[0] ?? '口';
  return text.replace(TYPOGRAPHIC_SKELETON_CONTENT_RE, unit);
}
