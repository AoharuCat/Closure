/**
 * Zero-side-effect dry-run evaluator for project writing rules and conditional feedback.
 * Pure TypeScript: zero `node:fs`, zero DB, zero LLM, never consumes `ephemeralRevisionNote`.
 */

import {
  CONDITIONAL_FEEDBACK_DEFAULT_MAX_MATCHED_RULES,
  CONDITIONAL_FEEDBACK_DEFAULT_MAX_TOTAL_CHARS,
  doesEphemeralRevisionNoteApply,
  formatConditionalFeedbackPromptBlock,
  isConditionalFeedbackConditionMatched,
  isConditionalFeedbackRuleExpiredByTtl,
  isRuleEligibleForAutoSurgicalRewrite,
  mergeAntiClicheWordbanks,
  resolveEffectiveRatingTrack,
  type AntiClicheWordbankOverride,
  type ChapterRuleOverrides,
  type ConditionalFeedbackMatchContext,
  type ConditionalFeedbackRatingScope,
  type ConditionalFeedbackRule,
  type ConditionalFeedbackRuleLayer,
  type ConditionalFeedbackTtlCheckOptions,
  type EffectiveRatingTrackDecision,
  type WritingRulesConfig,
} from '@closure/shared-contracts';
import { compileCameraDiscipline } from './cameraDisciplineCompiler';
import { stripStructuredRestrictedBlocks } from './dualTrackCanonIsolation';
import { compileFiveStageStyleSlot } from './styleSuites';

export type WritingRuleDryRunExclusionReason =
  | 'disabled'
  | 'expired_ttl'
  | 'scope_mismatch'
  | 'adult_track_blocked'
  | 'condition_mismatch'
  | 'budget_truncated';

export interface WritingRuleDryRunEntry {
  readonly ruleId: string;
  readonly title: string;
  readonly matched: boolean;
  readonly exclusionReason?: WritingRuleDryRunExclusionReason;
  readonly autoRewriteEligible: boolean;
  readonly ruleLayer: ConditionalFeedbackRuleLayer;
  readonly ratingScope: ConditionalFeedbackRatingScope;
  readonly priority: number;
}

export interface WritingRuleForbiddenTermHit {
  readonly term: string;
  readonly count: number;
}

export interface WritingRulesDryRunInput {
  readonly rulesConfig: WritingRulesConfig;
  readonly chapterOverrides?: ChapterRuleOverrides;
  readonly context: ConditionalFeedbackMatchContext;
  readonly ttlOptions?: ConditionalFeedbackTtlCheckOptions;
  readonly sampleDraftText?: string;
  readonly wordbankOverride?: AntiClicheWordbankOverride | null;
  readonly includeEphemeralNote?: boolean;
}

export interface WritingRulesDryRunResult {
  readonly effectiveRatingTrack: EffectiveRatingTrackDecision;
  readonly allowAdult: boolean;
  readonly effectiveAutoRewrite: boolean;
  readonly matchedRules: readonly WritingRuleDryRunEntry[];
  readonly excludedRules: readonly WritingRuleDryRunEntry[];
  readonly ruleEvaluations: readonly WritingRuleDryRunEntry[];
  readonly ephemeralNoteWouldApply: boolean;
  readonly ephemeralNoteTargetChapterId?: string;
  readonly compiledPromptPreview: string;
  readonly forbiddenTermHits: readonly WritingRuleForbiddenTermHit[];
  readonly estimatedPromptTokens: number;
}

const REDACTED_ADULT_RULE_TITLE = '[adult_only redacted]';
const CJK_CHAR_RE = /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/g;

function estimatePromptTokens(text: string): number {
  if (!text) return 0;
  const compact = text.replace(/\s+/g, '');
  if (!compact) return 0;
  const cjkMatches = compact.match(CJK_CHAR_RE);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const nonCjkCount = Math.max(0, compact.length - cjkCount);
  return Math.ceil(cjkCount * 0.75 + nonCjkCount * 0.25);
}

function countOccurrences(text: string, needle: string): number {
  if (!text || !needle) return 0;
  let count = 0;
  let idx = 0;
  while (idx <= text.length - needle.length) {
    const found = text.indexOf(needle, idx);
    if (found < 0) break;
    count += 1;
    idx = found + needle.length;
  }
  return count;
}

function resolveEffectiveAutoRewrite(
  config: WritingRulesConfig,
  overrides?: ChapterRuleOverrides,
): boolean {
  if (typeof overrides?.autoRewrite === 'boolean') return overrides.autoRewrite;
  if (typeof config.autoRewrite === 'boolean') return config.autoRewrite;
  return true;
}

function buildEntry(params: {
  rule: ConditionalFeedbackRule;
  matched: boolean;
  exclusionReason?: WritingRuleDryRunExclusionReason;
  allowAdult: boolean;
  effectiveAutoRewrite: boolean;
}): WritingRuleDryRunEntry {
  const ratingScope: ConditionalFeedbackRatingScope = params.rule.ratingScope ?? 'general';
  const ruleLayer: ConditionalFeedbackRuleLayer = params.rule.ruleLayer ?? 'prose';
  const priority =
    typeof params.rule.priority === 'number' && Number.isFinite(params.rule.priority)
      ? params.rule.priority
      : 0;
  const redact = ratingScope === 'adult_only' && !params.allowAdult;
  const autoRewriteEligible =
    params.matched &&
    params.effectiveAutoRewrite &&
    isRuleEligibleForAutoSurgicalRewrite(params.rule);

  return {
    ruleId: params.rule.id,
    title: redact ? REDACTED_ADULT_RULE_TITLE : params.rule.title,
    matched: params.matched,
    ...(params.exclusionReason ? { exclusionReason: params.exclusionReason } : {}),
    autoRewriteEligible,
    ruleLayer,
    ratingScope,
    priority,
  };
}

function scanForbiddenTerms(
  sampleDraftText: string | undefined,
  activeForbiddenTerms: readonly string[],
  customLexicon: readonly string[] | undefined,
  wordbankOverride?: AntiClicheWordbankOverride | null,
): WritingRuleForbiddenTermHit[] {
  if (!sampleDraftText || !sampleDraftText.trim()) return [];
  const exempted = new Set([
    ...(wordbankOverride?.removeCliches ?? []),
    ...(wordbankOverride?.removeCrutchWords ?? []),
    ...(wordbankOverride?.removeFilterWords ?? []),
  ]);
  const merged = wordbankOverride
    ? mergeAntiClicheWordbanks(wordbankOverride, customLexicon)
    : null;
  const uniqueTerms = new Set<string>();
  for (const term of [
    ...activeForbiddenTerms,
    ...(customLexicon ?? []),
    ...(merged ? merged.allPreWriteBannedTerms : []),
  ]) {
    const clean = term.trim();
    if (clean && !exempted.has(clean)) uniqueTerms.add(clean);
  }
  const hits: WritingRuleForbiddenTermHit[] = [];
  for (const term of uniqueTerms) {
    const count = countOccurrences(sampleDraftText, term);
    if (count > 0) hits.push({ term, count });
  }
  hits.sort((a, b) => (b.count !== a.count ? b.count - a.count : a.term.localeCompare(b.term)));
  return hits;
}

/**
 * Pure, side-effect-free preview of how `WritingRulesConfig`, optional `ChapterRuleOverrides`,
 * and `ConditionalFeedbackRule[]` behave for a given chapter context and effective rating track.
 */
export function evaluateWritingRulesDryRun(
  input: WritingRulesDryRunInput,
): WritingRulesDryRunResult {
  const { rulesConfig, chapterOverrides, context, ttlOptions } = input;
  const bookDistributionProfile = rulesConfig.bookDistributionProfile;
  const distributionMode =
    bookDistributionProfile === 'public_serialized'
      ? 'public_platform'
      : chapterOverrides?.distributionPolicy?.distributionMode;
  const effectiveRatingTrack = resolveEffectiveRatingTrack({
    bookDistributionProfile,
    chapterDistributionMode: distributionMode,
  });
  // Fail-closed: caller context can narrow to general, never escalate past EffectiveRatingTrack.
  const allowAdult =
    effectiveRatingTrack.allowAdult &&
    (context.allowAdult === undefined || context.allowAdult === true);
  const effectiveAutoRewrite = resolveEffectiveAutoRewrite(rulesConfig, chapterOverrides);
  const effectiveEpisodeId = ttlOptions?.currentEpisodeId ?? context.episodeId ?? context.chapterId;
  const maxRules = Math.max(
    0,
    context.maxMatchedRules ?? CONDITIONAL_FEEDBACK_DEFAULT_MAX_MATCHED_RULES,
  );
  const maxChars = Math.max(
    0,
    context.maxTotalChars ?? CONDITIONAL_FEEDBACK_DEFAULT_MAX_TOTAL_CHARS,
  );

  const rules = rulesConfig.conditionalFeedbackRules ?? [];
  const excludedEntriesByIndex = new Map<number, WritingRuleDryRunEntry>();
  const candidates: Array<{ rule: ConditionalFeedbackRule; index: number; priority: number }> = [];

  for (let i = 0; i < rules.length; i += 1) {
    const rule = rules[i]!;
    const isAdultOnly = rule.ratingScope === 'adult_only';
    let reason: WritingRuleDryRunExclusionReason | undefined;

    if (isAdultOnly && !allowAdult) {
      reason = 'adult_track_blocked';
    } else if (!rule.enabled) {
      reason = 'disabled';
    } else if (
      isConditionalFeedbackRuleExpiredByTtl(
        rule.ttl,
        ttlOptions?.nowIso ?? null,
        effectiveEpisodeId,
      )
    ) {
      reason = 'expired_ttl';
    } else if (!rule.instruction?.trim() || !rule.applyTo?.includes(context.applyTo)) {
      reason = 'scope_mismatch';
    } else if (!isConditionalFeedbackConditionMatched(rule.condition, context)) {
      reason = 'condition_mismatch';
    }

    if (reason) {
      excludedEntriesByIndex.set(
        i,
        buildEntry({
          rule,
          matched: false,
          exclusionReason: reason,
          allowAdult,
          effectiveAutoRewrite,
        }),
      );
      continue;
    }

    const priority =
      typeof rule.priority === 'number' && Number.isFinite(rule.priority) ? rule.priority : 0;
    candidates.push({ rule, index: i, priority });
  }

  candidates.sort((a, b) =>
    b.priority !== a.priority ? b.priority - a.priority : a.index - b.index,
  );

  const matchedRaw: ConditionalFeedbackRule[] = [];
  const matchedEntriesByIndex = new Map<number, WritingRuleDryRunEntry>();
  let usedChars = 0;
  for (const item of candidates) {
    const len = item.rule.instruction.trim().length;
    if (matchedRaw.length >= maxRules || usedChars + len > maxChars) {
      excludedEntriesByIndex.set(
        item.index,
        buildEntry({
          rule: item.rule,
          matched: false,
          exclusionReason: 'budget_truncated',
          allowAdult,
          effectiveAutoRewrite,
        }),
      );
      continue;
    }
    matchedRaw.push(item.rule);
    usedChars += len;
    matchedEntriesByIndex.set(
      item.index,
      buildEntry({ rule: item.rule, matched: true, allowAdult, effectiveAutoRewrite }),
    );
  }

  const ruleEvaluations: WritingRuleDryRunEntry[] = [];
  const matchedRules: WritingRuleDryRunEntry[] = [];
  const excludedRules: WritingRuleDryRunEntry[] = [];
  for (let i = 0; i < rules.length; i += 1) {
    const matchedEntry = matchedEntriesByIndex.get(i);
    if (matchedEntry) {
      ruleEvaluations.push(matchedEntry);
      matchedRules.push(matchedEntry);
    } else {
      const excludedEntry = excludedEntriesByIndex.get(i)!;
      ruleEvaluations.push(excludedEntry);
      excludedRules.push(excludedEntry);
    }
  }

  const includeEphemeralNote = input.includeEphemeralNote !== false;
  const rawEphemeralNote = rulesConfig.ephemeralRevisionNote;
  const sanitizedEphemeralNote = rawEphemeralNote
    ? {
        ...rawEphemeralNote,
        text: stripStructuredRestrictedBlocks(rawEphemeralNote.text, {
          stripAdultOnly: !allowAdult,
          stripAuthorOnly: true,
        }).trim(),
      }
    : undefined;
  const ephemeralNote =
    sanitizedEphemeralNote && sanitizedEphemeralNote.text.length > 0
      ? sanitizedEphemeralNote
      : undefined;
  const ephemeralNoteWouldApply =
    includeEphemeralNote && doesEphemeralRevisionNoteApply(ephemeralNote, context.chapterId);

  const stageSlot =
    context.applyTo === 'revise' || context.applyTo === 'inline_edit'
      ? 'polishRevision'
      : 'proseNarrative';
  const styleBlock = compileFiveStageStyleSlot(rulesConfig.fiveStageStyle, stageSlot, {
    allowAdult,
  });
  const cameraChapterOverrides: ChapterRuleOverrides | undefined =
    !allowAdult && chapterOverrides
      ? {
          ...chapterOverrides,
          ...(chapterOverrides.distributionPolicy
            ? {
                distributionPolicy: {
                  ...chapterOverrides.distributionPolicy,
                  distributionMode: 'public_platform',
                },
              }
            : {}),
          ...(chapterOverrides.intimacyPackMode === 'sensory_literary' ||
          chapterOverrides.intimacyPackMode === 'raw_direct'
            ? { intimacyPackMode: 'platform_safe_edge' }
            : {}),
        }
      : chapterOverrides;
  const cameraConfig =
    !allowAdult &&
    rulesConfig.cameraDiscipline &&
    (rulesConfig.cameraDiscipline.contextualSubPacks.intimacyWelfare === 'sensory_literary' ||
      rulesConfig.cameraDiscipline.contextualSubPacks.intimacyWelfare === 'raw_direct')
      ? {
          ...rulesConfig.cameraDiscipline,
          contextualSubPacks: {
            ...rulesConfig.cameraDiscipline.contextualSubPacks,
            intimacyWelfare: 'platform_safe_edge' as const,
          },
        }
      : rulesConfig.cameraDiscipline;
  const cameraResult = compileCameraDiscipline(cameraConfig, {
    bookDistributionProfile: allowAdult ? bookDistributionProfile : 'public_serialized',
    distributionMode: allowAdult ? distributionMode : 'public_platform',
    chapterOverrides: cameraChapterOverrides,
  });
  const conditionalBlock = formatConditionalFeedbackPromptBlock({
    matchedRules: matchedRaw,
    ephemeralNote,
    chapterId: context.chapterId,
    includeEphemeralNote: ephemeralNoteWouldApply,
    maxTotalChars: maxChars,
  });

  const compiledPromptPreview = [styleBlock, cameraResult.stableRulesBlock, conditionalBlock]
    .filter((block) => block.trim().length > 0)
    .join('\n\n');

  const forbiddenTermHits = scanForbiddenTerms(
    input.sampleDraftText,
    cameraResult.activeForbiddenTerms,
    cameraResult.effectiveConfig.rhetoric.projectCustomLexicon,
    input.wordbankOverride,
  );

  return {
    effectiveRatingTrack,
    allowAdult,
    effectiveAutoRewrite,
    matchedRules,
    excludedRules,
    ruleEvaluations,
    ephemeralNoteWouldApply,
    ...(ephemeralNote?.targetChapterId
      ? { ephemeralNoteTargetChapterId: ephemeralNote.targetChapterId }
      : {}),
    compiledPromptPreview,
    forbiddenTermHits,
    estimatedPromptTokens: estimatePromptTokens(compiledPromptPreview),
  };
}
