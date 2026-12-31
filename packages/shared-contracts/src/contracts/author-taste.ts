import { z } from 'zod';
import {
  AUTHOR_PULSES,
  BRIDGE_PREFERENCES,
  DEFAULT_AUTHOR_TASTE_ORIGIN_DRIVE_MAX_CHARS,
  DUAL_CLIMAX_DEFAULT_STRATEGIES,
  DUAL_CLIMAX_IN_CHAPTER_MODES,
  OBSESSION_CADENCES,
  OBSESSION_CONFIDENCES,
  PLOT_SIGNIFICANCES,
  RATING_SCOPE_TAGS,
  TABOO_ENFORCEMENTS,
  TABOO_EVALUATION_VERDICTS,
  WRITING_ORIENTATIONS,
  type AuthorTabooEntry,
  type ResolvedAuthorTaboo,
  type WritingOrientation,
} from './author-taste-constants';

export * from './author-taste-constants';

export const writingOrientationSchema = z.enum(WRITING_ORIENTATIONS);
export const bridgePreferenceSchema = z.enum(BRIDGE_PREFERENCES);
export const dualClimaxDefaultStrategySchema = z.enum(DUAL_CLIMAX_DEFAULT_STRATEGIES);
export const dualClimaxInChapterModeSchema = z.enum(DUAL_CLIMAX_IN_CHAPTER_MODES);
export const authorPulseSchema = z.enum(AUTHOR_PULSES);
export const plotSignificanceSchema = z.enum(PLOT_SIGNIFICANCES);
export const obsessionCadenceSchema = z.enum(OBSESSION_CADENCES);
export const obsessionConfidenceSchema = z.enum(OBSESSION_CONFIDENCES);
export const ratingScopeTagSchema = z.enum(RATING_SCOPE_TAGS);
export const tabooEnforcementSchema = z.enum(TABOO_ENFORCEMENTS);
export const tabooEvaluationVerdictSchema = z.enum(TABOO_EVALUATION_VERDICTS);

export const authorObsessionItemSchema = z.object({
  id: z.string().min(1).max(80),
  kind: z.string().min(1).max(64),
  title: z.string().min(1).max(120),
  motive: z.string().min(1).max(400),
  cadence: obsessionCadenceSchema,
  confidence: obsessionConfidenceSchema.default('inferred_low'),
  ratingScope: ratingScopeTagSchema.default('general'),
  targetEntityIds: z.array(z.string().min(1)).max(32).optional(),
  anchorKeywords: z.array(z.string().min(1).max(40)).max(32).optional(),
  staticProbeRelaxHints: z.array(z.string().min(1).max(80)).max(16).optional(),
});

export const authorTabooEntrySchema = z.object({
  id: z.string().min(1).max(80),
  title: z.string().min(1).max(120),
  description: z.string().min(1).max(500),
  ratingScope: ratingScopeTagSchema.default('general'),
  enforcement: tabooEnforcementSchema.default('hard_on_endorsement'),
});

export const commitmentRevisionEntrySchema = z.object({
  id: z.string().min(1).max(80),
  supersedesCommitmentId: z.string().min(1).max(80).optional(),
  content: z.string().min(1).max(600),
  reason: z.string().min(1).max(400),
  effectiveFromChapterId: z.string().min(1).max(120).optional(),
  ratingScope: ratingScopeTagSchema.optional(),
  createdAtIso: z.string().min(1).max(64).optional(),
});

export const authorTasteProfileSchema = z.object({
  writingOrientation: writingOrientationSchema.default('living_human_default'),
  originDrive: z.string().max(DEFAULT_AUTHOR_TASTE_ORIGIN_DRIVE_MAX_CHARS).default(''),
  bridgePreference: bridgePreferenceSchema.default('balanced'),
  dualClimaxDefaultStrategy: dualClimaxDefaultStrategySchema.default('undecided'),
  obsessions: z.array(authorObsessionItemSchema).max(64).default([]),
  structuredTaboos: z.array(authorTabooEntrySchema).max(64).default([]),
  updatedAtIso: z.string().min(1).max(64).optional(),
});

export const emotionPointAuthorialExtensionSchema = z.object({
  plotSignificance: plotSignificanceSchema.optional(),
  authorPulse: authorPulseSchema.optional(),
  authorImpulseNote: z.string().max(400).optional(),
  dualClimaxInChapterMode: dualClimaxInChapterModeSchema.optional(),
  expandWordBudget: z.boolean().optional(),
});

export interface ResolveAuthorTaboosInput {
  creativeBrief?: {
    taboos?: readonly string[] | null;
    author_taste_profile?: {
      structuredTaboos?: readonly AuthorTabooEntry[] | null;
    } | null;
  } | null;
  worldSetting?: {
    world_guardrails?: {
      reversalThreeConditions?: {
        enabled?: boolean;
        customBottomLine?: string;
      } | null;
      romanceAndPersonaGuard?: {
        enabled?: boolean;
        forbidArtificialMisunderstanding?: boolean;
      } | null;
    } | null;
  } | null;
  /** Strictly controls whether `ratingScope === 'adult_only'` entries are returned. */
  allowAdult: boolean;
}

function normalizeTabooKey(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '');
}

function fnv1aHex32(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function addIfUnique(
  out: ResolvedAuthorTaboo[],
  seenKeys: Set<string>,
  seenIds: Set<string>,
  entry: ResolvedAuthorTaboo,
): void {
  const titleKey = normalizeTabooKey(entry.title);
  const descKey = normalizeTabooKey(entry.description);
  if (!titleKey && !descKey) return;
  if (seenIds.has(entry.id)) return;
  if ((titleKey && seenKeys.has(titleKey)) || (descKey && seenKeys.has(descKey))) return;

  seenIds.add(entry.id);
  if (titleKey) seenKeys.add(titleKey);
  if (descKey) seenKeys.add(descKey);
  out.push(entry);
}

/**
 * Single-source reader merging `creative_brief.author_taste_profile.structuredTaboos`,
 * `world_setting.world_guardrails` (`reversalThreeConditions`, `forbidArtificialMisunderstanding`),
 * and legacy `creative_brief.taboos: string[]` with deduplication and fail-closed dual-track filtering.
 */
export function resolveEffectiveAuthorTaboos(
  input: ResolveAuthorTaboosInput,
): ResolvedAuthorTaboo[] {
  const allowAdult = input.allowAdult === true;
  const out: ResolvedAuthorTaboo[] = [];
  const seenKeys = new Set<string>();
  const seenIds = new Set<string>();

  const structured = input.creativeBrief?.author_taste_profile?.structuredTaboos ?? [];
  for (const item of structured) {
    if (!item) continue;
    // Fail-closed: omit adult_only entries completely with zero existence hint.
    if (item.ratingScope === 'adult_only' && !allowAdult) continue;
    const title = item.title.trim();
    const description = item.description.trim();
    if (!title && !description) continue;
    addIfUnique(out, seenKeys, seenIds, {
      id: item.id,
      title: title || description,
      description: description || title,
      ratingScope: item.ratingScope === 'adult_only' ? 'adult_only' : 'general',
      enforcement: 'hard_on_endorsement',
      source: 'structured',
    });
  }

  const guardrails = input.worldSetting?.world_guardrails;
  const reversal = guardrails?.reversalThreeConditions;
  if (reversal && reversal.enabled !== false) {
    const customBottomLine = reversal.customBottomLine?.trim();
    addIfUnique(out, seenKeys, seenIds, {
      id: 'guardrail:reversal_three_conditions',
      title: '配角立场反转三条件',
      description:
        customBottomLine && customBottomLine.length > 0
          ? customBottomLine
          : '配角背叛、洗白或倒戈须同时满足利益或认知转折、前置铺垫与匹配代价，禁止强行洗白或无铺垫反转。',
      ratingScope: 'general',
      enforcement: 'hard_on_endorsement',
      source: 'world_guardrail',
    });
  }

  const romanceGuard = guardrails?.romanceAndPersonaGuard;
  if (
    romanceGuard &&
    romanceGuard.enabled === true &&
    romanceGuard.forbidArtificialMisunderstanding
  ) {
    addIfUnique(out, seenKeys, seenIds, {
      id: 'guardrail:forbid_artificial_misunderstanding',
      title: '禁止强行闭嘴误会',
      description: '禁止依靠违背角色智商或性格的强行闭嘴、刻意隐瞒来制造人工误会冲突。',
      ratingScope: 'general',
      enforcement: 'hard_on_endorsement',
      source: 'world_guardrail',
    });
  }

  const legacyTaboos = input.creativeBrief?.taboos ?? [];
  for (const raw of legacyTaboos) {
    if (typeof raw !== 'string') continue;
    const cleaned = raw.trim();
    if (!cleaned) continue;
    const key = normalizeTabooKey(cleaned);
    if (!key) continue;
    addIfUnique(out, seenKeys, seenIds, {
      id: `legacy:taboo:${fnv1aHex32(key)}`,
      title: cleaned,
      description: cleaned,
      ratingScope: 'general',
      enforcement: 'hard_on_endorsement',
      source: 'legacy_brief',
    });
  }

  return out;
}

export interface ResolveWritingOrientationInput {
  authorTasteProfile?: { writingOrientation?: WritingOrientation | null } | null;
  structureStrictness?: 'commercial_tight' | 'balanced_organic' | 'literary_freeform' | null;
  openingMode?: 'newbie_contract' | 'commercial_general' | 'literary_freeform' | null;
}

const STRICTNESS_TO_ORIENTATION: Readonly<Record<string, WritingOrientation>> = {
  commercial_tight: 'commercial',
  balanced_organic: 'living_human_default',
  literary_freeform: 'expressive',
};

const OPENING_MODE_TO_ORIENTATION: Readonly<Record<string, WritingOrientation>> = {
  newbie_contract: 'commercial',
  commercial_general: 'living_human_default',
  literary_freeform: 'expressive',
};

/** Single-source orientation resolver compatible with legacy `structure_strictness` and `openingMode`. */
export function resolveEffectiveWritingOrientation(
  input: ResolveWritingOrientationInput,
): WritingOrientation {
  const explicit = input.authorTasteProfile?.writingOrientation;
  if (explicit && WRITING_ORIENTATIONS.includes(explicit)) return explicit;

  const fromStrictness = input.structureStrictness
    ? STRICTNESS_TO_ORIENTATION[input.structureStrictness]
    : undefined;
  if (fromStrictness) return fromStrictness;

  const fromOpening = input.openingMode
    ? OPENING_MODE_TO_ORIENTATION[input.openingMode]
    : undefined;
  if (fromOpening) return fromOpening;

  return 'living_human_default';
}
