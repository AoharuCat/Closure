/** Independent second-eye Screenwriting & Prose Auditor running in parallel with multi-review. */
import {
  compileBookScreenwritingConstitution,
  compileChapterScreenwritingContext,
  formatSceneExecutionContractMarkdown,
  normalizeCreativePhilosophyArchetypes,
  PHILOSOPHY_SHORT_LABELS,
  planVsDraftAuditVerdictSchema,
  resolveEffectivePhilosophyLens,
  type AssetCard,
  type BookScreenwritingConstitution,
  type CanonicalCreativePhilosophyArchetype,
  type ChapterSceneExecutionContract,
  type CreativePhilosophy,
  type EffectivePhilosophyLensResolution,
  type EmotionCurve,
  type EpisodeOutline,
  type InfoReleaseMap,
  type ModelRef,
  type OutlineV2,
  type PlanVsDraftAuditVerdict,
  type ProseScaleCalibration,
  type SceneCraftAuditFinding,
  type SceneGraph,
  type ThinkingControl,
  type WritingRulesConfig,
} from '@closure/shared-contracts';
import {
  computeLiteraryStylometrics,
  splitNumberedParagraphs,
  type LiteraryStylometricsReport,
} from '../lint/aiSlopSixDimDetector';
import {
  alignExcerptToCompleteRhythmUnit,
  type AlignedRhythmUnitExcerpt,
} from '../lint/screenwritingProseScales';
import { buildCanonicalProsePatternSignature } from '../prose/boundedProseRevision';
import {
  DEFAULT_MICRO_PROBE_IDS,
  evaluateProseLightSourceIntentFitness,
  scanEpCraftProbes,
} from '../prose/negativeMicroProbe';
import type {
  AuthorProseIntentContext,
  EpCraftDeterministicProbesReport,
  ExpressionLightIntent,
  PrimaryProseRuler,
  ProseDefectKind,
  ProseIntentFitnessAssessment,
  SelfRevisionLessonCandidate,
} from '../prose/types';
import { selectCrossFamilyReviewModel } from '../runtime/taskModelRouting';
import {
  buildStyleYieldAuditNotice,
  hasRelaxedProseScaleDimensions,
  resolveRelaxedAuditDimensionsFromArtifacts,
} from '../runtime/tavernSovereignty';
import type { RunSnapshot } from '../contracts/run';
import { logger } from '../logger';
import type { GenerateFn } from './llm-node';
import { normalizeCreativeJsonEnvelope } from './safeJsonRepair';
import type { ReviewArtifact } from './chapter-nodes';
import { resolveRunAllowAdult } from './epistemicWorldPatchFallback';
import {
  compileConditionalFeedbackFromRun,
  extractChapterRuleOverrides,
  loadProjectWritingRulesSync,
} from '../writing-rules/projectRulesLoader';

export const SCREENWRITING_PROSE_AUDITOR_ARTIFACT_KEY = 'screenwriting_prose_audit' as const;
export const SELF_REVISION_LESSONS_ARTIFACT_KEY = 'self_revision_lesson_candidates' as const;

export interface ScreenwritingProseAuditResult {
  ok: boolean;
  degraded: boolean;
  error?: string;
  routingMode: 'cross_family_blind' | 'single_model_blind_isolated';
  writerFamily: string;
  reviewerFamily: string;
  modelRef?: ModelRef;
  verdict: PlanVsDraftAuditVerdict | null;
  l1Stylometrics: LiteraryStylometricsReport;
  intentFitness: ProseIntentFitnessAssessment;
  lessonCandidates: SelfRevisionLessonCandidate[];
  effectivePhilosophyLens?: EffectivePhilosophyLensResolution;
  epCraftProbes?: EpCraftDeterministicProbesReport;
  alignedExcerptWindow?: AlignedRhythmUnitExcerpt;
}

export interface RunScreenwritingProseAuditorInput {
  run: RunSnapshot;
  draftText: string;
  generate: GenerateFn;
  signal?: AbortSignal;
  defaultModelRef?: ModelRef;
  thinking?: ThinkingControl;
  writerModelRef?: ModelRef;
  previousDraftText?: string;
  revisionRound?: number;
  excerptRange?: { startOffset: number; endOffset: number; maxChars?: number };
  relaxedAuditDimensions?: readonly string[];
}

const AUDITOR_SYSTEM_PROMPT = [
  '你是独立、全新上下文的《编剧执行与文笔双目审查官》（screenwriting-prose-auditor）。',
  '把左侧「《全书编剧宪章》+《导演场次执行单》+生效创作观透镜+写手Phase1亮牌偏离+改稿前后Delta」与右侧「正文+L1文体/编剧标尺+Stage 2光源适配画像」对照，输出 5-Signal Plan-vs-Draft 裁决 JSON。',
  '铁律：①两阶段非评判表达光源与非互斥多尺度创作观：Stage 2 触发防误罚保护（popular_clarity/steady_cool/literary_freeform）或当前段位生效透镜为 plot_drive/setting_collision/theme_academy 时，严禁用情绪流单一标准误罚理性因果、早期设定多极碰撞或意短情长留白；②反紫散文红线：严禁偏好华丽形容词堆砌或段尾宏大升华，关注 EP20「以垫为主」反差垫底与 EP19 礼貌问答过场/EP22 伪进展旁白；',
  '③5-Signal：goalAndObstacleHonor（目标/阻力/变招摩擦与关系推进阀门 relationAdvanceCap：凡阀门为 hold/probe_only/leave_door_ajar 时，若正文提前泄压、强行破冰或越级突破关系防线必判 execution_drift）、polarityTurnDelivered（极性借事件反转非宣告）、infoGapAndIronyIntact（信息差/硬契约/addressMatrix称呼红线）、stagingAndBlockingGrounded（感官与潜台词斜写，禁「镜头推近/画面切到/特写/画外音」剧本腔与检讨书心理剖析）、voiceAndProseCalibrationMatch（L2七探针+L3盲评+EP18书面条理+EP22完整三感节奏单元边界契合光源）；',
  '④有机升格保护：正文优于蓝图且未破硬契约/作者锁时 classification="organic_elevation"，绝不标 execution_drift 阻塞；',
  '⑤改稿复核（round>=2）：仅确认真实净提升且保人设声线时在 verifiedLessons 输出教训条。',
  '仅输出单个 JSON 对象（零围栏/解释）：',
  '{"classification":"aligned|organic_elevation|execution_drift|mixed","fiveSignals":{"goalAndObstacleHonor":"pass|elevated|drifted|na","polarityTurnDelivered":"pass|elevated|drifted|na","infoGapAndIronyIntact":"pass|elevated|drifted|na","stagingAndBlockingGrounded":"pass|elevated|drifted|na","voiceAndProseCalibrationMatch":"pass|elevated|drifted|na"},"rationale":"...","organicElevationHighlights":["..."],"executionDriftBlockers":["..."],"sceneCraftFindings":[{"sceneId":"...","dimension":"polarity|goal_obstacle|staging|cadence|info_gap|novel_translation|prose_scale|character_bone","classification":"organic_elevation|execution_drift","severity":"info|warning|error","evidence":"...","recommendation":"..."}],"recommendedAction":"accept|accept_and_sync_plan|revise_draft|escalate_author","verifiedLessons":[{"defectKind":"...","subkind":"...","beforeExcerpt":"...","afterExcerpt":"...","rationale":"..."}]}',
].join('\n');

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const VALID_LESSON_DEFECT_KINDS = new Set<ProseDefectKind>(
  'purple_prose,dead_metaphor,summary_ending,abstract_emotion_telling,flat_cadence,voice_convergence,dry_screenplay,ai_cliche,cross_chapter_repetition,pov_pullback,thickness_center_hijack,dialogue_description_tug,static_exposition_stall,flat_polite_exchange,unprimed_emotion_flood,pseudo_transition_formula'.split(
    ',',
  ) as ProseDefectKind[],
);

function mapCalibrationToAuthorIntent(
  calibration: ProseScaleCalibration | undefined,
  creativeBrief: Record<string, unknown> | undefined,
  activePhilosophyLens?: readonly CanonicalCreativePhilosophyArchetype[],
): AuthorProseIntentContext | undefined {
  const philosophy = asRecord(creativeBrief?.creative_philosophy);
  const rawLight = calibration?.expressionLight;
  const expressionLight: ExpressionLightIntent | undefined =
    rawLight === 'popular_clarity' ||
    rawLight === 'dramatic_immersion' ||
    rawLight === 'literary_resonance' ||
    rawLight === 'custom'
      ? rawLight
      : calibration?.targetProjection?.cadence === 'steady_cool'
        ? 'steady_cool'
        : undefined;
  const rulerMap: Partial<Record<string, PrimaryProseRuler>> = {
    thickness: 'thickness',
    space_camera: 'space_camera',
    speed_pacing: 'pacing_speed',
    performability_distance: 'staging_distance',
    paragraph_clarity: 'clarity_structure',
  };
  const primaryRulers = (calibration?.primaryRulers ?? [])
    .map((r) => rulerMap[r])
    .filter((r): r is PrimaryProseRuler => Boolean(r));
  const emotionalRedline =
    typeof philosophy?.emotionalRedline === 'string' && philosophy.emotionalRedline.trim()
      ? philosophy.emotionalRedline.trim()
      : undefined;
  const lens =
    activePhilosophyLens && activePhilosophyLens.length > 0 ? [...activePhilosophyLens] : undefined;
  if (!expressionLight && primaryRulers.length === 0 && !emotionalRedline && !lens)
    return undefined;
  return {
    ...(expressionLight ? { expressionLight } : {}),
    ...(primaryRulers.length > 0 ? { primaryRulers } : {}),
    ...(emotionalRedline ? { emotionalRedline } : {}),
    ...(lens ? { activePhilosophyLens: lens } : {}),
  };
}

function buildPhilosophyAuditGuardrailBlock(
  lens: EffectivePhilosophyLensResolution,
  perSceneLensNotes: readonly string[] = [],
): string {
  if (lens.effectiveArchetypes.length === 0 && perSceneLensNotes.length === 0) return '';
  const labels = lens.effectiveArchetypes
    .map((a) => `${PHILOSOPHY_SHORT_LABELS[a]}(${a})`)
    .join(' + ');
  const switchNote = !lens.inherited
    ? `（由 ${lens.source} 局部切换；全书基线：${lens.bookBaseline.length ? lens.bookBaseline.join('+') : '未设'}）`
    : '（沿用全书基线）';
  const guardrails: string[] = [];
  const allRelevant = new Set<CanonicalCreativePhilosophyArchetype>([
    ...lens.effectiveArchetypes,
    ...lens.bookBaseline,
  ]);
  if (allRelevant.has('plot_drive')) {
    guardrails.push(
      '剧情流段位：以信息不对等/因果推演驱动看点，严禁按情绪流标准误罚克制铺陈或理性博弈。',
    );
  }
  if (allRelevant.has('setting_collision')) {
    guardrails.push('设定流段位：严禁把早期多极规则碰撞误判为吃书，且不强套雪花法。');
  }
  if (allRelevant.has('theme_academy')) {
    guardrails.push(
      '学院派立意流段位：尊重「意短情长」与审美留白，严禁以文学批评套话或强情绪爽文标准误罚。',
    );
  }
  return [
    `【当前段位生效创作观透镜（非互斥多尺度）】${labels || '按分场透镜'}${switchNote}`,
    ...perSceneLensNotes.map((n) => `- ${n}`),
    ...guardrails.map((g) => `- ${g}`),
  ].join('\n');
}

function resolveScreenwritingInputsFromRun(run: RunSnapshot) {
  const a = run.artifacts;
  const briefInput = asRecord(a['chapter_brief_input']);
  const episodeId = typeof briefInput?.episodeId === 'string' ? briefInput.episodeId : undefined;
  const chapterId = typeof briefInput?.chapterId === 'string' ? briefInput.chapterId : undefined;
  const creativeBrief = asRecord(a['creative_brief']);
  const writingRules = asRecord(a['writing_rules_config']) as
    | Partial<WritingRulesConfig>
    | undefined;
  const preConst = a['book_screenwriting_constitution'] as
    | BookScreenwritingConstitution
    | undefined;
  const constitutionMarkdown =
    preConst?.markdown ||
    compileBookScreenwritingConstitution({
      creativeBrief,
      writingRules,
      effectiveAuthorOpinionsBlock:
        typeof a['effective_author_opinions_block'] === 'string'
          ? a['effective_author_opinions_block']
          : typeof a['hindsight_author_opinions_block'] === 'string'
            ? a['hindsight_author_opinions_block']
            : undefined,
    }).markdown;

  const assetCards = Array.isArray(a['asset_cards']) ? (a['asset_cards'] as AssetCard[]) : [];
  const knownCharacterNames = assetCards
    .filter((c) => c?.type === 'character' && typeof c.name === 'string' && c.name.trim())
    .map((c) => c.name.trim())
    .slice(0, 20);

  let resolvedContract = a['chapter_screenwriting_contract'] as
    | ChapterSceneExecutionContract
    | undefined;
  let contractMarkdown =
    typeof a['scene_execution_contract_markdown'] === 'string'
      ? a['scene_execution_contract_markdown']
      : '';
  if (!resolvedContract && (a['scene_graph'] || a['episode_outlines'])) {
    resolvedContract = compileChapterScreenwritingContext({
      episodeId,
      chapterId,
      episodes: Array.isArray(a['episode_outlines'])
        ? (a['episode_outlines'] as EpisodeOutline[])
        : undefined,
      outline: asRecord(a['outline_v2']) as OutlineV2 | undefined,
      sceneGraph: a['scene_graph'] as SceneGraph | undefined,
      emotionCurve: a['emotion_curve'] as EmotionCurve | undefined,
      infoReleaseMap: a['info_release_map'] as InfoReleaseMap | undefined,
      assetCards,
      relationshipGraph: a['relationship_graph'] as
        | import('@closure/shared-contracts').RelationshipGraph
        | undefined,
      creativeBrief,
    });
  }
  if (!contractMarkdown && resolvedContract) {
    contractMarkdown = formatSceneExecutionContractMarkdown(resolvedContract);
  }

  const bookPhilosophy = asRecord(creativeBrief?.creative_philosophy) as
    | CreativePhilosophy
    | undefined;
  const scenesWithLens = (resolvedContract?.scenes ?? []).filter(
    (s) => (s.craftBlueprint?.activePhilosophyLens?.length ?? 0) > 0,
  );
  const aggregatedSceneLenses = normalizeCreativePhilosophyArchetypes(
    scenesWithLens.flatMap((s) => s.craftBlueprint?.activePhilosophyLens ?? []),
  );
  const perSceneLensNotes =
    scenesWithLens.length > 1
      ? scenesWithLens.map((s) => {
          const normalized = normalizeCreativePhilosophyArchetypes(
            s.craftBlueprint?.activePhilosophyLens,
          );
          return `分场 ${s.title ? `${s.title}(${s.sceneId})` : s.sceneId} 局部透镜：${normalized.map((a) => `${PHILOSOPHY_SHORT_LABELS[a]}(${a})`).join('+')}`;
        })
      : [];
  const activePhaseBudget = resolvedContract?.storyUnit?.boxScriptBudget?.activePhilosophyLens
    ?.length
    ? resolvedContract.storyUnit.boxScriptBudget
    : resolvedContract?.phase?.boxScriptBudget;
  const effectivePhilosophyLens = resolveEffectivePhilosophyLens({
    book: bookPhilosophy,
    phaseBudget: activePhaseBudget,
    episodeBudget: resolvedContract?.episode,
    scene:
      aggregatedSceneLenses.length > 0
        ? { activePhilosophyLens: aggregatedSceneLenses }
        : undefined,
  });

  const rawDeviations = Array.isArray(asRecord(a['research_brief'])?.deviations)
    ? (asRecord(a['research_brief'])!.deviations as unknown[])
    : [];
  const writerDeviations = rawDeviations
    .map((d) => {
      if (typeof d === 'string') return d.trim();
      const rec = asRecord(d);
      if (!rec) return '';
      return [
        typeof rec.point === 'string'
          ? rec.point
          : typeof rec.planPoint === 'string'
            ? rec.planPoint
            : '',
        typeof rec.reason === 'string'
          ? rec.reason
          : typeof rec.rationale === 'string'
            ? rec.rationale
            : '',
      ]
        .filter(Boolean)
        .join('：');
    })
    .filter((s) => s.length > 0)
    .slice(0, 8);

  return {
    constitutionMarkdown,
    contractMarkdown,
    chapterId,
    episodeId,
    knownCharacterNames,
    effectivePhilosophyLens,
    perSceneLensNotes,
    cadenceProjection: writingRules?.proseScaleCalibration?.targetProjection?.cadence,
    authorIntent: mapCalibrationToAuthorIntent(
      writingRules?.proseScaleCalibration,
      creativeBrief,
      effectivePhilosophyLens.effectiveArchetypes,
    ),
    writerDeviations,
  };
}

function extractVerifiedLessonsFromAudit(input: {
  rawParsed: Record<string, unknown>;
  chapterId?: string;
  beforeStylometrics?: LiteraryStylometricsReport;
  afterStylometrics: LiteraryStylometricsReport;
}): SelfRevisionLessonCandidate[] {
  const { rawParsed, chapterId, beforeStylometrics, afterStylometrics } = input;
  if (!beforeStylometrics) return [];
  const l1PenaltyDelta = Number(
    (beforeStylometrics.aiSlopCompositePenalty - afterStylometrics.aiSlopCompositePenalty).toFixed(
      2,
    ),
  );
  const scoreDelta = Number(
    (
      l1PenaltyDelta +
      (beforeStylometrics.purpleProsePenalty - afterStylometrics.purpleProsePenalty) * 0.5
    ).toFixed(2),
  );
  if (scoreDelta <= 0) return [];
  const rawLessons = Array.isArray(rawParsed.verifiedLessons) ? rawParsed.verifiedLessons : [];
  const out: SelfRevisionLessonCandidate[] = [];
  const nowIso = new Date().toISOString();
  for (let i = 0; i < rawLessons.length && out.length < 4; i += 1) {
    const rec = asRecord(rawLessons[i]);
    if (!rec) continue;
    const rawKind =
      typeof rec.defectKind === 'string' ? (rec.defectKind.trim() as ProseDefectKind) : 'ai_cliche';
    const defectKind: ProseDefectKind = VALID_LESSON_DEFECT_KINDS.has(rawKind)
      ? rawKind
      : 'ai_cliche';
    const beforeExcerpt = typeof rec.beforeExcerpt === 'string' ? rec.beforeExcerpt.trim() : '';
    const afterExcerpt = typeof rec.afterExcerpt === 'string' ? rec.afterExcerpt.trim() : '';
    if (!beforeExcerpt || !afterExcerpt || beforeExcerpt === afterExcerpt) continue;
    const subkind = typeof rec.subkind === 'string' ? rec.subkind.trim() : undefined;
    out.push({
      lessonId: `spa_${Date.now()}_${i + 1}`,
      ...(chapterId ? { chapterId } : {}),
      defectKind,
      patternSignature: buildCanonicalProsePatternSignature(defectKind, subkind),
      beforeExcerpt: beforeExcerpt.slice(0, 240),
      afterExcerpt: afterExcerpt.slice(0, 240),
      counterfactualDelta: {
        l1PenaltyDelta,
        pairwiseOutcome: 'improved',
        scoreDelta,
        voicePreserved: true,
      },
      verifiedImproved: true,
      rationale:
        (typeof rec.rationale === 'string' && rec.rationale.trim()) ||
        `改稿后 L1 缺陷罚分净降 ${scoreDelta}`,
      createdAt: nowIso,
    });
  }
  return out;
}

/** Run fresh-context independent Plan-vs-Draft & Screenwriting Prose Auditor via chain `deps.generate`. */
export async function runScreenwritingProseAuditor(
  input: RunScreenwritingProseAuditorInput,
): Promise<ScreenwritingProseAuditResult> {
  const {
    run,
    draftText,
    generate,
    signal,
    defaultModelRef,
    writerModelRef,
    previousDraftText,
    revisionRound,
    excerptRange,
  } = input;
  const ctx = resolveScreenwritingInputsFromRun(run);
  const alignedExcerptWindow = excerptRange
    ? alignExcerptToCompleteRhythmUnit(
        draftText,
        excerptRange.startOffset,
        excerptRange.endOffset,
        excerptRange.maxChars,
      )
    : undefined;
  const effectiveDraftText = alignedExcerptWindow ? alignedExcerptWindow.excerpt : draftText;
  const styloOpts = {
    knownCharacterNames: ctx.knownCharacterNames,
    ...(ctx.authorIntent?.expressionLight
      ? { expressionLight: ctx.authorIntent.expressionLight }
      : {}),
    ...(ctx.cadenceProjection ? { cadenceProjection: ctx.cadenceProjection } : {}),
  };
  const l1Stylometrics = computeLiteraryStylometrics(effectiveDraftText, styloOpts);
  const epCraftProbes = scanEpCraftProbes(effectiveDraftText);
  const intentFitness = evaluateProseLightSourceIntentFitness(
    l1Stylometrics.screenwritingScales.lightSourceProfile,
    ctx.authorIntent,
    l1Stylometrics.screenwritingScales,
  );
  const routing = selectCrossFamilyReviewModel({
    writerModelRef,
    preferredSlot: 'multi-review',
    candidates: defaultModelRef ? [defaultModelRef] : undefined,
  });
  const effectiveModelRef = routing.modelRef ?? defaultModelRef;
  const makeDegraded = (error: string): ScreenwritingProseAuditResult => ({
    ok: false,
    degraded: true,
    error,
    routingMode: routing.mode,
    writerFamily: routing.writerFamily,
    reviewerFamily: routing.reviewerFamily,
    modelRef: effectiveModelRef,
    verdict: null,
    l1Stylometrics,
    intentFitness,
    lessonCandidates: [],
    effectivePhilosophyLens: ctx.effectivePhilosophyLens,
    epCraftProbes,
    ...(alignedExcerptWindow ? { alignedExcerptWindow } : {}),
  });

  const numberedDraft = splitNumberedParagraphs(effectiveDraftText)
    .map((p) => `[${p.paragraphId}] ${p.text}`)
    .join('\n');
  const sc = l1Stylometrics.screenwritingScales;
  const epProbeDigest: string[] = [];
  if (epCraftProbes.flatPoliteExchange.detected)
    epProbeDigest.push(
      `- EP19 礼貌问答过场：${epCraftProbes.flatPoliteExchange.paragraphIds.join('/')}`,
    );
  if (epCraftProbes.unprimedEmotionFlood.detected)
    epProbeDigest.push(
      `- EP20 无垫底情感饱和：${epCraftProbes.unprimedEmotionFlood.paragraphIds.join('/')}`,
    );
  if (epCraftProbes.pseudoTransitionFormula.detected)
    epProbeDigest.push(
      `- EP22 伪进展旁白：${epCraftProbes.pseudoTransitionFormula.samples.join('、')}`,
    );
  const l1Digest = [
    `【L1 文体计量与编剧标尺（L2 探针：${DEFAULT_MICRO_PROBE_IDS.join(',')}）】`,
    `- CV=${l1Stylometrics.burstiness.cv} MTLD=${l1Stylometrics.lexicalDiversity.mtld} 修饰/动词=${l1Stylometrics.modifierLoad.modifierToVerbRatio} 紫散文=${l1Stylometrics.modifierLoad.purpleProseRiskScore}/100 套话=${l1Stylometrics.clicheDensityPerKilo}/千字`,
    `- 五标尺+EP18：人称拉远=${sc.povPronounPullbackRate} 对话描写拉扯=${sc.dialogueDescriptionTugCount} 静止解释=${sc.staticExpositionStallRatio} 三元均匀=${sc.triadUniformityScore} 聚集度=${sc.dialogueDescClusterScore ?? 1} 无氧特写=${sc.clauseNodeWaveProfile?.anaerobicCloseupCount ?? 0} 情绪标点=${sc.emotionalPunctuationDensity?.perKilo ?? 0}/千字${sc.emotionalPunctuationDensity?.restrainedStyleExempt ? '(冷稳豁免)' : ''}`,
    `- Stage1光源：${sc.lightSourceProfile.projectedImpression}｜Stage2适配：${intentFitness.verdict}${intentFitness.protectedFromFalsePenalty ? `（防误罚：${intentFitness.protectionReason}）` : ''}；${intentFitness.summary}`,
    ...epProbeDigest,
  ].join('\n');

  const trimmedPrev = previousDraftText?.trim() ?? '';
  const trimmedCurr = effectiveDraftText.trim();
  const revisionDeltaBlock =
    trimmedPrev && trimmedPrev !== trimmedCurr
      ? `【第 ${revisionRound ?? 2} 轮改稿前后对比（EP22 完整三感单元对齐）】\n- 改前：${alignExcerptToCompleteRhythmUnit(trimmedPrev, 0, Math.min(trimmedPrev.length, 1200), 1400).excerpt}\n- 改后：${alignExcerptToCompleteRhythmUnit(trimmedCurr, 0, Math.min(trimmedCurr.length, 1200), 1400).excerpt}`
      : '';
  const philosophyGuardBlock = buildPhilosophyAuditGuardrailBlock(
    ctx.effectivePhilosophyLens,
    ctx.perSceneLensNotes,
  );
  const styleYieldNotice = buildStyleYieldAuditNotice(
    input.relaxedAuditDimensions ?? resolveRelaxedAuditDimensionsFromArtifacts(run.artifacts),
  );
  const conditionalFeedbackBlock = compileConditionalFeedbackFromRun({
    artifacts: run.artifacts,
    applyTo: 'review',
    projectPath: run.projectPath,
    rulesConfig: loadProjectWritingRulesSync(run.projectPath, run.artifacts),
    chapterOverrides: extractChapterRuleOverrides(run.artifacts, {
      projectPath: run.projectPath,
      chapterId: ctx.chapterId,
      episodeId: ctx.episodeId,
    }),
    allowAdult: resolveRunAllowAdult(run, ctx.episodeId),
    chapterId: ctx.chapterId,
    episodeId: ctx.episodeId,
    includeEphemeralNote: run.artifacts['include_ephemeral_revision_note'] === true,
  }).promptBlock;

  const userContent = [
    ctx.constitutionMarkdown || '【全书编剧宪章】未配置（按常规小说叙事质量审计）',
    ctx.contractMarkdown || '【导演场次执行单】未配置（仅做 L1-L3 盲评与剧本腔检查）',
    ...(philosophyGuardBlock ? [philosophyGuardBlock] : []),
    ...(styleYieldNotice ? [styleYieldNotice] : []),
    ...(conditionalFeedbackBlock ? [conditionalFeedbackBlock] : []),
    ...(ctx.writerDeviations.length > 0
      ? [`【写手 Phase 1 亮牌偏离】\n${ctx.writerDeviations.map((d) => `- ${d}`).join('\n')}`]
      : []),
    ...(revisionDeltaBlock ? [revisionDeltaBlock] : []),
    l1Digest,
    `【待审正文（带 [P#] 段落编号${alignedExcerptWindow ? '，已按 EP22 完整三感单元对齐' : ''}）】\n${numberedDraft}`,
  ].join('\n\n');

  try {
    const res = await generate(
      [{ id: `spa-${Date.now()}`, role: 'user', content: userContent, createdAt: Date.now() }],
      AUDITOR_SYSTEM_PROMPT,
      [],
      signal ?? new AbortController().signal,
      {
        ...(effectiveModelRef ? { modelRef: effectiveModelRef } : {}),
        ...(input.thinking ? { thinking: input.thinking } : {}),
        lane: 'background',
        taskType: 'multi-review',
      },
    );
    const envelope = normalizeCreativeJsonEnvelope<Record<string, unknown>>(res.content, {
      root: 'object',
      maxChars: 120_000,
    });
    if (!envelope.ok || !envelope.value) return makeDegraded('auditor-invalid-json');
    const parsed = planVsDraftAuditVerdictSchema.safeParse({
      ...(ctx.chapterId ? { chapterId: ctx.chapterId } : {}),
      ...(ctx.episodeId ? { episodeId: ctx.episodeId } : {}),
      ...envelope.value,
    });
    if (!parsed.success)
      return makeDegraded(
        `auditor-schema-mismatch:${parsed.error.issues[0]?.message ?? 'unknown'}`,
      );
    const beforeStylometrics = previousDraftText?.trim()
      ? computeLiteraryStylometrics(previousDraftText, styloOpts)
      : undefined;
    const lessonCandidates = extractVerifiedLessonsFromAudit({
      rawParsed: envelope.value,
      chapterId: ctx.chapterId,
      beforeStylometrics,
      afterStylometrics: l1Stylometrics,
    });
    return {
      ok: true,
      degraded: false,
      routingMode: routing.mode,
      writerFamily: routing.writerFamily,
      reviewerFamily: routing.reviewerFamily,
      modelRef: effectiveModelRef,
      verdict: parsed.data,
      l1Stylometrics,
      intentFitness,
      lessonCandidates,
      effectivePhilosophyLens: ctx.effectivePhilosophyLens,
      epCraftProbes,
      ...(alignedExcerptWindow ? { alignedExcerptWindow } : {}),
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.warn(
      { err: msg },
      'screenwritingProseAuditor: degraded gracefully without blocking primary review',
    );
    return makeDegraded(msg);
  }
}

// ── Precedence-Ordered Dual-Review Merger (AuthorLock/HardContract > StoryConsistency > SceneCraft > ProseCraft) ──

type FindingItem = ReviewArtifact['dimensions'][number]['findings'][number];

function findingPrecedenceRank(dimName: string, subClass: string | undefined): number {
  const d = dimName.toLowerCase();
  const s = (subClass ?? '').toLowerCase();
  if (
    d === 'contract' ||
    s.startsWith('contract.') ||
    s.includes('authorlock') ||
    s.includes('author_lock')
  )
    return 4;
  if (
    d === 'consistency' ||
    d === 'info-gap' ||
    d === 'promise-landing' ||
    d === 'decision' ||
    d === 'authenticity'
  )
    return 3;
  if (d === 'scene-craft-fidelity' || s.startsWith('scenecraft.')) return 2;
  return 1;
}

const normSnippetKey = (quote: string): string =>
  quote
    .replace(/[\s「」『』“”"'，。！？、；：,.!?]/g, '')
    .slice(0, 24)
    .toLowerCase();

function mapAuditorFinding(
  f: SceneCraftAuditFinding,
  options?: {
    protectedFromFalsePenalty?: boolean;
    authorLockedSceneIds?: ReadonlySet<string>;
    styleYieldRelaxed?: boolean;
  },
): { dimName: string; finding: FindingItem; isAuthorLockClash: boolean } {
  const isProse = f.dimension === 'prose_scale' || f.dimension === 'novel_translation';
  const prefix = isProse ? 'ProseCraft' : 'SceneCraft';
  const dimName = 'scene-craft-fidelity';
  const quote =
    f.evidence.match(/[「“"『]([^」”"』]{2,120})[」”"』]/)?.[1]?.trim() || f.evidence.slice(0, 80);
  const para = f.evidence.match(/\[?(P\d+)\]?/i)?.[1]?.toUpperCase();
  const location = para ? `${para} (${f.sceneId})` : f.sceneId;

  if (f.classification === 'organic_elevation') {
    return {
      dimName,
      isAuthorLockClash: false,
      finding: {
        subClass: `${prefix}.organic_elevation.${f.dimension}`,
        severity: 'info',
        quote,
        location,
        explanation: `[organic_elevation] ${f.evidence}｜建议保留并同步计划：${f.recommendation}`,
      },
    };
  }
  const yieldedByTavernStyle = Boolean(options?.styleYieldRelaxed && f.dimension === 'prose_scale');
  const suppressedProse =
    yieldedByTavernStyle ||
    Boolean(options?.protectedFromFalsePenalty && f.dimension === 'prose_scale');
  const isAuthorLockClash = Boolean(
    options?.authorLockedSceneIds?.has(f.sceneId) && f.severity === 'error' && !isProse,
  );
  const severity: 'block' | 'warn' | 'info' = suppressedProse
    ? 'info'
    : f.severity === 'error'
      ? 'block'
      : f.severity === 'warning'
        ? 'warn'
        : 'info';
  return {
    dimName,
    isAuthorLockClash,
    finding: {
      subClass: isAuthorLockClash
        ? `AuthorLock.${prefix}.${f.dimension}`
        : `${prefix}.${f.dimension}`,
      severity,
      quote,
      location,
      explanation: yieldedByTavernStyle
        ? `[酒馆文风礼让] ${f.evidence}`
        : suppressedProse
          ? `[光源防误罚保护] ${f.evidence}`
          : `${f.evidence}｜改法：${f.recommendation}`,
    },
  };
}

/** Merge primary Reader-Audit + independent auditor into ONE deduplicated `review.latest`. */
export function mergeDualReviewResults(
  primaryReport: ReviewArtifact,
  auditorResult: ScreenwritingProseAuditResult | null | undefined,
  options?: {
    authorLockedSceneIds?: ReadonlySet<string>;
    relaxedAuditDimensions?: readonly string[];
  },
): ReviewArtifact {
  if (!auditorResult || !auditorResult.ok || !auditorResult.verdict) return primaryReport;
  const verdict = auditorResult.verdict;
  const dimMap = new Map<string, FindingItem[]>();
  const bestRankByAnchor = new Map<string, { rank: number; dimName: string; item: FindingItem }>();

  for (const dim of primaryReport.dimensions) {
    const cloned = dim.findings.map((f) => ({ ...f }));
    dimMap.set(dim.name, cloned);
    for (let i = 0; i < cloned.length; i += 1) {
      const f = cloned[i]!;
      const key = normSnippetKey(f.quote);
      if (!key) continue;
      const rank = findingPrecedenceRank(dim.name, f.subClass);
      const prev = bestRankByAnchor.get(key);
      if (!prev || rank > prev.rank)
        bestRankByAnchor.set(key, { rank, dimName: dim.name, item: f });
    }
  }

  const styleYieldRelaxed = hasRelaxedProseScaleDimensions(options?.relaxedAuditDimensions);
  let hasAuthorLockEscalation = false;
  let hasBlockingDrift = false;
  let hasWarnDrift = false;
  for (const af of verdict.sceneCraftFindings) {
    const mapped = mapAuditorFinding(af, {
      protectedFromFalsePenalty: auditorResult.intentFitness.protectedFromFalsePenalty,
      authorLockedSceneIds: options?.authorLockedSceneIds,
      styleYieldRelaxed,
    });
    const key = normSnippetKey(mapped.finding.quote);
    const incomingRank = findingPrecedenceRank(mapped.dimName, mapped.finding.subClass);
    const existing = key ? bestRankByAnchor.get(key) : undefined;
    if (existing && existing.rank >= incomingRank) continue;
    if (existing && existing.rank < incomingRank) {
      const lowerList = dimMap.get(existing.dimName);
      const idx = lowerList ? lowerList.indexOf(existing.item) : -1;
      if (idx >= 0) lowerList!.splice(idx, 1);
    }
    const list = dimMap.get(mapped.dimName) ?? [];
    list.push(mapped.finding);
    dimMap.set(mapped.dimName, list);
    if (key)
      bestRankByAnchor.set(key, {
        rank: incomingRank,
        dimName: mapped.dimName,
        item: mapped.finding,
      });
    if (af.classification === 'execution_drift') {
      hasAuthorLockEscalation ||= mapped.isAuthorLockClash;
      hasBlockingDrift ||= mapped.finding.severity === 'block';
      hasWarnDrift ||= mapped.finding.severity === 'warn';
    }
  }
  let mergedVerdict: ReviewArtifact['verdict'] = primaryReport.verdict;
  if (hasAuthorLockEscalation || verdict.recommendedAction === 'escalate_author')
    mergedVerdict = 'escalate';
  else if (
    mergedVerdict === 'pass' &&
    (hasBlockingDrift || (hasWarnDrift && verdict.recommendedAction === 'revise_draft'))
  )
    mergedVerdict = 'revise';
  const reasons = [
    ...primaryReport.reasons,
    ...(verdict.classification === 'organic_elevation' &&
    verdict.organicElevationHighlights.length > 0
      ? [`[双目审稿·有机升格] ${verdict.organicElevationHighlights.join('；')}`]
      : []),
    ...(verdict.executionDriftBlockers.length > 0
      ? [`[双目审稿·执行走偏] ${verdict.executionDriftBlockers.join('；')}`]
      : []),
    `[双目审稿·5-Signal(${auditorResult.routingMode})] classification=${verdict.classification} action=${verdict.recommendedAction}：${verdict.rationale}`,
  ];

  return {
    ...primaryReport,
    verdict: mergedVerdict,
    summary: primaryReport.summary
      ? `${primaryReport.summary}｜双目审稿：${verdict.classification}（${verdict.recommendedAction}）`
      : verdict.rationale,
    dimensions: Array.from(dimMap.entries())
      .filter(([, fs]) => fs.length > 0)
      .map(([name, findings]) => ({ name, findings })),
    reasons,
  };
}
