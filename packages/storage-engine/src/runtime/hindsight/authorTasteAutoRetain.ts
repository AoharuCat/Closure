import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import {
  DEFAULT_DIFF_EXTRACT_MIN_CHARS,
  DEFAULT_DIFF_EXTRACT_MIN_DELETED_SENTENCES,
  DEFAULT_DIFF_EXTRACT_MIN_OCCURRENCES,
  DEFAULT_DIFF_SUGGESTION_MAX_PER_CHAPTER,
  detectConservativeRatingScope,
  type HindsightDomain,
  type HindsightRatingScope,
  type HindsightScope,
} from '@closure/shared-contracts';
import {
  shouldSkipCandidateClause,
  shouldSkipWholeUserMessage,
  splitCandidateClauses,
} from './authorFeedbackSignalFilters';
import { normalizeHindsightFingerprint } from './retain';
import { normalizeCanonicalKey } from './store';

export interface DetectedAuthorTasteSignal {
  readonly content: string;
  readonly positiveReplacement: string | null;
  readonly domain: HindsightDomain;
  readonly craftCategory: 'narrative_craft';
  readonly scope: HindsightScope;
  readonly chapterId: string | null;
  readonly canonicalKey: string;
  readonly entityRefs: string[];
  readonly confidence: number;
  readonly matchedRule: string;
}
export interface EditDiffTasteThrottleState {
  readonly occurrencesByPattern: Map<string, number>;
  readonly suggestionsShownByChapter: Map<string, number>;
}
export interface EvaluateEditDiffTasteInput {
  readonly chapterId: string;
  readonly beforeText: string;
  readonly afterText: string;
  readonly patternKey: string;
  readonly proposedContent: string;
  readonly allowAdult: boolean;
  readonly ratingScope?: HindsightRatingScope;
  readonly targetScope?: HindsightScope;
  readonly throttleState?: EditDiffTasteThrottleState;
}
export interface EvaluateEditDiffTasteResult {
  readonly status:
    | 'ready_to_suggest'
    | 'accumulating'
    | 'below_edit_threshold'
    | 'chapter_cap_reached'
    | 'suppressed_retracted'
    | 'blocked_adult_track';
  readonly effectiveCharDelta: number;
  readonly deletedFullSentences: number;
  readonly occurrences: number;
  readonly fingerprint: string;
  readonly effectiveRatingScope: HindsightRatingScope;
  readonly effectiveScope: HindsightScope;
  readonly clampedAdultFromGlobal: boolean;
}

const CHAPTER_SCOPE_RE =
  /(?:仅(?:限)?这(?:一)?章|只(?:限)?这(?:一)?章|本章仅|only\s+this\s+chapter)/i;
const GLOBAL_SCOPE_RE = /(?:以后所有书|所有书都|跨书|每本书|所有作品|across\s+all\s+books)/i;

const POSITIVE_TASTE_MATCHERS: ReadonlyArray<{
  readonly ruleId: string;
  readonly topicSlug: string;
  readonly pattern: RegExp;
  readonly confidence: number;
}> = [
  {
    ruleId: 'author_taste_character_favoritism',
    topicSlug: 'character_favoritism',
    pattern:
      /(?:偏心|偏爱|多写|多给|保留|喜欢看)[^，。！？\n]{0,16}(?:犯傻|搞笑|耍宝|日常|斗嘴|贴贴|互动|卖萌|出丑|戏份)/i,
    confidence: 0.92,
  },
  {
    ruleId: 'author_taste_philosophical_digression',
    topicSlug: 'philosophical_digression',
    pattern:
      /(?:留着|保留|不要删|别删|多写|展开写)[^，。！？\n]{0,16}(?:思辨|辩论|政体|政治体制|战争伦理|哲思|观念交锋|探讨)|(?:思辨|辩论|哲思|政治体制|战争伦理)[^，。！？\n]{0,12}(?:留着|保留|不要删|别删)/i,
    confidence: 0.93,
  },
  {
    ruleId: 'author_taste_formal_quirk',
    topicSlug: 'formal_stylistic_quirk',
    pattern:
      /(?:每章标题|章节标题|章名)[^，。！？\n]{0,16}(?:一行诗|诗句|古诗|对仗|押韵)|(?:形式癖好|标题癖好|章末题记|卷首诗)/i,
    confidence: 0.94,
  },
  {
    ruleId: 'author_taste_sensory_afterglow',
    topicSlug: 'sensory_afterglow',
    pattern:
      /(?:反复写|多写|喜欢写|偏爱写|留足|保留)[^，。！？\n]{0,16}(?:美貌|丝袜|衣褶|枪械维护|机械细节|战后闲坐|日常余韵|贴贴|光影细节|氛围留白)|(?:美貌|丝袜|衣褶|枪械维护|机械细节|战后闲坐|日常余韵|氛围留白)[^，。！？\n]{0,8}(?:留足|保留|多写|反复写)/i,
    confidence: 0.91,
  },
];

function extractTasteEntityRefs(clause: string): string[] {
  const refs: string[] = [];
  if (/主角/.test(clause)) refs.push('protagonist');
  if (/女主/.test(clause)) refs.push('heroine');
  for (const m of clause.matchAll(/[「『《"]([^」』》"\s]{2,12})[」』》"]/g)) {
    const name = m[1]?.trim();
    if (name && !refs.includes(name) && refs.length < 4) refs.push(name);
  }
  return refs;
}

function inferTasteScope(clause: string, fullMessage: string): HindsightScope {
  if (CHAPTER_SCOPE_RE.test(clause) || CHAPTER_SCOPE_RE.test(fullMessage)) return 'chapter';
  if (GLOBAL_SCOPE_RE.test(clause) || GLOBAL_SCOPE_RE.test(fullMessage)) return 'global';
  return 'project';
}

/** Deterministic detector for positive authorial taste, favoritism, digression, and formal quirk cues. */
export function detectAuthorTasteDialogueSignals(
  userMessage: string,
  context: { readonly chapterId?: string | null } = {},
): DetectedAuthorTasteSignal[] {
  const trimmed = userMessage.trim();
  if (shouldSkipWholeUserMessage(trimmed)) return [];
  const chapterId = context.chapterId?.trim() || null;
  const dedup = new Map<string, DetectedAuthorTasteSignal>();
  for (const clause of splitCandidateClauses(trimmed)) {
    if (dedup.size >= 3 || shouldSkipCandidateClause(clause)) continue;
    for (const matched of POSITIVE_TASTE_MATCHERS) {
      if (dedup.size >= 3 || !matched.pattern.test(clause)) continue;
      const scope = inferTasteScope(clause, trimmed);
      const digest = createHash('sha256')
        .update(`${matched.topicSlug}:${clause.toLowerCase()}`)
        .digest('hex')
        .slice(0, 8);
      const canonicalKey = normalizeCanonicalKey(
        `author_taste:${matched.topicSlug}:${digest}`,
        'author_taste',
        clause,
      );
      if (dedup.has(canonicalKey)) continue;
      dedup.set(canonicalKey, {
        content: clause.slice(0, 260),
        positiveReplacement: null,
        domain: 'author_taste',
        craftCategory: 'narrative_craft',
        scope,
        chapterId: scope === 'chapter' ? chapterId : null,
        canonicalKey,
        entityRefs: extractTasteEntityRefs(clause),
        confidence: matched.confidence,
        matchedRule: matched.ruleId,
      });
    }
  }
  return [...dedup.values()];
}

export function createEditDiffTasteThrottleState(): EditDiffTasteThrottleState {
  return { occurrencesByPattern: new Map(), suggestionsShownByChapter: new Map() };
}

function splitFullSentences(text: string): string[] {
  return (text.replace(/\r\n?/g, '\n').match(/[^。！？!?\n]+[。！？!?]/gu) ?? [])
    .map((s) => s.replace(/\s+/g, '').trim())
    .filter((s) => s.length >= 4);
}

/** Computes effective non-whitespace edit delta and count of deleted full sentences. */
export function measureEffectiveEditDiff(
  beforeText: string,
  afterText: string,
): { readonly effectiveCharDelta: number; readonly deletedFullSentences: number } {
  const a = beforeText.replace(/\s+/g, '');
  const b = afterText.replace(/\s+/g, '');
  let prefix = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefix < minLen && a[prefix] === b[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < minLen - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix])
    suffix += 1;
  const effectiveCharDelta = Math.max(a.length - prefix - suffix, b.length - prefix - suffix);
  const afterSet = new Set(splitFullSentences(afterText));
  const deletedFullSentences = splitFullSentences(beforeText).filter(
    (s) => !afterSet.has(s),
  ).length;
  return { effectiveCharDelta, deletedFullSentences };
}

/** Dual conservative R18 detection locking adult-scoped taste away from cross-book global pool. */
export function resolveDualConservativeTasteRatingScope(input: {
  readonly texts: readonly string[];
  readonly allowAdult: boolean;
  readonly explicitScope?: HindsightRatingScope;
  readonly requestedTargetScope?: HindsightScope;
}): {
  readonly blocked: boolean;
  readonly effectiveRatingScope: HindsightRatingScope;
  readonly effectiveScope: HindsightScope;
  readonly clampedAdultFromGlobal: boolean;
} {
  const detectedAdult = input.texts.some(
    (t) => t.trim().length > 0 && detectConservativeRatingScope({ text: t }) === 'adult_only',
  );
  const wantsAdult = input.explicitScope === 'adult_only' || detectedAdult;
  if (!input.allowAdult && wantsAdult) {
    return {
      blocked: true,
      effectiveRatingScope: 'general',
      effectiveScope: 'project',
      clampedAdultFromGlobal: false,
    };
  }
  const effectiveRatingScope: HindsightRatingScope =
    input.allowAdult && wantsAdult ? 'adult_only' : 'general';
  let effectiveScope: HindsightScope = input.requestedTargetScope ?? 'project';
  let clampedAdultFromGlobal = false;
  if (effectiveRatingScope === 'adult_only' && effectiveScope === 'global') {
    effectiveScope = 'project';
    clampedAdultFromGlobal = true;
  }
  return { blocked: false, effectiveRatingScope, effectiveScope, clampedAdultFromGlobal };
}

/** Records a rejected edit-diff suggestion into `hs_retracted_fingerprints` to permanently silence it. */
export function rejectEditDiffTasteSuggestion(
  db: Database.Database,
  patternKey: string,
  reason = 'author_rejected_diff_suggestion',
): string {
  const fingerprint = normalizeHindsightFingerprint(`diff_taste:${patternKey}`);
  db.prepare(
    'INSERT OR REPLACE INTO hs_retracted_fingerprints (fingerprint, source_unit_id, reason, created_at_ms) VALUES (?, NULL, ?, ?)',
  ).run(fingerprint, reason, Date.now());
  return fingerprint;
}

/** Evaluates edit-diff taste suggestion against magnitude, tombstone, per-chapter cap, R18 lock, and repeat gates. */
export function evaluateEditDiffTasteSuggestion(
  db: Database.Database,
  input: EvaluateEditDiffTasteInput,
): EvaluateEditDiffTasteResult {
  const fingerprint = normalizeHindsightFingerprint(`diff_taste:${input.patternKey}`);
  const rawFp = normalizeHindsightFingerprint(input.patternKey);
  const { effectiveCharDelta, deletedFullSentences } = measureEffectiveEditDiff(
    input.beforeText,
    input.afterText,
  );
  const rating = resolveDualConservativeTasteRatingScope({
    texts: [input.beforeText, input.afterText, input.proposedContent],
    allowAdult: input.allowAdult,
    explicitScope: input.ratingScope,
    requestedTargetScope: input.targetScope,
  });
  const base = {
    effectiveCharDelta,
    deletedFullSentences,
    fingerprint,
    effectiveRatingScope: rating.effectiveRatingScope,
    effectiveScope: rating.effectiveScope,
    clampedAdultFromGlobal: rating.clampedAdultFromGlobal,
  };
  if (rating.blocked) return { ...base, status: 'blocked_adult_track', occurrences: 0 };
  if (
    effectiveCharDelta < DEFAULT_DIFF_EXTRACT_MIN_CHARS &&
    deletedFullSentences < DEFAULT_DIFF_EXTRACT_MIN_DELETED_SENTENCES
  ) {
    return {
      ...base,
      status: 'below_edit_threshold',
      occurrences: input.throttleState?.occurrencesByPattern.get(fingerprint) ?? 0,
    };
  }
  const retractedHit = db
    .prepare(
      'SELECT fingerprint FROM hs_retracted_fingerprints WHERE fingerprint IN (?, ?) LIMIT 1',
    )
    .get(fingerprint, rawFp);
  if (retractedHit) return { ...base, status: 'suppressed_retracted', occurrences: 0 };
  const state = input.throttleState ?? createEditDiffTasteThrottleState();
  const nextOccurrences = (state.occurrencesByPattern.get(fingerprint) ?? 0) + 1;
  state.occurrencesByPattern.set(fingerprint, nextOccurrences);
  if (nextOccurrences < DEFAULT_DIFF_EXTRACT_MIN_OCCURRENCES)
    return { ...base, status: 'accumulating', occurrences: nextOccurrences };
  const shown = state.suggestionsShownByChapter.get(input.chapterId) ?? 0;
  if (shown >= DEFAULT_DIFF_SUGGESTION_MAX_PER_CHAPTER)
    return { ...base, status: 'chapter_cap_reached', occurrences: nextOccurrences };
  state.suggestionsShownByChapter.set(input.chapterId, shown + 1);
  return { ...base, status: 'ready_to_suggest', occurrences: nextOccurrences };
}
