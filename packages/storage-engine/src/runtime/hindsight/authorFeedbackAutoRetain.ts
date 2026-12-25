import { createHash } from 'node:crypto';
import {
  detectConservativeRatingScope,
  type AuthorOpinionReceiptPill,
  type HindsightDomain,
  type HindsightMentalModelKey,
  type HindsightRatingScope,
  type HindsightScope,
  type SelfRevisionLessonOutcome,
} from '@closure/shared-contracts';
import {
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import type { SessionPermissionMode } from '@closure/shell-core/security/securityAndScopeMiddleware';
import { assertNoSecretLeakInDto } from '@closure/shell-core/security/strictSecretVault';
import { notifyUI } from '@closure/shell-core/core/toolNotify';
import { reflectHindsightMentalModels } from './reflect';
import { retainHindsightMemory } from './retain';
import { recordSelfRevisionLesson } from './selfEvolution';
import {
  STRONG_DURABLE_DIRECTIVE_RE,
  hasCraftPreferencePolarity,
  neutralizeSessionDialoguePhrases,
  shouldSkipCandidateClause,
  shouldSkipWholeUserMessage,
  splitCandidateClauses,
  stripQuotedDialogueForCraftMatch,
} from './authorFeedbackSignalFilters';
import { normalizeCanonicalKey } from './store';

export type AuthorCraftCategory =
  'prose_style' | 'narrative_craft' | 'character_voice' | 'opening_craft' | 'pacing_rhythm';

export interface DetectedAuthorCraftOpinionSignal {
  readonly content: string;
  readonly positiveReplacement: string | null;
  readonly domain: HindsightDomain;
  readonly craftCategory: AuthorCraftCategory;
  readonly scope: HindsightScope;
  readonly chapterId: string | null;
  readonly canonicalKey: string;
  readonly entityRefs: string[];
  readonly confidence: number;
  readonly matchedRule: string;
}

export interface DetectAuthorOpinionContext {
  readonly chapterId?: string | null;
  readonly recentAssistantContext?: string;
  readonly structuredExtractor?: (
    userMessage: string,
    context?: { readonly chapterId?: string | null; readonly recentAssistantContext?: string },
  ) => readonly Partial<DetectedAuthorCraftOpinionSignal>[];
}

export interface AutoRetainAuthorFeedbackParams {
  readonly projectPath: string;
  readonly userMessage: string;
  readonly permissionMode?: SessionPermissionMode;
  readonly chapterId?: string | null;
  readonly recentAssistantContext?: string;
  readonly sessionId?: string;
  readonly globalDbPath?: string;
  readonly ratingScopeOverride?: HindsightRatingScope;
  readonly senderEvent?: { readonly sender?: { readonly id?: number } } | null;
  readonly structuredExtractor?: DetectAuthorOpinionContext['structuredExtractor'];
}

export interface AuthorOpinionAutoRetainReceipt extends AuthorOpinionReceiptPill {
  readonly retainedCount: number;
  readonly allUnitIds: string[];
  readonly allReceipts: AuthorOpinionReceiptPill[];
  readonly clampedAdultFromGlobal: boolean;
  readonly rebuiltModels: HindsightMentalModelKey[];
  readonly pillLabel: string;
}

export interface VerifiedSelfRevisionLessonInput {
  readonly lessonId?: string;
  readonly chapterId?: string | null;
  readonly defectKind: string;
  readonly patternSignature: string;
  readonly domain?: HindsightDomain;
  readonly summary?: string;
  readonly beforeExcerpt: string;
  readonly afterExcerpt: string;
  readonly positiveReplacement?: string | null;
  readonly counterfactualDelta:
    | number
    | {
        readonly l1PenaltyDelta: number;
        readonly pairwiseOutcome: 'improved' | 'tie' | 'regressed';
        readonly scoreDelta: number;
        readonly voicePreserved: boolean;
      };
  readonly verifiedImproved: boolean;
  readonly rationale?: string;
  readonly entityRefs?: readonly string[];
  readonly ratingScope?: HindsightRatingScope;
  readonly embedding?: readonly number[];
}

export interface RecordVerifiedSelfEvolutionContext {
  readonly chapterId?: string | null;
  readonly globalDbPath?: string;
  readonly ratingScopeOverride?: HindsightRatingScope;
  readonly senderEvent?: { readonly sender?: { readonly id?: number } } | null;
}

export interface RecordedSelfEvolutionSummary {
  readonly sandboxShortCircuited: boolean;
  readonly effectiveAllowAdult: boolean;
  readonly totalCandidates: number;
  readonly recordedCount: number;
  readonly promotedObservationCount: number;
  readonly promotedCharterCount: number;
  readonly skippedCount: number;
  readonly outcomes: Array<{
    readonly patternSignature: string;
    readonly defectKind: string;
    readonly outcome: SelfRevisionLessonOutcome;
    readonly unitId: string | null;
    readonly proofCount: number;
  }>;
  readonly receipts: AuthorOpinionReceiptPill[];
  readonly rebuiltModels: HindsightMentalModelKey[];
}

const MAX_AUTO_SIGNALS_PER_TURN = 3;
const CHAPTER_SCOPE_RE =
  /(?:仅(?:限)?这(?:一)?章|只(?:限)?这(?:一)?章|本章仅|仅(?:限)?这(?:一)?段|只(?:限)?这(?:一)?段|这一段先|这章先|only\s+this\s+(?:chapter|scene)|just\s+this\s+(?:chapter|scene))/i;
const GLOBAL_SCOPE_RE =
  /(?:以后所有书|所有书都|跨书|每本书|所有作品|全部作品|以后写书都|全局记住|across\s+all\s+books|for\s+all\s+books|every\s+book)/i;
const EXPLICIT_REMEMBER_CRAFT_RE =
  /(?:记住以后|以后(?:所有书|写书)?(?:不要|别|都要|尽量|保持|少|多)|跨书记住|全书(?:统一|保持|不要|别|少|多)|from\s+now\s+on|always\s+avoid)/i;
const FACTUAL_PLOT_SETTING_RE = /(?:叫什么|在哪里|几岁|关系是|设定成|改名叫)/;

interface CraftPatternMatcher {
  readonly ruleId: string;
  readonly pattern: RegExp;
  readonly domain: HindsightDomain;
  readonly craftCategory: AuthorCraftCategory;
  readonly topicSlug: string;
  readonly confidence: number;
}

const CRAFT_PATTERN_MATCHERS: readonly CraftPatternMatcher[] = [
  {
    ruleId: 'character_voice_dialogue',
    pattern:
      /(?:说话|台词|对话|语气|声线|口吻|口癖|人设|主角[^，。；\n]{0,10}(?:冷|狠|寡言|毒舌|克制|别解释|少废话)|character\s+voice|dialogue\s+tone)/i,
    domain: 'character_voice',
    craftCategory: 'character_voice',
    topicSlug: 'character_voice_dialogue',
    confidence: 0.9,
  },
  {
    ruleId: 'psychology_over_analysis',
    pattern:
      /(?:心理剖析|心理描写|内心独白|内心戏|心理活动|过度解释|别总解释|不要总解释|少解释|别解释心理|解释潜台词|telling|over-explain)/i,
    domain: 'prose_style',
    craftCategory: 'prose_style',
    topicSlug: 'psychology_over_analysis',
    confidence: 0.92,
  },
  {
    ruleId: 'purple_prose_white_sketch',
    pattern:
      /(?:紫散文|辞藻|华丽辞藻|太腻|堆砌形容词|形容词太多|白描|平实|克制描写|去装饰|purple\s+prose|ornate\s+prose)/i,
    domain: 'prose_style',
    craftCategory: 'prose_style',
    topicSlug: 'purple_prose_white_sketch',
    confidence: 0.92,
  },
  {
    ruleId: 'banned_filler_words',
    pattern:
      /(?:微微|狠狠|顿时|不由得|不禁|一瞬间|嘴角勾起|眼神一凛|瞳孔骤缩|嘴角上扬|高频词|口头禅词|禁用词|套话|陈词滥调|ai味|cliche)/i,
    domain: 'prose_style',
    craftCategory: 'prose_style',
    topicSlug: 'banned_filler_words',
    confidence: 0.94,
  },
  {
    ruleId: 'summary_ending_lecturing',
    pattern:
      /(?:段尾总结|升华说教|说教|鸡汤|反问句结尾|总结句|播音腔|论文腔|检讨书|summary\s+ending)/i,
    domain: 'prose_style',
    craftCategory: 'prose_style',
    topicSlug: 'summary_ending_lecturing',
    confidence: 0.91,
  },
  {
    ruleId: 'opening_craft_pacing',
    pattern:
      /(?:开篇|开头|前三章|黄金三章|首章|第一章开头|慢热|切入太慢|开场钩子|opening\s+(?:pace|hook))/i,
    domain: 'opening_hook',
    craftCategory: 'opening_craft',
    topicSlug: 'opening_pace_and_hook',
    confidence: 0.92,
  },
  {
    ruleId: 'combat_and_scene_pacing',
    pattern:
      /(?:打斗节奏|战斗节奏|冲突节奏|节奏|拖沓|太水|精简描写|少注水|留白|张力|pacing|rhythm)/i,
    domain: 'narrative_craft',
    craftCategory: 'pacing_rhythm',
    topicSlug: 'scene_and_combat_pacing',
    confidence: 0.9,
  },
  {
    ruleId: 'narrative_structure_craft',
    pattern:
      /(?:视角|第三人称|第一人称|全知视角|信息差|伏笔|悬念|章末钩子|镜头感|景别|场面调度|镜头拉远|show\s+don'?t\s+tell)/i,
    domain: 'narrative_craft',
    craftCategory: 'narrative_craft',
    topicSlug: 'narrative_structure_craft',
    confidence: 0.88,
  },
];

function inferScope(clause: string, fullMessage: string): HindsightScope {
  if (CHAPTER_SCOPE_RE.test(clause) || CHAPTER_SCOPE_RE.test(fullMessage)) return 'chapter';
  if (GLOBAL_SCOPE_RE.test(clause) || GLOBAL_SCOPE_RE.test(fullMessage)) return 'global';
  return 'project';
}

function extractPositiveReplacement(clause: string): string | null {
  for (const re of [
    /(?:给我|改用|换成|改写成|多用|请用|保持|改为)\s*([^，。！？；\n]{2,40})/,
    /(?:instead\s+use|replace\s+with|prefer)\s+([^.,!?\n]{2,48})/i,
  ]) {
    const candidate = clause.match(re)?.[1]?.trim();
    if (!candidate) continue;
    if (
      /^[一-龥]{2,3}$/.test(candidate) &&
      !/(?:白描|短句|长句|留白|动作|对白|对话|克制|冷硬|紧凑|快节奏)/.test(candidate)
    )
      continue;
    return candidate.slice(0, 60);
  }
  return null;
}

function extractEntityRefs(clause: string): string[] {
  const refs: string[] = [];
  if (/主角/.test(clause)) refs.push('protagonist');
  if (/女主/.test(clause)) refs.push('heroine');
  if (/反派/.test(clause)) refs.push('antagonist');
  for (const m of clause.matchAll(/[「『《"]([^」』》"\s]{2,12})[」』》"]/g)) {
    const name = m[1]?.trim();
    if (name && !refs.includes(name) && refs.length < 4) refs.push(name);
  }
  return refs;
}

function buildCanonicalKeyForSignal(
  domain: HindsightDomain,
  topicSlug: string,
  clause: string,
): string {
  if (topicSlug !== 'general_craft_pref')
    return normalizeCanonicalKey(`author_pref:${domain}:${topicSlug}`, domain, clause);
  const digest = createHash('sha256')
    .update(clause.trim().toLowerCase())
    .digest('hex')
    .slice(0, 10);
  return normalizeCanonicalKey(`author_pref:${domain}:pref_${digest}`, domain, clause);
}

function mapCategoryToDomain(category: AuthorCraftCategory): HindsightDomain {
  if (category === 'prose_style') return 'prose_style';
  if (category === 'character_voice') return 'character_voice';
  if (category === 'opening_craft') return 'opening_hook';
  return 'narrative_craft';
}

/** Deterministic, zero-LLM heuristic (+ optional structured extractor) detecting durable craft opinions. */
export function detectAuthorCraftOpinionSignals(
  userMessage: string,
  context: DetectAuthorOpinionContext = {},
): DetectedAuthorCraftOpinionSignal[] {
  const trimmed = userMessage.trim();
  if (shouldSkipWholeUserMessage(trimmed)) return [];

  const deduped = new Map<string, DetectedAuthorCraftOpinionSignal>();
  const chapterId = context.chapterId?.trim() || null;
  const pushSignal = (signal: DetectedAuthorCraftOpinionSignal) => {
    if (deduped.size < MAX_AUTO_SIGNALS_PER_TURN && !deduped.has(signal.canonicalKey)) {
      deduped.set(signal.canonicalKey, signal);
    }
  };

  if (context.structuredExtractor) {
    try {
      for (const item of context.structuredExtractor(trimmed, {
        chapterId,
        recentAssistantContext: context.recentAssistantContext,
      })) {
        const content = item.content?.trim();
        if (!content) continue;
        const craftCategory: AuthorCraftCategory = item.craftCategory ?? 'prose_style';
        const domain: HindsightDomain = item.domain ?? mapCategoryToDomain(craftCategory);
        const scope: HindsightScope = item.scope ?? inferScope(content, trimmed);
        const canonicalKey = item.canonicalKey?.trim()
          ? normalizeCanonicalKey(item.canonicalKey, domain, content)
          : buildCanonicalKeyForSignal(domain, 'general_craft_pref', content);
        pushSignal({
          content: content.slice(0, 260),
          positiveReplacement: item.positiveReplacement?.trim() || null,
          domain,
          craftCategory,
          scope,
          chapterId: scope === 'chapter' ? (item.chapterId ?? chapterId) : null,
          canonicalKey,
          entityRefs: [...(item.entityRefs ?? extractEntityRefs(content))],
          confidence: typeof item.confidence === 'number' ? item.confidence : 0.9,
          matchedRule: item.matchedRule ?? 'structured_extractor',
        });
      }
    } catch {
      // Never break user turns if optional extractor throws.
    }
  }

  for (const clause of splitCandidateClauses(trimmed)) {
    if (deduped.size >= MAX_AUTO_SIGNALS_PER_TURN) break;
    if (shouldSkipCandidateClause(clause)) continue;

    // Mask session/chat-level "对话" so chat meta-phrases never trigger novel character_voice.
    const signalText = neutralizeSessionDialoguePhrases(clause);
    if (signalText.length < 4) continue;
    if (signalText !== clause && shouldSkipCandidateClause(signalText)) continue;

    const craftMatchText = stripQuotedDialogueForCraftMatch(signalText);
    if (craftMatchText.length < 4) continue;

    const matched = CRAFT_PATTERN_MATCHERS.find((m) => m.pattern.test(craftMatchText));
    const hasPolarity = hasCraftPreferencePolarity(signalText);
    if (!hasPolarity) continue;

    if (!matched) {
      if (!EXPLICIT_REMEMBER_CRAFT_RE.test(signalText) || FACTUAL_PLOT_SETTING_RE.test(signalText))
        continue;
    }

    const hasStrongDurable = STRONG_DURABLE_DIRECTIVE_RE.test(signalText);
    const domain: HindsightDomain = matched ? matched.domain : 'prose_style';
    const craftCategory: AuthorCraftCategory = matched ? matched.craftCategory : 'prose_style';
    const topicSlug = matched ? matched.topicSlug : 'general_craft_pref';
    const scope = inferScope(clause, trimmed);
    pushSignal({
      content: clause.slice(0, 260),
      positiveReplacement: extractPositiveReplacement(clause),
      domain,
      craftCategory,
      scope,
      chapterId: scope === 'chapter' ? chapterId : null,
      canonicalKey: buildCanonicalKeyForSignal(domain, topicSlug, clause),
      entityRefs: extractEntityRefs(clause),
      confidence: matched
        ? hasStrongDurable
          ? Math.min(0.98, matched.confidence + 0.04)
          : matched.confidence
        : 0.85,
      matchedRule: matched ? matched.ruleId : 'explicit_durable_directive',
    });
  }

  return [...deduped.values()];
}

function buildReceiptPillLabel(receipts: readonly AuthorOpinionReceiptPill[]): string {
  if (receipts.length === 0) return '';
  return receipts.length === 1
    ? `已记住 1 条偏好：${receipts[0]!.summary}`
    : `已记住 ${receipts.length} 条创作偏好`;
}

/**
 * Silent-by-default author feedback auto-crystallization:
 * - Fail-Closed on `00000` sandbox (returns `null`, zero DB writes).
 * - Fail-Closed on `EffectiveRatingTrack` (`adult_only` never promoted to `global`; all-ages never stores `adult_only`).
 * - Retains (`source: 'author_explicit'`) -> reflects bounded Mental Models -> returns secret-checked receipt pill.
 */
export function autoRetainAuthorFeedbackTurn(
  params: AutoRetainAuthorFeedbackParams,
): AuthorOpinionAutoRetainReceipt | null {
  if (params.permissionMode === 'readonly') return null;
  const projectPath = params.projectPath?.trim();
  if (
    !projectPath ||
    isShowcaseSandboxTarget({ projectPath, event: params.senderEvent ?? undefined })
  )
    return null;

  const signals = detectAuthorCraftOpinionSignals(params.userMessage, {
    chapterId: params.chapterId,
    recentAssistantContext: params.recentAssistantContext,
    structuredExtractor: params.structuredExtractor,
  });
  if (signals.length === 0) return null;

  const track = resolveProjectEffectiveRatingTrack(projectPath, {
    targetChapterId: params.chapterId ?? undefined,
  });
  const wantsAdult =
    params.ratingScopeOverride === 'adult_only' ||
    detectConservativeRatingScope({ text: params.userMessage }) === 'adult_only';
  if (!track.allowAdult && wantsAdult) return null;
  const effectiveRatingScope: HindsightRatingScope =
    track.allowAdult &&
    (wantsAdult || (track.ratingScope === 'adult_only' && params.ratingScopeOverride !== 'general'))
      ? 'adult_only'
      : 'general';

  const allReceipts: AuthorOpinionReceiptPill[] = [];
  const allUnitIds: string[] = [];
  const dirtyModels = new Set<HindsightMentalModelKey>();
  const touchedScopes = new Set<HindsightRatingScope>();
  let totalSuperseded = 0;
  let clampedAdultFromGlobal = false;
  let anyGlobal = false;

  for (const signal of signals) {
    let targetScope: HindsightScope = signal.scope;
    if (effectiveRatingScope === 'adult_only' && targetScope === 'global') {
      targetScope = 'project';
      clampedAdultFromGlobal = true;
    }
    if (targetScope === 'global') anyGlobal = true;

    const retained = retainHindsightMemory(
      projectPath,
      {
        content: signal.content,
        positiveReplacement: signal.positiveReplacement,
        source: 'author_explicit',
        domain: signal.domain,
        scope: targetScope,
        ratingScope: effectiveRatingScope,
        chapterId:
          targetScope === 'chapter' ? (signal.chapterId ?? params.chapterId ?? null) : null,
        entityRefs: signal.entityRefs,
        canonicalKey: signal.canonicalKey,
        confidence: signal.confidence,
        asDirective: true,
        evidenceIds: params.sessionId ? [`turn:${params.sessionId}`] : [],
      },
      { globalDbPath: params.globalDbPath },
    );

    allReceipts.push(retained.receipt);
    allUnitIds.push(retained.unit.unitId);
    totalSuperseded += retained.supersededUnitIds.length;
    touchedScopes.add(effectiveRatingScope);
    for (const mk of retained.markedDirtyModels) dirtyModels.add(mk);
  }

  const reflected = reflectHindsightMentalModels(
    projectPath,
    {
      modelKeys: dirtyModels.size > 0 ? [...dirtyModels] : undefined,
      ratingScopes: touchedScopes.size > 0 ? [...touchedScopes] : ['general'],
      includeGlobal: anyGlobal,
    },
    { globalDbPath: params.globalDbPath },
  );

  const primary = allReceipts[0];
  if (!primary) return null;

  const receiptPill: AuthorOpinionAutoRetainReceipt = {
    ...primary,
    supersededCount: totalSuperseded,
    retainedCount: allReceipts.length,
    allUnitIds,
    allReceipts,
    clampedAdultFromGlobal,
    rebuiltModels: reflected.rebuiltModels.map((m) => m.modelKey),
    pillLabel: buildReceiptPillLabel(allReceipts),
  };
  assertNoSecretLeakInDto(receiptPill);
  notifyUI({ type: 'hindsight:changed', projectPath });
  return receiptPill;
}

/** Alias used by `agentIpc.ts` turn completion hook. */
export const maybeAutoRetainAuthorFeedback = autoRetainAuthorFeedbackTurn;

/** Non-throwing turn-completion helper for `agentIpc.ts` (silent by default, emits receipt pill when retained). */
export function tryAutoRetainAuthorFeedbackForTurn(params: {
  readonly projectPath: string | undefined;
  readonly userMessage: string | undefined;
  readonly sessionId: string;
  readonly permissionMode?: SessionPermissionMode;
  readonly isResumeTurn?: boolean;
  readonly senderEvent?: { readonly sender?: { readonly id?: number } } | null;
  readonly emitEvent?: (event: { type: string; data: unknown }) => void;
}): AuthorOpinionAutoRetainReceipt | null {
  if (
    params.permissionMode === 'readonly' ||
    !params.projectPath ||
    !params.userMessage ||
    !params.userMessage.trim() ||
    params.isResumeTurn
  ) {
    return null;
  }
  try {
    const receipt = autoRetainAuthorFeedbackTurn({
      projectPath: params.projectPath,
      userMessage: params.userMessage,
      permissionMode: params.permissionMode,
      sessionId: params.sessionId,
      senderEvent: params.senderEvent,
    });
    if (receipt && params.emitEvent) {
      params.emitEvent({ type: 'opinion_receipt', data: receipt });
    }
    return receipt;
  } catch {
    return null;
  }
}

/** Shell-side bridge recording verified `1 -> 2 -> 3` self-revision lessons into Hindsight. */
export function recordVerifiedChapterSelfEvolution(
  projectPath: string,
  lessons: readonly VerifiedSelfRevisionLessonInput[],
  context: RecordVerifiedSelfEvolutionContext = {},
): RecordedSelfEvolutionSummary {
  const trimmedPath = projectPath?.trim();
  if (
    !trimmedPath ||
    isShowcaseSandboxTarget({ projectPath: trimmedPath, event: context.senderEvent ?? undefined })
  ) {
    return {
      sandboxShortCircuited: true,
      effectiveAllowAdult: false,
      totalCandidates: lessons.length,
      recordedCount: 0,
      promotedObservationCount: 0,
      promotedCharterCount: 0,
      skippedCount: lessons.length,
      outcomes: [],
      receipts: [],
      rebuiltModels: [],
    };
  }

  const track = resolveProjectEffectiveRatingTrack(trimmedPath, {
    targetChapterId: context.chapterId ?? undefined,
  });
  let recordedCount = 0;
  let promotedObservationCount = 0;
  let promotedCharterCount = 0;
  let skippedCount = 0;
  const outcomes: RecordedSelfEvolutionSummary['outcomes'] = [];
  const receipts: AuthorOpinionReceiptPill[] = [];
  const rebuiltSet = new Set<HindsightMentalModelKey>();

  for (const lesson of lessons) {
    const rawDelta =
      typeof lesson.counterfactualDelta === 'number'
        ? lesson.counterfactualDelta
        : lesson.counterfactualDelta.scoreDelta;
    const voiceBlocked =
      typeof lesson.counterfactualDelta === 'object' &&
      (lesson.counterfactualDelta.voicePreserved === false ||
        lesson.counterfactualDelta.pairwiseOutcome === 'regressed');
    const wantsAdult =
      lesson.ratingScope === 'adult_only' ||
      context.ratingScopeOverride === 'adult_only' ||
      detectConservativeRatingScope({
        text: [
          lesson.beforeExcerpt,
          lesson.afterExcerpt,
          lesson.positiveReplacement ?? '',
          lesson.summary ?? lesson.rationale ?? '',
        ].join('\n'),
      }) === 'adult_only';

    if (!track.allowAdult && wantsAdult) {
      skippedCount += 1;
      outcomes.push({
        patternSignature: lesson.patternSignature,
        defectKind: lesson.defectKind,
        outcome: 'skipped_unverified',
        unitId: null,
        proofCount: 0,
      });
      continue;
    }

    const effectiveRatingScope: HindsightRatingScope =
      track.allowAdult &&
      (wantsAdult ||
        (track.ratingScope === 'adult_only' &&
          lesson.ratingScope !== 'general' &&
          context.ratingScopeOverride !== 'general'))
        ? 'adult_only'
        : 'general';

    const result = recordSelfRevisionLesson(
      trimmedPath,
      {
        defectKind: lesson.defectKind,
        patternSignature: lesson.patternSignature,
        domain: lesson.domain,
        summary: lesson.summary ?? lesson.rationale,
        beforeExcerpt: lesson.beforeExcerpt,
        afterExcerpt: lesson.afterExcerpt,
        positiveReplacement: lesson.positiveReplacement ?? null,
        counterfactualDelta: voiceBlocked ? 0 : rawDelta,
        verifiedImproved: lesson.verifiedImproved === true && !voiceBlocked,
        chapterId: lesson.chapterId ?? context.chapterId ?? null,
        entityRefs: lesson.entityRefs ? [...lesson.entityRefs] : undefined,
        ratingScope: effectiveRatingScope,
        evidenceId: lesson.lessonId,
        embedding: lesson.embedding ? [...lesson.embedding] : undefined,
      },
      { globalDbPath: context.globalDbPath },
    );

    outcomes.push({
      patternSignature: lesson.patternSignature,
      defectKind: lesson.defectKind,
      outcome: result.outcome,
      unitId: result.unit?.unitId ?? null,
      proofCount: result.proofCount,
    });
    if (result.outcome === 'recorded_experience') recordedCount += 1;
    else if (result.outcome === 'promoted_observation') {
      recordedCount += 1;
      promotedObservationCount += 1;
    } else if (result.outcome === 'promoted_charter') {
      recordedCount += 1;
      promotedCharterCount += 1;
    } else skippedCount += 1;

    if (result.receipt) receipts.push(result.receipt);
    for (const mk of result.rebuiltModels) rebuiltSet.add(mk);
  }

  const summary: RecordedSelfEvolutionSummary = {
    sandboxShortCircuited: false,
    effectiveAllowAdult: track.allowAdult,
    totalCandidates: lessons.length,
    recordedCount,
    promotedObservationCount,
    promotedCharterCount,
    skippedCount,
    outcomes,
    receipts,
    rebuiltModels: [...rebuiltSet],
  };
  assertNoSecretLeakInDto(summary);
  if (recordedCount > 0 || rebuiltSet.size > 0) {
    notifyUI({ type: 'hindsight:changed', projectPath: trimmedPath });
  }
  return summary;
}
