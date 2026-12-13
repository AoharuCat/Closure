import type { SessionMessage } from '../types';
import type { ThinkingKind } from '@closure/shared-contracts';
import { THINKING_PROFILES } from '@closure/shared-contracts';
import type { PinnedContextItem } from './pinnedContext';
import type { SummarizationGenerateFn, CompactionResult } from './summarizer';
import {
  estimateTokens,
  estimateMessagesTokens,
  shouldTriggerCompaction,
  isProjectionOverflow,
  resolveContextWindowTokens,
  clampRedlinePercent,
  COMPACTION_TARGET_RATIO,
} from './tokenEstimator';
import { renderPinnedContext, estimatePinnedTokens } from './pinnedContext';
import { compactWithSummarization, rethrowControlFailure } from './summarizer';
import {
  enforceToolPairIntegrity,
  extractExemptMessages,
  hasProtectedThinkingSignature,
} from './exemption';
import { bumpCompactionEpoch } from '../tool/readCacheAndRange';
import { computeSteppedCutoff } from './steppedSlidingWindow';
import { logger } from '../logger';

/** W3A Phase 1 two-stage thresholds: 50% deterministic pruning, 80% pair-safe LLM summarization. */
export const PRUNE_THRESHOLD_PERCENT = 50;
export const SUMMARIZE_THRESHOLD_PERCENT = 80;
export const REHYDRATION_CHAPTER_TAIL_CHARS = 1_500;
export const TOOL_PRUNE_CHAR_THRESHOLD = 1_200;
const TOOL_PRUNE_HEAD_CHARS = 400;
const TOOL_PRUNE_TAIL_CHARS = 200;

export interface ContextState {
  compactedSummary?: string;
  compactionCount: number;
  /** Monotonic epoch incremented on every 50% prune or 80% compaction; revokes older read receipts. */
  compactionEpoch?: number;
  lastCompactionAt?: number;
  totalCompactedMessages: number;
  tokenCalibrationRatio: number;
  lastSessionStateNoteHash?: string;
  lastInjectedColdStartSkillHash?: string;
}

export function createDefaultContextState(): ContextState {
  return {
    compactionCount: 0,
    compactionEpoch: 0,
    totalCompactedMessages: 0,
    tokenCalibrationRatio: 1.0,
  };
}

export interface DeterministicPruneResult {
  readonly messages: SessionMessage[];
  readonly prunedCount: number;
  readonly savedChars: number;
  readonly protectedThinkingCount: number;
}

export interface PostCompactionRehydrationInput {
  readonly activeSkillName?: string;
  readonly activeSkillContent?: string;
  readonly recentChapterTail?: string;
  readonly maxChapterTailChars?: number;
}

export interface PostCompactionRehydrationResult {
  readonly block: string;
  readonly hasSkillRehydration: boolean;
  readonly activeSkillName?: string;
  readonly chapterTailChars: number;
}

export interface ContextManagerInput {
  systemPrompt: string;
  messages: SessionMessage[];
  contextState: ContextState;
  pinnedContext?: PinnedContextItem[];
  generate: SummarizationGenerateFn;
  abort: AbortSignal;
  /** Session ID used to bump read-cache compactionEpoch on prune/compaction. */
  sessionId?: string;
  contextWindowTokens?: number;
  /** Optional explicit redline percent; defaults to 80% (SUMMARIZE_THRESHOLD_PERCENT) when omitted. */
  redlinePercent?: number;
  /** Optional deterministic prune threshold percent (default 50%). */
  pruneThresholdPercent?: number;
  thinkingKind?: ThinkingKind;
  /** Active skill raw text to rehydrate verbatim after 80% summarization. */
  activeSkillName?: string;
  activeSkillContent?: string;
  /** Raw chapter text whose last 1,500 chars are rehydrated verbatim after 80% summarization. */
  recentChapterTail?: string;
}

export interface PreparedContext {
  messages: SessionMessage[];
  contextState: ContextState;
  compactionOccurred: boolean;
  compactedCount: number;
  /** Whether Stage-1 50% deterministic pruning truncated stale tool outputs this pass. */
  pruningOccurred?: boolean;
  prunedToolOutputs?: number;
  /** Current monotonic compaction/pruning epoch after this pass. */
  compactionEpoch?: number;
  /** Number of read-cache receipts revoked when compactionEpoch bumped. */
  revokedReadReceipts?: number;
  /** Post-compaction rehydration metadata (active skill + last 1,500-char chapter tail). */
  rehydratedContext?: PostCompactionRehydrationResult;
  cacheConfig: CacheConfig;
  loadTokens: number;
}

export interface CacheConfig {
  pinnedContent?: string;
  compactedSummary?: string;
  rehydrationBlock?: string;
}

const HARD_CUT_PRESERVE_LAST = 2;
export const COMPACTION_PRESERVE_RECENT = 6;
export const REASONING_ROUNDTRIP_PRESERVE_FLOOR = COMPACTION_PRESERVE_RECENT;
const HARD_CUT_SUMMARY_WINDOW_SHARE = 0.25;

export class ContextWindowOverflowError extends Error {
  readonly estimatedTokens: number;
  readonly windowTokens: number;

  constructor(detail: { estimatedTokens: number; windowTokens: number; redlinePercent: number }) {
    super(
      `上下文超出模型窗口：硬截断后仍塞不下（估算 ${detail.estimatedTokens} tokens + 回复预留 ` +
        `> 窗口 ${detail.windowTokens} tokens，红线 ${detail.redlinePercent}%）。` +
        '注意：方法论 skill 载荷等豁免内容计入不可压基线（不会被压缩摘除）。' +
        '请手动压缩该会话上下文，或换更大上下文窗口的模型。',
    );
    this.name = 'ContextWindowOverflowError';
    this.estimatedTokens = detail.estimatedTokens;
    this.windowTokens = detail.windowTokens;
  }
}

/**
 * Stage 1 (50% threshold) deterministic pruning with K-stepped sliding window quantization.
 * Preserves thinking signatures, `retention === 'critical'`, and `tool_use`/`tool_result` pairs.
 */
export function pruneContextDeterministically(input: {
  readonly messages: SessionMessage[];
  readonly preserveRecent?: number;
  readonly toolOutputCharThreshold?: number;
  readonly stepSize?: number;
}): DeterministicPruneResult {
  const rawPreserve = input.preserveRecent;
  const preserveRecent =
    typeof rawPreserve === 'number' && Number.isFinite(rawPreserve)
      ? Math.max(0, Math.floor(rawPreserve))
      : COMPACTION_PRESERVE_RECENT;
  const rawThreshold = input.toolOutputCharThreshold;
  const threshold =
    typeof rawThreshold === 'number' && Number.isFinite(rawThreshold)
      ? Math.max(256, Math.floor(rawThreshold))
      : TOOL_PRUNE_CHAR_THRESHOLD;
  const rawCutoff = Math.max(0, input.messages.length - preserveRecent);
  const stepped = computeSteppedCutoff(input.messages.length, preserveRecent, input.stepSize);
  const cutoff = stepped > 0 ? stepped : rawCutoff;

  if (cutoff === 0) {
    return { messages: input.messages, prunedCount: 0, savedChars: 0, protectedThinkingCount: 0 };
  }

  let prunedCount = 0;
  let savedChars = 0;
  let protectedThinkingCount = 0;
  let mutated = false;

  const nextMessages = input.messages.map((msg, idx) => {
    if (hasProtectedThinkingSignature(msg)) {
      protectedThinkingCount += 1;
      // Thinking signature block is strictly immutable — preserve reference & content verbatim.
      return msg;
    }
    if (idx >= cutoff) return msg;
    if (msg.retention === 'critical') return msg;
    if (msg.role !== 'tool' || !msg.toolResults?.length) return msg;

    let msgChanged = false;
    const nextResults = msg.toolResults.map((tr) => {
      if (typeof tr.output !== 'string' || tr.output.length <= threshold) return tr;
      const head = tr.output.slice(0, TOOL_PRUNE_HEAD_CHARS);
      const tail = tr.output.slice(-TOOL_PRUNE_TAIL_CHARS);
      const stub =
        `${head}\n\n[50% 确定性剪枝：旧工具 ${tr.toolName} 输出已从 ${tr.output.length} 字符压缩；` +
        `原读凭证已随纪元递增吊销，如需原文请重新读取]\n\n${tail}`;
      if (stub.length >= tr.output.length) return tr;
      msgChanged = true;
      prunedCount += 1;
      savedChars += tr.output.length - stub.length;
      return { ...tr, output: stub };
    });

    if (!msgChanged) return msg;
    mutated = true;
    const nextContent =
      typeof msg.content === 'string' && msg.content.length > threshold
        ? `${msg.content.slice(0, TOOL_PRUNE_HEAD_CHARS)}\n[50% 确定性剪枝：原 ${msg.content.length} 字符]\n${msg.content.slice(-TOOL_PRUNE_TAIL_CHARS)}`
        : msg.content;
    return {
      ...msg,
      content: nextContent,
      toolResults: nextResults,
    };
  });

  return {
    messages: mutated ? nextMessages : input.messages,
    prunedCount,
    savedChars,
    protectedThinkingCount,
  };
}

/**
 * W3A Phase 1 — Post-compaction rehydration builder.
 * Re-injects the verbatim active skill text and the last 1,500 chars of raw chapter tail
 * immediately after 80% summarization so instructions and writing voice stay intact.
 */
export function buildPostCompactionRehydrationBlock(
  input: PostCompactionRehydrationInput,
): PostCompactionRehydrationResult {
  const maxTail = Math.max(1, input.maxChapterTailChars ?? REHYDRATION_CHAPTER_TAIL_CHARS);
  const skillText = input.activeSkillContent?.trim() ?? '';
  const rawTail = input.recentChapterTail ?? '';
  const tailSlice = rawTail.length > maxTail ? rawTail.slice(-maxTail) : rawTail;

  const parts: string[] = [];
  if (skillText.length > 0) {
    const label = input.activeSkillName
      ? `Active Skill (${input.activeSkillName})`
      : 'Active Skill';
    parts.push(`## [Rehydrated ${label} — Verbatim]\n${skillText}`);
  }
  if (tailSlice.length > 0) {
    parts.push(
      `## [Rehydrated Recent Chapter Tail — Last ${tailSlice.length} Chars Verbatim]\n${tailSlice}`,
    );
  }

  return {
    block: parts.join('\n\n'),
    hasSkillRehydration: skillText.length > 0,
    ...(input.activeSkillName ? { activeSkillName: input.activeSkillName } : {}),
    chapterTailChars: tailSlice.length,
  };
}

export function compactConversationHardCut(input: {
  messages: SessionMessage[];
  existingSummary?: string;
  contextWindowTokens: number;
  preserveLast?: number;
  reasoningRoundTripRequired?: boolean;
}): { messages: SessionMessage[]; summary: string; compactedCount: number } {
  const messages = input.messages;
  const preserveLastWanted =
    input.reasoningRoundTripRequired === true
      ? Math.max(input.preserveLast ?? HARD_CUT_PRESERVE_LAST, REASONING_ROUNDTRIP_PRESERVE_FLOOR)
      : (input.preserveLast ?? HARD_CUT_PRESERVE_LAST);
  const preserveLast = Math.max(0, Math.min(preserveLastWanted, messages.length));

  let splitIndex = messages.length - preserveLast;
  while (splitIndex > 0 && messages[splitIndex]?.role === 'tool') {
    splitIndex--;
  }
  const tailRaw = messages.slice(splitIndex);

  let trimCount = 0;
  while (
    trimCount < tailRaw.length - 1 &&
    tailRaw[tailRaw.length - 1 - trimCount].role === 'assistant' &&
    (tailRaw[tailRaw.length - 1 - trimCount].toolCalls?.length ?? 0) > 0
  ) {
    trimCount++;
  }
  const summarizedRaw =
    trimCount > 0
      ? [...messages.slice(0, splitIndex), ...tailRaw.slice(tailRaw.length - trimCount)]
      : messages.slice(0, splitIndex);
  const { rest: summarizedInitial } = extractExemptMessages(summarizedRaw);
  const initialCompressedRefs = new Set(summarizedInitial);
  const candidateTail = messages.filter((m) => !initialCompressedRefs.has(m));
  const { retained: finalTail, evicted } = enforceToolPairIntegrity(candidateTail);
  const summarized =
    evicted.length > 0
      ? messages.filter((m) => initialCompressedRefs.has(m) || evicted.includes(m))
      : summarizedInitial;

  const joined = summarized.map((m) => `${m.role}: ${m.content}`).join('\n');
  const merged = [input.existingSummary?.trim(), joined].filter(Boolean).join('\n\n');
  const maxChars = Math.floor(input.contextWindowTokens * HARD_CUT_SUMMARY_WINDOW_SHARE * 3.5);
  let summary = merged;
  if (merged.length > maxChars && maxChars > 0) {
    const head = Math.floor(maxChars * 0.6);
    const tailChars = Math.floor(maxChars * 0.3);
    summary = `${merged.slice(0, head)}\n[... 硬截断摘要中段省略（${merged.length} 字符 → ${maxChars} 预算）...]\n${merged.slice(-tailChars)}`;
  }
  return {
    messages: finalTail,
    summary,
    compactedCount: Math.max(0, messages.length - finalTail.length),
  };
}

export async function prepareContext(input: ContextManagerInput): Promise<PreparedContext> {
  const { systemPrompt, messages, contextState, pinnedContext, generate, abort } = input;
  const windowTokens = resolveContextWindowTokens(input.contextWindowTokens);
  const effectiveSummarizePercent =
    input.redlinePercent !== undefined
      ? clampRedlinePercent(input.redlinePercent)
      : SUMMARIZE_THRESHOLD_PERCENT;
  const effectivePrunePercent = Math.min(
    effectiveSummarizePercent,
    Math.max(10, input.pruneThresholdPercent ?? PRUNE_THRESHOLD_PERCENT),
  );
  const requiredRoundTrip =
    input.thinkingKind !== undefined &&
    THINKING_PROFILES[input.thinkingKind].reasoningRoundTrip === 'required';

  const systemTokens = estimateTokens(systemPrompt);
  const pinnedTokens = estimatePinnedTokens(pinnedContext ?? []);
  const summaryTokens = estimateTokens(contextState.compactedSummary ?? '');
  let workingMessages = messages;
  let messagesTokens = estimateMessagesTokens(workingMessages);
  let totalTokens = systemTokens + pinnedTokens + summaryTokens + messagesTokens;

  const pinnedContent = renderPinnedContext(pinnedContext ?? []);

  let finalMessages = workingMessages;
  let finalSummary: string | undefined = contextState.compactedSummary;
  let compactionOccurred = false;
  let compactedCount = 0;
  let pruningOccurred = false;
  let prunedToolOutputs = 0;
  let currentEpoch = contextState.compactionEpoch ?? 0;
  let revokedReadReceipts = 0;
  let epochBumpedThisTurn = false;
  let rehydratedContext: PostCompactionRehydrationResult | undefined;

  // At most one compactionEpoch increment per prepareContext turn (even when Stage 1 + Stage 2 both fire).
  const advanceEpoch = () => {
    if (epochBumpedThisTurn) return;
    epochBumpedThisTurn = true;
    currentEpoch += 1;
    if (input.sessionId) {
      const bumped = bumpCompactionEpoch(input.sessionId);
      currentEpoch = Math.max(currentEpoch, bumped.compactionEpoch);
      revokedReadReceipts += bumped.revokedCount;
    }
  };

  // Stage 1: 50% threshold deterministic pruning of stale large tool outputs
  // (preserves thinking signatures and tool_use/tool_result pair linkage).
  const overheadTokens = systemTokens + pinnedTokens + summaryTokens;
  const pruneHit = shouldTriggerCompaction(
    overheadTokens,
    messagesTokens,
    contextState.tokenCalibrationRatio,
    windowTokens,
    effectivePrunePercent,
  );
  if (pruneHit) {
    const pruned = pruneContextDeterministically({
      messages: workingMessages,
      preserveRecent: COMPACTION_PRESERVE_RECENT,
    });
    if (pruned.prunedCount > 0) {
      workingMessages = pruned.messages;
      finalMessages = workingMessages;
      pruningOccurred = true;
      prunedToolOutputs = pruned.prunedCount;
      advanceEpoch();
      messagesTokens = estimateMessagesTokens(workingMessages);
      totalTokens = overheadTokens + messagesTokens;
      logger.info(
        {
          prunedToolOutputs,
          savedChars: pruned.savedChars,
          protectedThinkingCount: pruned.protectedThinkingCount,
          compactionEpoch: currentEpoch,
        },
        'stage-1 deterministic pruning applied at 50% threshold',
      );
    }
  }

  // Stage 2: 80% (or explicit redline) pair-safe LLM summarization + rehydration,
  // plus projection-overflow hard-cut fallback.
  const redlineHit = shouldTriggerCompaction(
    overheadTokens,
    messagesTokens,
    contextState.tokenCalibrationRatio,
    windowTokens,
    effectiveSummarizePercent,
  );
  const projectionOverflow = isProjectionOverflow(
    totalTokens,
    contextState.tokenCalibrationRatio,
    windowTokens,
  );

  if (redlineHit || projectionOverflow) {
    logger.info(
      {
        totalTokens,
        messagesCount: workingMessages.length,
        calibration: contextState.tokenCalibrationRatio,
        windowTokens,
        redlinePercent: effectiveSummarizePercent,
        redlineHit,
        projectionOverflow,
      },
      'context budget exceeded, triggering compaction',
    );

    let result: CompactionResult;
    try {
      result = await compactWithSummarization(workingMessages, {
        targetTokens: Math.max(
          0,
          Math.floor(windowTokens * COMPACTION_TARGET_RATIO) - systemTokens - pinnedTokens,
        ),
        preserveRecent: COMPACTION_PRESERVE_RECENT,
        pinnedContext,
        existingSummary: contextState.compactedSummary,
        generate,
        abort,
      });
    } catch (err) {
      rethrowControlFailure(err, abort);
      logger.error({ err }, 'compaction failed, proceeding with current context');
      const fallbackState: ContextState = pruningOccurred
        ? { ...contextState, compactionEpoch: currentEpoch }
        : contextState;
      return {
        messages: workingMessages,
        contextState: fallbackState,
        compactionOccurred: false,
        compactedCount: 0,
        ...(pruningOccurred ? { pruningOccurred, prunedToolOutputs, revokedReadReceipts } : {}),
        compactionEpoch: currentEpoch,
        loadTokens: totalTokens,
        cacheConfig: {
          pinnedContent: pinnedContent || undefined,
          compactedSummary: contextState.compactedSummary,
        },
      };
    }

    if (result.compactedCount === 0 && !projectionOverflow) {
      const noOpState: ContextState = pruningOccurred
        ? { ...contextState, compactionEpoch: currentEpoch }
        : contextState;
      return {
        messages: workingMessages,
        contextState: noOpState,
        compactionOccurred: false,
        compactedCount: 0,
        ...(pruningOccurred ? { pruningOccurred, prunedToolOutputs, revokedReadReceipts } : {}),
        compactionEpoch: currentEpoch,
        loadTokens: totalTokens,
        cacheConfig: {
          pinnedContent: pinnedContent || undefined,
          compactedSummary: contextState.compactedSummary,
        },
      };
    }

    finalMessages = result.retainedMessages;
    finalSummary = result.summary;
    compactionOccurred = true;
    compactedCount = result.compactedCount;
    advanceEpoch();

    if (projectionOverflow) {
      const afterTokens =
        systemTokens +
        pinnedTokens +
        estimateTokens(finalSummary) +
        estimateMessagesTokens(finalMessages);
      if (isProjectionOverflow(afterTokens, contextState.tokenCalibrationRatio, windowTokens)) {
        const hardCut = compactConversationHardCut({
          messages: finalMessages,
          existingSummary: finalSummary,
          contextWindowTokens: windowTokens,
          ...(requiredRoundTrip ? { reasoningRoundTripRequired: true } : {}),
        });
        finalMessages = hardCut.messages;
        finalSummary = hardCut.summary;
        compactedCount = workingMessages.length - finalMessages.length;
        logger.warn(
          { retained: finalMessages.length, summaryChars: finalSummary.length, windowTokens },
          'post-compaction still over window, hard-cut applied (compactConversation tail-preserving)',
        );

        const hardAfterTokens =
          systemTokens +
          pinnedTokens +
          estimateTokens(finalSummary) +
          estimateMessagesTokens(finalMessages);
        if (
          isProjectionOverflow(hardAfterTokens, contextState.tokenCalibrationRatio, windowTokens)
        ) {
          throw new ContextWindowOverflowError({
            estimatedTokens: Math.ceil(hardAfterTokens * contextState.tokenCalibrationRatio),
            windowTokens,
            redlinePercent: effectiveSummarizePercent,
          });
        }
      }
    }

    // Post-compaction rehydration: active skill raw text + last 1,500 chars of raw chapter tail.
    // Guarded by `isProjectionOverflow` budget trim so rehydration can NEVER overflow the window.
    if (input.activeSkillContent || input.recentChapterTail) {
      const rehydrated = buildPostCompactionRehydrationBlock({
        activeSkillName: input.activeSkillName,
        activeSkillContent: input.activeSkillContent,
        recentChapterTail: input.recentChapterTail,
      });
      if (rehydrated.block.length > 0) {
        const REHYDRATION_TRIM_SUFFIX = '\n…[rehydration trimmed to context budget]';
        const REHYDRATION_MIN_PREFIX_CHARS = 32;
        const fixedAfterTokens =
          systemTokens + pinnedTokens + estimateMessagesTokens(finalMessages);
        const totalTokensWithRehydration = (block: string): number => {
          const mergedSummary = finalSummary
            ? block.length > 0
              ? `${finalSummary}\n\n${block}`
              : finalSummary
            : block;
          return fixedAfterTokens + estimateTokens(mergedSummary);
        };
        let candidateBlock = rehydrated.block;
        let fittedChapterTailChars = rehydrated.chapterTailChars;
        let fittedSkill = rehydrated.hasSkillRehydration;

        if (
          isProjectionOverflow(
            totalTokensWithRehydration(candidateBlock),
            contextState.tokenCalibrationRatio,
            windowTokens,
          )
        ) {
          // Binary-search largest char prefix of the rehydration block whose trimmed result
          // (including suffix & summary join) fits strictly within window.
          let lo = 0;
          let hi = candidateBlock.length;
          while (lo < hi) {
            const mid = Math.ceil((lo + hi) / 2);
            const probe = `${candidateBlock.slice(0, mid)}${REHYDRATION_TRIM_SUFFIX}`;
            if (
              !isProjectionOverflow(
                totalTokensWithRehydration(probe),
                contextState.tokenCalibrationRatio,
                windowTokens,
              )
            ) {
              lo = mid;
            } else {
              hi = mid - 1;
            }
          }
          candidateBlock =
            lo > REHYDRATION_MIN_PREFIX_CHARS
              ? `${candidateBlock.slice(0, lo)}${REHYDRATION_TRIM_SUFFIX}`
              : '';
          fittedChapterTailChars =
            candidateBlock.length > 0
              ? Math.min(rehydrated.chapterTailChars, candidateBlock.length)
              : 0;
          fittedSkill = rehydrated.hasSkillRehydration && candidateBlock.length > 0;
        }

        if (candidateBlock.length > 0) {
          rehydratedContext = {
            block: candidateBlock,
            hasSkillRehydration: fittedSkill,
            ...(rehydrated.activeSkillName ? { activeSkillName: rehydrated.activeSkillName } : {}),
            chapterTailChars: fittedChapterTailChars,
          };
          finalSummary = finalSummary ? `${finalSummary}\n\n${candidateBlock}` : candidateBlock;
        }
      }
    }

    logger.info(
      {
        savedTokens: result.estimatedSavedTokens,
        compactedCount,
        retained: finalMessages.length,
        compactionEpoch: currentEpoch,
      },
      'compaction complete',
    );
  }

  const finalState: ContextState = compactionOccurred
    ? {
        ...contextState,
        compactedSummary: finalSummary,
        compactionCount: contextState.compactionCount + 1,
        compactionEpoch: currentEpoch,
        lastCompactionAt: Date.now(),
        totalCompactedMessages: contextState.totalCompactedMessages + compactedCount,
        lastInjectedColdStartSkillHash: undefined,
      }
    : pruningOccurred
      ? { ...contextState, compactionEpoch: currentEpoch }
      : contextState;

  const loadTokens =
    systemTokens +
    pinnedTokens +
    estimateTokens(finalSummary ?? '') +
    estimateMessagesTokens(finalMessages);

  return {
    messages: finalMessages,
    contextState: finalState,
    compactionOccurred,
    compactedCount,
    ...(pruningOccurred ? { pruningOccurred, prunedToolOutputs } : {}),
    compactionEpoch: currentEpoch,
    ...(revokedReadReceipts > 0 ? { revokedReadReceipts } : {}),
    ...(rehydratedContext ? { rehydratedContext } : {}),
    loadTokens,
    cacheConfig: {
      pinnedContent: pinnedContent || undefined,
      compactedSummary: finalState.compactedSummary,
      ...(rehydratedContext?.block ? { rehydrationBlock: rehydratedContext.block } : {}),
    },
  };
}
