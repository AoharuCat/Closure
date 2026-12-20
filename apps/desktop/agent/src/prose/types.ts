/**
 * Wave 19A: L1–L4 Hybrid AI Prose Judge & Bounded Surgical Revision Contracts (`prose/types.ts`)
 */

import type {
  ConditionalFeedbackRule,
  CreativePhilosophyArchetype,
} from '@closure/shared-contracts';
import type { SurgicalPolishGuardConfig } from './surgicalPolishGuard';
import type {
  DialogueVoiceConvergenceReport,
  FiveChapterDriftReport,
} from '../lint/proseDriftAndVoiceLedger';
import type {
  LiteraryStylometricsReport,
  PseudoTransitionFormulaReport,
  PseudoTransitionHit,
} from '../lint/aiSlopSixDimDetector';
import type {
  AlignedRhythmUnitExcerpt,
  ClauseNodeWaveProfile,
  DialogueDescClusterProfile,
  DialogueLengthAsymmetryShiftMetrics,
  EmotionalPunctuationDensityMetrics,
  LightSourceDistribution,
  LightSourceIntensity,
  LightSourceParagraphEndingTendency,
  LightSourcePrimaryOrientation,
  LightSourceProjectionProfile,
  ScreenwritingProseScalesReport,
} from '../lint/screenwritingProseScales';

export type {
  AlignedRhythmUnitExcerpt,
  ClauseNodeWaveProfile,
  DialogueDescClusterProfile,
  DialogueLengthAsymmetryShiftMetrics,
  EmotionalPunctuationDensityMetrics,
  LightSourceDistribution,
  LightSourceIntensity,
  LightSourceParagraphEndingTendency,
  LightSourcePrimaryOrientation,
  LightSourceProjectionProfile,
  PseudoTransitionFormulaReport,
  PseudoTransitionHit,
  ScreenwritingProseScalesReport,
};

export type ProseLanguage = 'zh' | 'en';

export type ProseAnchorTier =
  | 'S_master_precise'
  | 'A_commercial_vivid'
  | 'B_competent_plain'
  | 'C_ai_fluent_flat'
  | 'D_purple_prose_trap';

export interface ProseCalibrationAnchor {
  id: string;
  tier: ProseAnchorTier;
  language: ProseLanguage;
  title: string;
  /** 1 = highest quality (`S_master_precise`), 5 = lowest (`D_purple_prose_trap` trap). */
  expectedRank: number;
  targetScoreBand: readonly [number, number];
  /** Explicit anti-bias warning (especially for `D_purple_prose_trap`). */
  trapWarning?: string;
  excerpt: string;
  craftRationale: string;
}

export type ModelFamily =
  | 'anthropic'
  | 'google'
  | 'openai'
  | 'deepseek'
  | 'qwen'
  | 'glm'
  | 'moonshot'
  | 'xai'
  | 'meta'
  | 'mistral'
  | 'local'
  | 'unknown';

export interface JudgeModelCandidate {
  keyId: string;
  modelId: string;
  provider?: string;
  family?: ModelFamily;
  label?: string;
  /** Higher number = preferred when multiple cross-family candidates exist. */
  priority?: number;
}

export interface CrossFamilyJudgeRoutingInput {
  writerModel?: {
    keyId?: string;
    modelId: string;
    provider?: string;
    family?: ModelFamily;
  };
  availableModels: readonly JudgeModelCandidate[];
  preferredCrossFamilies?: readonly ModelFamily[];
}

export interface CrossFamilyJudgeRoutingResult {
  mode: 'cross_family_blind' | 'single_model_blind_isolated';
  writerFamily: ModelFamily;
  judgeFamily: ModelFamily;
  selectedModel: JudgeModelCandidate | null;
  /** Always true: outline and author chat bias are strictly stripped from judge input. */
  isolatedBlindContext: true;
  reason: string;
}

export type ProseDefectKind =
  | 'purple_prose'
  | 'dead_metaphor'
  | 'summary_ending'
  | 'abstract_emotion_telling'
  | 'flat_cadence'
  | 'voice_convergence'
  | 'dry_screenplay'
  | 'ai_cliche'
  | 'cross_chapter_repetition'
  | 'pov_pullback'
  | 'thickness_center_hijack'
  | 'dialogue_description_tug'
  | 'static_exposition_stall'
  | 'flat_polite_exchange'
  | 'unprimed_emotion_flood'
  | 'pseudo_transition_formula';

/** Wave 19B: Author-declared expression light-source intent (prevents mis-penalizing popular/steady-cool prose). */
export type ExpressionLightIntent =
  | 'popular_clarity'
  | 'dramatic_immersion'
  | 'literary_resonance'
  | 'steady_cool'
  | 'custom';

/** Wave 19B: 1–2 primary cognitive prose rubrics selected by the author before drafting. */
export type PrimaryProseRuler =
  | 'thickness'
  | 'space_camera'
  | 'pacing_speed'
  | 'staging_distance'
  | 'clarity_structure';

export interface AuthorProseIntentContext {
  expressionLight?: ExpressionLightIntent;
  primaryRulers?: readonly PrimaryProseRuler[];
  emotionalRedline?: string;
  intentionalPacingNote?: string;
  /** Wave 21A: Active non-exclusive multi-scale philosophy lens (`scene > episode > phase > book`). */
  activePhilosophyLens?: readonly CreativePhilosophyArchetype[];
}

export type ProseIntentFitnessVerdict = 'aligned' | 'partial_drift' | 'misaligned' | 'uncalibrated';

/** Stage 2 of the Two-Stage Non-Judgmental Light-Source Projection Lens. */
export interface ProseIntentFitnessAssessment {
  declaredLight: ExpressionLightIntent | null;
  declaredRulers: PrimaryProseRuler[];
  verdict: ProseIntentFitnessVerdict;
  /** True when Stage 2 explicitly shields popular_clarity / steady_cool prose from literary/excitement false penalties. */
  protectedFromFalsePenalty: boolean;
  protectionReason?: string;
  axisAlignmentNotes: string[];
  surgicalEntryPoints: string[];
  summary: string;
}

/** Wave 19B: 7 selectable L2 evidence micro-probes (expanded from 5 in Wave 19A). */
export const PROSE_MICRO_PROBE_IDS = [
  'adjective_strip_survival',
  'voice_mask_distinction',
  'line_level_defects',
  'dramatic_polarity_balance',
  'voice_convergence_guard',
  'thickness_center_shift',
  'performability_camera_distance',
] as const;

export type ProseMicroProbeId = (typeof PROSE_MICRO_PROBE_IDS)[number];

/** Probe 6: 4-tier semantic thickness & anti-center-hijack + six-color grouping clarity. */
export interface ThicknessCenterShiftProbeResult {
  /** 1 = surface only, 2 = surface+metaphor, 3 = drifted/hijacked layer, 4 = Gu Long multi-layer preserving surface center. */
  estimatedTier: 1 | 2 | 3 | 4;
  centerHijackDetected: boolean;
  sixColorGroupingClarity: 'clear' | 'mixed' | 'fragmented';
  regroupingSuggestions: string[];
  verdict: string;
}

/** Probe 7: Director performability, awkward dialogue rhythm & description-to-dialogue opportunities. */
export interface PerformabilityCameraDistanceProbeResult {
  directorPerformability: 'high' | 'moderate' | 'stiff';
  awkwardDialogueLines: string[];
  descriptionToDialogueOpportunities: string[];
  cameraDistancePullbacks: string[];
  /** Wave 21A EP19: Consecutive polite Q&A info-dump exchanges lacking performance motivation. */
  flatPoliteExchanges?: string[];
  verdict: string;
}

export interface FlatPoliteExchangeSpan {
  paragraphIds: string[];
  turnCount: number;
  sample: string;
  rewriteHint: string;
}

export interface FlatPoliteExchangeReport {
  detected: boolean;
  exchanges: FlatPoliteExchangeSpan[];
  paragraphIds: string[];
}

export interface UnprimedEmotionFloodHit {
  paragraphId: string;
  matchedTerms: string[];
  rewriteHint: string;
}

export interface UnprimedEmotionFloodReport {
  detected: boolean;
  hits: UnprimedEmotionFloodHit[];
  paragraphIds: string[];
}

export interface EpCraftDeterministicProbesReport {
  flatPoliteExchange: FlatPoliteExchangeReport;
  unprimedEmotionFlood: UnprimedEmotionFloodReport;
  pseudoTransitionFormula: PseudoTransitionFormulaReport;
}

export interface ProseEvidenceItem {
  defectKind: ProseDefectKind;
  paragraphId?: string;
  originalSentence: string;
  diagnosis: string;
  surgicalRewriteSample: string;
  severity: 'high' | 'medium' | 'low';
}

export interface ProseMicroProbeReport {
  /** Test 1: Adjective-strip survival test (does concrete action/noun backbone survive?). */
  adjectiveStripSurvival: {
    passed: boolean;
    survivalRatio: number;
    verdict: string;
    weakSentences: string[];
  };
  /** Test 2: Mask-speaker-name voice distinction test. */
  voiceMaskDistinction: {
    passed: boolean;
    distinguishableRatio: number;
    verdict: string;
    blurredPairs: string[];
  };
  /** Test 3: Line-level dead metaphors / summary endings / abstract emotion telling with rewrite pairs. */
  lineLevelDefects: ProseEvidenceItem[];
  /** Test 4: Screenplay polarity shift (+/-) × anti-dry-screenplay dual clamp. */
  dramaticPolarityBalance: {
    polarityShifts: number;
    screenplayDrynessRisk: 'low' | 'medium' | 'high';
    verdict: string;
  };
  summaryVerdict: string;
  /** Wave 19B: Which of the 7 micro-probes were requested for this pass. */
  enabledProbes?: ProseMicroProbeId[];
  /** Wave 19B Stage 1: Non-judgmental 4-axis objective light-source projection. */
  lightSourceProjection?: LightSourceProjectionProfile;
  /** Wave 19B Stage 2: Fitness assessment against author's declared expression light & primary rulers. */
  intentFitness?: ProseIntentFitnessAssessment;
  /** Wave 19B Probe 6: 4-tier thickness & anti-center-hijack + six-color paragraph grouping clarity. */
  thicknessCenterShift?: ThicknessCenterShiftProbeResult;
  /** Wave 19B Probe 7: Director performability, awkward dialogue rhythm & description-to-dialogue cues. */
  performabilityCameraDistance?: PerformabilityCameraDistanceProbeResult;
  /** Wave 21A: Deterministic 0-LLM EP19/EP20/EP22 craft probe findings. */
  epCraftProbes?: EpCraftDeterministicProbesReport;
  /** Wave 21A EP22: Aligned complete 3-sense unit window when reviewing a local excerpt. */
  alignedExcerptWindow?: AlignedRhythmUnitExcerpt;
}

export type PairwiseOutcome = 'A' | 'B' | 'tie';

export interface PairwiseSinglePassResult {
  winner: PairwiseOutcome;
  confidence: number;
  rationale: string;
  purpleProseTrapTriggered?: boolean;
}

export interface DualOrderPairwiseResult {
  itemAId: string;
  itemBId: string;
  /** Winner when presented as (A first, B second), in canonical coordinates. */
  forwardWinner: PairwiseOutcome;
  /** Winner when presented as (B first, A second), mapped back to canonical A/B/tie coordinates. */
  reversedWinner: PairwiseOutcome;
  /** True when forward and reversed passes contradicted each other (position bias neutralized). */
  positionBiasDetected: boolean;
  finalWinner: PairwiseOutcome;
  confidence: number;
  rationale: string;
}

export interface BradleyTerryComparisonEdge {
  itemAId: string;
  itemBId: string;
  winner: PairwiseOutcome;
  weight?: number;
}

export interface BradleyTerryItemScore {
  id: string;
  /** Raw Bradley-Terry strength parameter (mean-normalized around 1.0). */
  strength: number;
  /** Log-strength logit (`ln(strength)`). */
  logit: number;
  /** Continuous [0..100] score avoiding 7.5–8.5 Likert collapse. */
  normalizedScore: number;
  /** 1-based rank (1 = strongest). */
  rank: number;
  wins: number;
  losses: number;
  ties: number;
}

export interface ProseJudgeLlmRequest {
  system: string;
  user: string;
  model: JudgeModelCandidate | null;
  purpose: 'l2_micro_probe' | 'l3_pairwise' | 'l4_surgical_patch';
  temperature?: number;
}

/** Injectable LLM runner (tests pass deterministic fakes; production wires `generateOneShot`). */
export type ProseJudgeLlmRunner = (request: ProseJudgeLlmRequest) => Promise<string>;

export interface ProseJudgeVerdict {
  candidateId: string;
  language: ProseLanguage;
  routing: CrossFamilyJudgeRoutingResult;
  l1Stylometrics: LiteraryStylometricsReport;
  l1Penalty: number;
  l2MicroProbe?: ProseMicroProbeReport | null;
  l3AnchorComparisons: DualOrderPairwiseResult[];
  bradleyTerryRanking: BradleyTerryItemScore[];
  rawBradleyTerryScore: number;
  /** Final 0..100 composite score after L1 penalty & purple-prose trap suppression. */
  finalScore: number;
  estimatedTier: ProseAnchorTier;
  purpleProseTrapPenaltyApplied: boolean;
  summary: string;
}

export interface SelfRevisionCounterfactualDelta {
  /** Positive = L1 deterministic slop/purple penalty decreased. */
  l1PenaltyDelta: number;
  pairwiseOutcome: 'improved' | 'tie' | 'regressed';
  /** Positive = overall score improved. */
  scoreDelta: number;
  voicePreserved: boolean;
}

/**
 * Structured lesson emitted ONLY when a surgical prose revision is counterfactually verified
 * to improve quality without flattening voice — directly consumable by Wave 19B Hindsight
 * `recordSelfRevisionLesson`.
 */
export interface SelfRevisionLessonCandidate {
  lessonId: string;
  chapterId?: string;
  defectKind: ProseDefectKind;
  patternSignature: string;
  beforeExcerpt: string;
  afterExcerpt: string;
  counterfactualDelta: SelfRevisionCounterfactualDelta;
  verifiedImproved: true;
  rationale: string;
  createdAt: string;
}

export interface ProseRevisionPassRecord {
  passIndex: number;
  targetParagraphIds: string[];
  accepted: boolean;
  rolledBackReason?: string;
  beforeScore: number;
  afterScore: number;
  scoreDelta: number;
  l1PenaltyDelta: number;
  pairwiseResult?: DualOrderPairwiseResult;
  voicePreserved: boolean;
  diffs: Array<{ paragraphId: string; before: string; after: string }>;
}

export interface BoundedProseRevisionOptions {
  chapterId?: string;
  text: string;
  language?: ProseLanguage;
  /** Default true (Branch 3 = B: enabled by default across all chapters). */
  enabled?: boolean;
  /** Default 2; strictly hard-capped at 2 (`HARD_MAX_REVISION_PASSES = 2`). */
  maxPasses?: number;
  /** Explicit exemption for experimental / freeform literary prose. */
  literaryFreeform?: boolean;
  /** Explicit author manual-preserve exemption. */
  manualPreserve?: boolean;
  styleCardContext?: string;
  knownCharacterNames?: readonly string[];
  ignoreTerms?: readonly string[];
  voiceConvergenceReport?: DialogueVoiceConvergenceReport;
  fiveChapterDriftReport?: FiveChapterDriftReport;
  routingInput?: CrossFamilyJudgeRoutingInput;
  /** Anchor tiers used during L3 pairwise calibration (default all 5). */
  calibrationTiers?: readonly ProseAnchorTier[];
  /** Maximum defect paragraphs patched per pass (default 4, prevents full-chapter rewrite). */
  maxParagraphsPerPass?: number;
  /** Optional score threshold above which clean prose skips revision (default 84). */
  cleanScoreThreshold?: number;
  /** Whether to run L2 micro-probe on each pass (default true). */
  runMicroProbe?: boolean;
  /** Optional opt-out for automatic surgical rewriting (default true). */
  autoRewrite?: boolean;
  /** Additional protected entity names (locations, items, terms) for conservation checks. */
  protectedEntityNames?: readonly string[];
  /** Optional overrides for deterministic surgical polish conservation guard. */
  polishGuard?: Partial<SurgicalPolishGuardConfig>;
  /** Optional conditional feedback rules used to gate auto-rewrite vs advisory-only. */
  conditionalRules?: readonly ConditionalFeedbackRule[];
  /** Injectable LLM runner for L2/L3/L4 calls. */
  llmRunner: ProseJudgeLlmRunner;
}

export interface BoundedProseRevisionResult {
  enabled: boolean;
  exempted: boolean;
  exemptionReason?:
    | 'disabled'
    | 'literary_freeform'
    | 'manual_preserve'
    | 'clean_no_defects'
    | 'auto_rewrite_disabled';
  advisoryOnlyTargets?: string[];
  originalText: string;
  finalText: string;
  changed: boolean;
  passesExecuted: number;
  maxPassesCap: number;
  passes: ProseRevisionPassRecord[];
  initialVerdict: ProseJudgeVerdict;
  finalVerdict: ProseJudgeVerdict;
  lessonCandidates: SelfRevisionLessonCandidate[];
}

export interface ProseArenaCandidate {
  id: string;
  text: string;
  label?: string;
}

export interface ProseArenaRankingResult {
  language: ProseLanguage;
  routing: CrossFamilyJudgeRoutingResult;
  ranking: BradleyTerryItemScore[];
  candidateRanking: BradleyTerryItemScore[];
  comparisons: DualOrderPairwiseResult[];
  stylometricsById: Record<string, LiteraryStylometricsReport>;
}
