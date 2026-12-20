/**
 * Zero-dependency conditional feedback rule matcher and prompt formatter.
 * Safe for Renderer, Preload, Shell, and Agent bundles (zero Zod / zero Node built-ins).
 */

export const CONDITIONAL_FEEDBACK_SCOPES = ['write', 'review', 'revise', 'inline_edit'] as const;
export type ConditionalFeedbackScope = (typeof CONDITIONAL_FEEDBACK_SCOPES)[number];

export const CONDITIONAL_FEEDBACK_CHAPTER_KINDS = [
  'normal',
  'interlude',
  'prologue',
  'epilogue',
] as const;
export type ConditionalFeedbackChapterKind = (typeof CONDITIONAL_FEEDBACK_CHAPTER_KINDS)[number];

export const CONDITIONAL_FEEDBACK_RATING_SCOPES = ['general', 'adult_only'] as const;
export type ConditionalFeedbackRatingScope = (typeof CONDITIONAL_FEEDBACK_RATING_SCOPES)[number];

export const CONDITIONAL_FEEDBACK_RULE_LAYERS = ['prose', 'narrative'] as const;
export type ConditionalFeedbackRuleLayer = (typeof CONDITIONAL_FEEDBACK_RULE_LAYERS)[number];

export const CONDITIONAL_FEEDBACK_TTL_SOURCE_KINDS = ['author', 'ooc_hedge'] as const;
export type ConditionalFeedbackTtlSourceKind =
  (typeof CONDITIONAL_FEEDBACK_TTL_SOURCE_KINDS)[number];

export interface ConditionalFeedbackTtl {
  readonly remainingChapters?: number;
  readonly expiresAfterEpisodeId?: string;
  readonly autoDisableOnCleanPasses?: number;
  readonly cleanPassStreak?: number;
  readonly sourceKind?: ConditionalFeedbackTtlSourceKind;
}

export const CONDITIONAL_FEEDBACK_MAX_RULES = 64 as const;
export const CONDITIONAL_FEEDBACK_MAX_TITLE_CHARS = 80 as const;
export const CONDITIONAL_FEEDBACK_MAX_INSTRUCTION_CHARS = 600 as const;
export const EPHEMERAL_REVISION_NOTE_MAX_CHARS = 800 as const;
export const CONDITIONAL_FEEDBACK_DEFAULT_MAX_MATCHED_RULES = 8 as const;
export const CONDITIONAL_FEEDBACK_DEFAULT_MAX_TOTAL_CHARS = 1800 as const;

export interface ConditionalFeedbackCondition {
  readonly always?: boolean;
  readonly characterIds?: readonly string[];
  readonly philosophyLenses?: readonly string[];
  readonly sceneTags?: readonly string[];
  readonly chapterKinds?: readonly ConditionalFeedbackChapterKind[];
}

export interface ConditionalFeedbackRule {
  readonly id: string;
  readonly title: string;
  readonly instruction: string;
  readonly enabled: boolean;
  readonly applyTo: readonly ConditionalFeedbackScope[];
  readonly condition: ConditionalFeedbackCondition;
  readonly ratingScope?: ConditionalFeedbackRatingScope;
  readonly priority?: number;
  readonly ttl?: ConditionalFeedbackTtl;
  readonly autoRewrite?: boolean;
  readonly ruleLayer?: ConditionalFeedbackRuleLayer;
}

export function isRuleEligibleForAutoSurgicalRewrite(
  rule: Pick<ConditionalFeedbackRule, 'enabled' | 'ruleLayer' | 'autoRewrite'> | null | undefined,
): boolean {
  if (!rule) return false;
  return rule.enabled !== false && rule.ruleLayer !== 'narrative' && rule.autoRewrite !== false;
}

export interface ConditionalFeedbackTtlCheckOptions {
  readonly currentEpisodeId?: string | null;
  readonly nowIso?: string | null;
}

const EPISODE_INDEX_RE = /^(.*?)(\d+)$/;
const ISO_DATE_PREFIX_RE = /^\d{4}-\d{2}-\d{2}/;

function isEpisodeAtOrPastExpiry(currentEpisodeId: string, expiresAfterEpisodeId: string): boolean {
  const curr = currentEpisodeId.trim().toLowerCase();
  const exp = expiresAfterEpisodeId.trim().toLowerCase();
  if (!curr || !exp) return false;
  if (curr === exp) return true;
  const currMatch = EPISODE_INDEX_RE.exec(curr);
  const expMatch = EPISODE_INDEX_RE.exec(exp);
  if (!currMatch || !expMatch) return false;
  const currPrefix = (currMatch[1] ?? '').replace(/[\s_-]+/g, '');
  const expPrefix = (expMatch[1] ?? '').replace(/[\s_-]+/g, '');
  if (currPrefix !== expPrefix) return false;
  const currNum = Number.parseInt(currMatch[2]!, 10);
  const expNum = Number.parseInt(expMatch[2]!, 10);
  if (!Number.isSafeInteger(currNum) || !Number.isSafeInteger(expNum)) return false;
  return currNum >= expNum;
}

/**
 * Checks whether a conditional feedback rule or TTL payload is expired.
 *
 * `expiresAfterEpisodeId` comparison semantics:
 * - Case-insensitive exact match (`currentEpisodeId === expiresAfterEpisodeId`) => expired.
 * - Same normalized non-numeric prefix with trailing integer index (e.g. `ep-06` vs `ep-05`,
 *   `ep-5` vs `ep-05`) => expired when `currentIndex >= expiresAfterIndex`.
 * - Mismatched prefixes or opaque non-numeric IDs => not expired unless equal.
 */
export function isConditionalFeedbackRuleExpiredByTtl(
  ttlOrRule:
    | ConditionalFeedbackTtl
    | Pick<ConditionalFeedbackRule, 'ttl'>
    | ConditionalFeedbackRule
    | null
    | undefined,
  nowIsoOrOptions?: string | ConditionalFeedbackTtlCheckOptions | null,
  currentEpisodeId?: string | null,
): boolean {
  if (!ttlOrRule) return false;
  const ttl: ConditionalFeedbackTtl | null | undefined =
    'ttl' in ttlOrRule
      ? ttlOrRule.ttl
      : 'applyTo' in ttlOrRule || 'condition' in ttlOrRule
        ? undefined
        : (ttlOrRule as ConditionalFeedbackTtl);
  if (!ttl) return false;
  if (
    typeof ttl.remainingChapters === 'number' &&
    Number.isFinite(ttl.remainingChapters) &&
    ttl.remainingChapters <= 0
  ) {
    return true;
  }
  if (
    typeof ttl.autoDisableOnCleanPasses === 'number' &&
    Number.isFinite(ttl.autoDisableOnCleanPasses) &&
    ttl.autoDisableOnCleanPasses > 0 &&
    typeof ttl.cleanPassStreak === 'number' &&
    Number.isFinite(ttl.cleanPassStreak) &&
    ttl.cleanPassStreak >= ttl.autoDisableOnCleanPasses
  ) {
    return true;
  }
  const effectiveEpisodeId =
    currentEpisodeId ??
    (nowIsoOrOptions && typeof nowIsoOrOptions === 'object'
      ? nowIsoOrOptions.currentEpisodeId
      : typeof nowIsoOrOptions === 'string' && !ISO_DATE_PREFIX_RE.test(nowIsoOrOptions.trim())
        ? nowIsoOrOptions
        : undefined);
  if (
    typeof ttl.expiresAfterEpisodeId === 'string' &&
    ttl.expiresAfterEpisodeId.trim().length > 0 &&
    typeof effectiveEpisodeId === 'string' &&
    effectiveEpisodeId.trim().length > 0 &&
    isEpisodeAtOrPastExpiry(effectiveEpisodeId, ttl.expiresAfterEpisodeId)
  ) {
    return true;
  }
  return false;
}

export interface EphemeralRevisionNote {
  readonly text: string;
  readonly createdAtIso: string;
  readonly targetChapterId?: string;
}

export interface ConditionalFeedbackMatchContext {
  readonly applyTo: ConditionalFeedbackScope;
  /** Fail-closed: `adult_only` rules are excluded unless strictly `true`. */
  readonly allowAdult?: boolean;
  readonly chapterId?: string | null;
  readonly episodeId?: string | null;
  readonly characterIds?: readonly string[];
  readonly philosophyLenses?: readonly string[];
  readonly sceneTags?: readonly string[];
  readonly chapterKind?: ConditionalFeedbackChapterKind | string | null;
  readonly maxMatchedRules?: number;
  readonly maxTotalChars?: number;
}

export interface FormatConditionalFeedbackPromptBlockInput {
  readonly matchedRules: readonly ConditionalFeedbackRule[];
  readonly ephemeralNote?: EphemeralRevisionNote | null;
  readonly chapterId?: string | null;
  /** Inline local edits pass `false` so whole-chapter ephemeral notes are never injected. */
  readonly includeEphemeralNote?: boolean;
  readonly maxTotalChars?: number;
}

function normalizeTokens(values: readonly string[] | null | undefined): string[] {
  if (!values || values.length === 0) return [];
  const out: string[] = [];
  for (const raw of values) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim().toLowerCase();
    if (trimmed.length > 0) out.push(trimmed);
  }
  return out;
}

export function normalizeFeedbackChapterKind(
  kind?: string | null,
): ConditionalFeedbackChapterKind | undefined {
  if (typeof kind !== 'string') return undefined;
  const n = kind.trim().toLowerCase();
  if (n === 'normal' || n === 'interlude' || n === 'prologue' || n === 'epilogue') return n;
  if (n === 'mainline') return 'normal';
  if (n === 'interlude_bonus' || n === 'side_story') return 'interlude';
  return undefined;
}

function intersects(required: readonly string[], actual: ReadonlySet<string>): boolean {
  return actual.size > 0 && required.some((token) => actual.has(token));
}

function matchesRuleCondition(
  condition: ConditionalFeedbackCondition | undefined,
  ctxCharacters: ReadonlySet<string>,
  ctxLenses: ReadonlySet<string>,
  ctxTags: ReadonlySet<string>,
  ctxKind: ConditionalFeedbackChapterKind | undefined,
): boolean {
  if (!condition) return false;
  if (condition.always === true) return true;
  const reqCharacters = normalizeTokens(condition.characterIds);
  const reqLenses = normalizeTokens(condition.philosophyLenses);
  const reqTags = normalizeTokens(condition.sceneTags);
  const reqKinds = (condition.chapterKinds ?? []).filter(
    (k): k is ConditionalFeedbackChapterKind =>
      k === 'normal' || k === 'interlude' || k === 'prologue' || k === 'epilogue',
  );
  if (
    reqCharacters.length === 0 &&
    reqLenses.length === 0 &&
    reqTags.length === 0 &&
    reqKinds.length === 0
  ) {
    return false;
  }
  if (reqCharacters.length > 0 && !intersects(reqCharacters, ctxCharacters)) return false;
  if (reqLenses.length > 0 && !intersects(reqLenses, ctxLenses)) return false;
  if (reqTags.length > 0 && !intersects(reqTags, ctxTags)) return false;
  if (reqKinds.length > 0 && (!ctxKind || !reqKinds.includes(ctxKind))) return false;
  return true;
}

export function isConditionalFeedbackConditionMatched(
  condition: ConditionalFeedbackCondition | undefined,
  ctx: Pick<
    ConditionalFeedbackMatchContext,
    'characterIds' | 'philosophyLenses' | 'sceneTags' | 'chapterKind'
  >,
): boolean {
  return matchesRuleCondition(
    condition,
    new Set(normalizeTokens(ctx.characterIds)),
    new Set(normalizeTokens(ctx.philosophyLenses)),
    new Set(normalizeTokens(ctx.sceneTags)),
    normalizeFeedbackChapterKind(ctx.chapterKind),
  );
}

export function doesEphemeralRevisionNoteApply(
  note: EphemeralRevisionNote | null | undefined,
  chapterId?: string | null,
): boolean {
  if (!note || typeof note.text !== 'string' || note.text.trim().length === 0) return false;
  const target = typeof note.targetChapterId === 'string' ? note.targetChapterId.trim() : '';
  return !target || (typeof chapterId === 'string' && chapterId.trim() === target);
}

export function matchConditionalFeedbackRules(
  rules: readonly ConditionalFeedbackRule[] | null | undefined,
  ctx: ConditionalFeedbackMatchContext,
  options?: ConditionalFeedbackTtlCheckOptions,
): ConditionalFeedbackRule[] {
  if (!rules || rules.length === 0) return [];
  const allowAdult = ctx.allowAdult === true;
  const effectiveEpisodeId = options?.currentEpisodeId ?? ctx.episodeId ?? ctx.chapterId;
  const maxRules = Math.max(
    0,
    ctx.maxMatchedRules ?? CONDITIONAL_FEEDBACK_DEFAULT_MAX_MATCHED_RULES,
  );
  const maxChars = Math.max(0, ctx.maxTotalChars ?? CONDITIONAL_FEEDBACK_DEFAULT_MAX_TOTAL_CHARS);
  if (maxRules === 0 || maxChars === 0) return [];

  const ctxCharacters = new Set(normalizeTokens(ctx.characterIds));
  const ctxLenses = new Set(normalizeTokens(ctx.philosophyLenses));
  const ctxTags = new Set(normalizeTokens(ctx.sceneTags));
  const ctxKind = normalizeFeedbackChapterKind(ctx.chapterKind);

  const candidates: Array<{ rule: ConditionalFeedbackRule; order: number; priority: number }> = [];
  for (let i = 0; i < rules.length; i += 1) {
    const rule = rules[i];
    if (
      !rule?.enabled ||
      isConditionalFeedbackRuleExpiredByTtl(
        rule.ttl,
        options?.nowIso ?? null,
        effectiveEpisodeId,
      ) ||
      !rule.instruction?.trim() ||
      !rule.applyTo?.includes(ctx.applyTo)
    ) {
      continue;
    }
    if (rule.ratingScope === 'adult_only' && !allowAdult) continue;
    if (!matchesRuleCondition(rule.condition, ctxCharacters, ctxLenses, ctxTags, ctxKind)) continue;
    const priority =
      typeof rule.priority === 'number' && Number.isFinite(rule.priority) ? rule.priority : 0;
    candidates.push({ rule, order: i, priority });
  }
  candidates.sort((a, b) =>
    b.priority !== a.priority ? b.priority - a.priority : a.order - b.order,
  );

  const selected: ConditionalFeedbackRule[] = [];
  let usedChars = 0;
  for (const item of candidates) {
    if (selected.length >= maxRules) break;
    const len = item.rule.instruction.trim().length;
    if (usedChars + len > maxChars) continue;
    selected.push(item.rule);
    usedChars += len;
  }
  return selected;
}

export function formatConditionalFeedbackPromptBlock(
  input: FormatConditionalFeedbackPromptBlockInput,
): string {
  const maxChars = Math.max(0, input.maxTotalChars ?? CONDITIONAL_FEEDBACK_DEFAULT_MAX_TOTAL_CHARS);
  const sections: string[] = [];
  if (input.matchedRules.length > 0 && maxChars > 0) {
    const lines: string[] = [];
    let used = 0;
    for (const rule of input.matchedRules) {
      const instruction = rule.instruction.trim();
      if (!instruction || used + instruction.length > maxChars) continue;
      const title = rule.title.trim();
      lines.push(title ? `- 【${title}】${instruction}` : `- ${instruction}`);
      used += instruction.length;
    }
    if (lines.length > 0) sections.push(`### 作者定向修改意见（条件命中）\n${lines.join('\n')}`);
  }
  if (
    input.includeEphemeralNote !== false &&
    doesEphemeralRevisionNoteApply(input.ephemeralNote, input.chapterId)
  ) {
    const noteText = input.ephemeralNote!.text.trim().slice(0, EPHEMERAL_REVISION_NOTE_MAX_CHARS);
    if (noteText.length > 0) sections.push(`### 本次临时修订要求（一次性生效）\n${noteText}`);
  }
  return sections.join('\n\n');
}
