/**
 * Browser-safe, zero-Zod constants and types for author taste, creative
 * orientation, obsessions, taboos, and depiction freshness defaults.
 */

export const WRITING_ORIENTATIONS = ['commercial', 'living_human_default', 'expressive'] as const;
export type WritingOrientation = (typeof WRITING_ORIENTATIONS)[number];

export const BRIDGE_PREFERENCES = ['crisp_skip', 'balanced', 'atmospheric_slow'] as const;
export type BridgePreference = (typeof BRIDGE_PREFERENCES)[number];

export const DUAL_CLIMAX_DEFAULT_STRATEGIES = [
  'undecided',
  'split_beats',
  'two_chapter_relay',
  'intertwined',
] as const;
export type DualClimaxDefaultStrategy = (typeof DUAL_CLIMAX_DEFAULT_STRATEGIES)[number];

export const DUAL_CLIMAX_IN_CHAPTER_MODES = ['split_beats', 'intertwined'] as const;
export type DualClimaxInChapterMode = (typeof DUAL_CLIMAX_IN_CHAPTER_MODES)[number];

export const AUTHOR_PULSES = ['skip', 'craft', 'fond', 'obsessed'] as const;
export type AuthorPulse = (typeof AUTHOR_PULSES)[number];

export const PLOT_SIGNIFICANCES = ['transition', 'backbone', 'turning_point'] as const;
export type PlotSignificance = (typeof PLOT_SIGNIFICANCES)[number];

export const OBSESSION_CADENCES = [
  'signature_constant',
  'opportunistic_treat',
  'pinned_climax',
] as const;
export type ObsessionCadence = (typeof OBSESSION_CADENCES)[number];

export const OBSESSION_CONFIDENCES = ['inferred_low', 'author_confirmed'] as const;
export type ObsessionConfidence = (typeof OBSESSION_CONFIDENCES)[number];

export const RATING_SCOPE_TAGS = ['general', 'adult_only'] as const;
export type RatingScopeTag = (typeof RATING_SCOPE_TAGS)[number];

export const TABOO_ENFORCEMENTS = ['hard_on_endorsement'] as const;
export type TabooEnforcement = (typeof TABOO_ENFORCEMENTS)[number];

export const FREEFORM_EXEMPT_SOURCES = [
  'freeform_override',
  'literary_freeform',
  'intentional_variance_reason',
  'author_taste',
] as const;
export type FreeformExemptSource = (typeof FREEFORM_EXEMPT_SOURCES)[number];

export const TABOO_EVALUATION_VERDICTS = [
  'authorial_endorsement',
  'diegetic_speech_or_setup',
  'clear',
] as const;
export type TabooEvaluationVerdict = (typeof TABOO_EVALUATION_VERDICTS)[number];

export const SUGGESTED_INDULGENCE_KIND_EXAMPLES = [
  'sensory_object_gaze',
  'character_favoritism_comedy',
  'philosophical_digression',
  'relationship_afterglow',
  'formal_stylistic_quirk',
  'contrast_catharsis',
] as const;

export const DEPICTION_FOLDABLE_CHARACTER_SLOTS = [
  'visualSignature',
  'attireAndDemeanor',
  'habitualGesture',
  'ironicProp',
  'idleActions',
] as const;
export type DepictionFoldableCharacterSlot = (typeof DEPICTION_FOLDABLE_CHARACTER_SLOTS)[number];

export const DEFAULT_DEPICTION_COOLDOWN_CHAPTERS = 8 as const;
export const DEFAULT_DEPICTION_FADING_REGULAR_CHAPTERS = 25 as const;
export const DEFAULT_DEPICTION_FADING_MINOR_CHAPTERS = 10 as const;
export const DEFAULT_SHORT_VECTOR_SIMILARITY_THRESHOLD = 0.72 as const;
export const DEFAULT_SHORT_VECTOR_TOP_K = 8 as const;
export const DEFAULT_DEPICTION_EXCERPT_MAX_CHARS = 120 as const;
export const DEFAULT_AUTHOR_TASTE_ORIGIN_DRIVE_MAX_CHARS = 400 as const;
export const DEFAULT_TABOO_HARD_BLOCK_MAX_RETRIES = 2 as const;
export const DEFAULT_DIFF_EXTRACT_MIN_CHARS = 80 as const;
export const DEFAULT_DIFF_EXTRACT_MIN_DELETED_SENTENCES = 2 as const;
export const DEFAULT_DIFF_EXTRACT_MIN_OCCURRENCES = 2 as const;
export const DEFAULT_DIFF_SUGGESTION_MAX_PER_CHAPTER = 1 as const;
export const DEFAULT_REVIEWER_ACP_MAX_BYTES = 122_880 as const;
export const DEFAULT_WRITER_TIER_D_CONTRACT_MAX_CHARS = 4600 as const;

export interface AuthorObsessionItem {
  id: string;
  /** Open free-form string; suggested values live in SUGGESTED_INDULGENCE_KIND_EXAMPLES. */
  kind: string;
  title: string;
  motive: string;
  cadence: ObsessionCadence;
  confidence: ObsessionConfidence;
  ratingScope: RatingScopeTag;
  targetEntityIds?: string[];
  anchorKeywords?: string[];
  staticProbeRelaxHints?: string[];
}

export interface AuthorTabooEntry {
  id: string;
  title: string;
  description: string;
  ratingScope: RatingScopeTag;
  enforcement: TabooEnforcement;
}

export type ResolvedAuthorTabooSource = 'structured' | 'legacy_brief' | 'world_guardrail';

export interface ResolvedAuthorTaboo extends AuthorTabooEntry {
  source: ResolvedAuthorTabooSource;
}

export interface CommitmentRevisionEntry {
  id: string;
  supersedesCommitmentId?: string;
  content: string;
  reason: string;
  effectiveFromChapterId?: string;
  ratingScope?: RatingScopeTag;
  createdAtIso?: string;
}

export interface AuthorTasteProfile {
  writingOrientation: WritingOrientation;
  originDrive: string;
  bridgePreference: BridgePreference;
  dualClimaxDefaultStrategy: DualClimaxDefaultStrategy;
  obsessions: AuthorObsessionItem[];
  structuredTaboos: AuthorTabooEntry[];
  updatedAtIso?: string;
}

/** Optional authorial extension mounted in-place on `emotion_curve.points[]`. */
export interface EmotionPointAuthorialExtension {
  /** Projects 1:1 from `episode.dramaticBudget` when omitted. */
  plotSignificance?: PlotSignificance;
  /** Defaults to `'craft'` when omitted. */
  authorPulse?: AuthorPulse;
  authorImpulseNote?: string;
  dualClimaxInChapterMode?: DualClimaxInChapterMode;
  /** Orthogonal flag to widen single-chapter word budget to 1.4x-1.6x. */
  expandWordBudget?: boolean;
}

export type StyleDiffTasteSuggestionStatusDto =
  | 'ready_to_suggest'
  | 'accumulating'
  | 'below_edit_threshold'
  | 'chapter_cap_reached'
  | 'suppressed_retracted'
  | 'blocked_adult_track';

export interface StyleDiffTasteSuggestionDto {
  readonly status: StyleDiffTasteSuggestionStatusDto;
  readonly patternKey: string;
  readonly occurrences: number;
  readonly proposedContent: string;
  readonly ratingScope: RatingScopeTag;
  readonly scope: 'chapter' | 'project' | 'global';
  readonly unitId?: string;
  readonly persistedCandidate?: boolean;
}
