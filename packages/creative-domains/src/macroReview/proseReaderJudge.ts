import type Database from 'better-sqlite3';
import {
  MACRO_L2_MAX_CONCURRENCY,
  screenSafetyRefusalFast,
  type AuthorTasteProfile,
  type CommitmentRevisionEntry,
  type MacroLayer2RubricOutput,
  type MacroReviewChunkKind,
  type MacroReviewScopeLevel,
  type RatingScopeTag,
} from '@closure/shared-contracts';
import {
  listMacroReviewChunks,
  upsertMacroReviewChunk,
  type MacroReviewChunkRecord,
} from '@closure/storage-engine';
import { filterVisibleMacroChapters, type MacroChapterInput } from './evidencePacker';
import {
  buildBlindJudgePrompts,
  buildLayer2ChunkPlan,
  classifyFatalStopLossError,
  computeChunkSha,
  mergeChunkRubricOutputs,
  parseRubricChunkOutput,
  resolveJudgePayloadBudget,
  sanitizeTasteProfileForBlindJudge,
  type PlannedMacroChunk,
} from './proseReaderJudgePrompt';

export {
  buildLayer2ChunkPlan,
  resolveJudgePayloadBudget,
  sanitizeTasteProfileForBlindJudge,
  type PlannedMacroChunk,
};

const CLIFF_DROP_DELTA = 1.5;
const CLIFF_LOW_SCORE = 2.0;

export interface MacroJudgeInvocationRequest {
  readonly reviewId: string;
  readonly chunkIndex: number;
  readonly chunkKind: MacroReviewChunkKind;
  readonly chapterIds: readonly string[];
  readonly systemPrompt: string;
  readonly userPrompt: string;
  readonly ratingScope: RatingScopeTag;
  readonly modelId?: string;
  readonly localOnlyPolicy?: boolean;
  readonly tavernBypass: true;
  readonly signal?: AbortSignal;
}
export interface MacroJudgeInvocationResponse {
  readonly outputText: string;
  readonly finishReason?: string;
  readonly stopReason?: string;
  readonly httpStatus?: number;
  readonly error?: string | Error;
  readonly usage?: { readonly inputTokens?: number; readonly outputTokens?: number };
}
export type MacroJudgeModelInvoker = (
  request: MacroJudgeInvocationRequest,
) => Promise<MacroJudgeInvocationResponse>;

export interface RunLayer2BlindJudgeInput {
  readonly reviewId: string;
  readonly scopeLevel: MacroReviewScopeLevel;
  readonly milestoneIncluded: boolean;
  readonly ratingScope: RatingScopeTag;
  readonly allowAdult: boolean;
  readonly adultChapterIds?: readonly string[];
  readonly povKind?: 'author' | 'reader' | 'character';
  readonly horizonMaxOrdinal?: number;
  readonly chapters: readonly MacroChapterInput[];
  readonly allBookChapters?: readonly MacroChapterInput[];
  readonly originDrive?: string;
  readonly authorTasteProfile?: AuthorTasteProfile | null;
  readonly commitmentRevisions?: readonly CommitmentRevisionEntry[];
  readonly acpEnabled?: boolean;
  readonly modelId?: string;
  readonly contextWindowTokens?: number;
  readonly maxConcurrency?: number;
  readonly localOnlyPolicy?: boolean;
  readonly db?: Database.Database;
  readonly persistChunks?: boolean;
  readonly invokeJudgeModel: MacroJudgeModelInvoker;
  readonly rescueRefusedChunk?: MacroJudgeModelInvoker;
  readonly signal?: AbortSignal;
}
export interface RunLayer2BlindJudgeResult {
  readonly output?: MacroLayer2RubricOutput;
  readonly chunks: MacroReviewChunkRecord[];
  readonly reusedChunkCount: number;
  readonly refusedChunkCount: number;
  readonly rescuedChunkCount: number;
  readonly failedChunkCount: number;
  readonly cancelled: boolean;
  readonly stopLossTriggered: boolean;
  readonly stopLossReason?: string;
  readonly totalInputTokens: number;
  readonly totalOutputTokens: number;
}

/** Layer 2 blind prose judge with checkpoint resume, refusal rescue, cliff deep-dive, and bounded concurrency. */
export async function runLayer2BlindJudge(
  input: RunLayer2BlindJudgeInput,
): Promise<RunLayer2BlindJudgeResult> {
  const filterOpts = {
    allowAdult: input.allowAdult,
    adultChapterIds: input.adultChapterIds,
    povKind: input.povKind,
    horizonMaxOrdinal: input.horizonMaxOrdinal,
  };
  const visibleChapters = filterVisibleMacroChapters(input.chapters, filterOpts);
  const allVisibleBook = input.allBookChapters
    ? filterVisibleMacroChapters(input.allBookChapters, filterOpts)
    : undefined;
  const budget = resolveJudgePayloadBudget({
    acpEnabled: input.acpEnabled,
    modelId: input.modelId,
    contextWindowTokens: input.contextWindowTokens,
  });
  const initialPlan = buildLayer2ChunkPlan({
    scopeLevel: input.scopeLevel,
    milestoneIncluded: input.milestoneIncluded,
    visibleChapters,
    allVisibleBookChapters: allVisibleBook,
    maxCharsPerChunk: budget.maxChars,
  });
  const persist = input.persistChunks !== false && Boolean(input.db);
  const existingMap = new Map<number, MacroReviewChunkRecord>();
  if (input.db)
    for (const row of listMacroReviewChunks(input.db, input.reviewId))
      existingMap.set(row.chunkIndex, row);

  const concurrency = Math.max(1, Math.min(MACRO_L2_MAX_CONCURRENCY, input.maxConcurrency ?? 2));
  const chunkResults = new Map<number, MacroReviewChunkRecord>();
  const parsedOutputs = new Map<number, MacroLayer2RubricOutput>();
  let reusedChunkCount = 0;
  let refusedChunkCount = 0;
  let rescuedChunkCount = 0;
  let failedChunkCount = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let cancelled = false;
  let stopLossTriggered = false;
  let stopLossReason: string | undefined;

  const saveChunk = (rec: Omit<MacroReviewChunkRecord, 'updatedAtMs'>): MacroReviewChunkRecord => {
    const out =
      persist && input.db
        ? upsertMacroReviewChunk(input.db, rec)
        : { ...rec, updatedAtMs: Date.now() };
    chunkResults.set(rec.chunkIndex, out);
    return out;
  };

  const executeChunk = async (chunk: PlannedMacroChunk): Promise<void> => {
    if (input.signal?.aborted) {
      cancelled = true;
      return;
    }
    if (stopLossTriggered) return;
    const cached = existingMap.get(chunk.chunkIndex);
    if (
      cached &&
      cached.status === 'completed' &&
      cached.chunkSha256 === chunk.chunkSha256 &&
      cached.resultJson
    ) {
      const parsed = parseRubricChunkOutput(cached.resultJson, input.ratingScope);
      if (parsed) {
        chunkResults.set(chunk.chunkIndex, cached);
        parsedOutputs.set(chunk.chunkIndex, parsed);
        reusedChunkCount += 1;
        return;
      }
    }
    const { systemPrompt, userPrompt } = buildBlindJudgePrompts(chunk, input, budget);
    const req: MacroJudgeInvocationRequest = {
      reviewId: input.reviewId,
      chunkIndex: chunk.chunkIndex,
      chunkKind: chunk.chunkKind,
      chapterIds: chunk.chapterIds,
      systemPrompt,
      userPrompt,
      ratingScope: input.ratingScope,
      modelId: input.modelId,
      localOnlyPolicy: input.localOnlyPolicy,
      tavernBypass: true,
      signal: input.signal,
    };
    try {
      let res = await input.invokeJudgeModel(req);
      totalInputTokens += res.usage?.inputTokens ?? 0;
      totalOutputTokens += res.usage?.outputTokens ?? 0;
      let screen = screenSafetyRefusalFast(res);
      let rescued = false;
      if (screen.matched && input.rescueRefusedChunk) {
        res = await input.rescueRefusedChunk(req);
        totalInputTokens += res.usage?.inputTokens ?? 0;
        totalOutputTokens += res.usage?.outputTokens ?? 0;
        screen = screenSafetyRefusalFast(res);
        rescued = !screen.matched;
      }
      if (screen.matched) {
        refusedChunkCount += 1;
        saveChunk({
          reviewId: input.reviewId,
          chunkIndex: chunk.chunkIndex,
          chunkKind: chunk.chunkKind,
          chapterIds: chunk.chapterIds,
          chunkSha256: chunk.chunkSha256,
          status: 'refused_degraded',
          refusalRescued: false,
          resultJson: null,
          errorCode: screen.code ?? 'safety_refusal',
        });
        return;
      }
      const parsed = parseRubricChunkOutput(res.outputText, input.ratingScope);
      if (!parsed) {
        failedChunkCount += 1;
        saveChunk({
          reviewId: input.reviewId,
          chunkIndex: chunk.chunkIndex,
          chunkKind: chunk.chunkKind,
          chapterIds: chunk.chapterIds,
          chunkSha256: chunk.chunkSha256,
          status: 'failed',
          refusalRescued: rescued,
          resultJson: null,
          errorCode: 'invalid_rubric_json',
        });
        return;
      }
      if (rescued) rescuedChunkCount += 1;
      parsedOutputs.set(chunk.chunkIndex, parsed);
      saveChunk({
        reviewId: input.reviewId,
        chunkIndex: chunk.chunkIndex,
        chunkKind: chunk.chunkKind,
        chapterIds: chunk.chapterIds,
        chunkSha256: chunk.chunkSha256,
        status: 'completed',
        refusalRescued: rescued,
        resultJson: JSON.stringify(parsed),
        errorCode: null,
      });
    } catch (err) {
      if (input.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
        cancelled = true;
        return;
      }
      const fatal = classifyFatalStopLossError(err);
      if (fatal) {
        stopLossTriggered = true;
        stopLossReason = fatal;
      }
      failedChunkCount += 1;
      saveChunk({
        reviewId: input.reviewId,
        chunkIndex: chunk.chunkIndex,
        chunkKind: chunk.chunkKind,
        chapterIds: chunk.chapterIds,
        chunkSha256: chunk.chunkSha256,
        status: 'failed',
        refusalRescued: false,
        resultJson: null,
        errorCode: fatal ? 'stop_loss_fatal' : 'invocation_error',
      });
    }
  };

  let cursor = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, initialPlan.length) }, async () => {
      while (cursor < initialPlan.length && !cancelled && !stopLossTriggered) {
        const next = initialPlan[cursor]!;
        cursor += 1;
        await executeChunk(next);
      }
    }),
  );

  // Volume cliff deep-dive: generate focused re-read chunk when pull score drops sharply.
  if (input.scopeLevel === 'volume' && !cancelled && !stopLossTriggered && parsedOutputs.size > 0) {
    const pulses = mergeChunkRubricOutputs([...parsedOutputs.values()], false)?.chapterPulses ?? [];
    let cliffIdx = -1;
    for (let i = 0; i < pulses.length; i += 1) {
      const prev = i > 0 ? pulses[i - 1]! : undefined;
      if (
        pulses[i]!.pullScore <= CLIFF_LOW_SCORE ||
        (prev && prev.pullScore - pulses[i]!.pullScore >= CLIFF_DROP_DELTA)
      ) {
        cliffIdx = visibleChapters.findIndex((c) => c.chapterId === pulses[i]!.chapterId);
        if (cliffIdx >= 0) break;
      }
    }
    if (cliffIdx >= 0) {
      const diveSlice = visibleChapters.slice(
        Math.max(0, cliffIdx - 1),
        Math.min(visibleChapters.length, cliffIdx + 2),
      );
      await executeChunk({
        chunkIndex: initialPlan.length,
        chunkKind: 'cliff_deep_dive',
        chapters: diveSlice,
        chapterIds: diveSlice.map((c) => c.chapterId),
        chunkSha256: computeChunkSha('cliff_deep_dive', diveSlice),
      });
    }
  }

  const orderedOutputs = [...parsedOutputs.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
  const merged = mergeChunkRubricOutputs(orderedOutputs, refusedChunkCount > 0);
  return {
    ...(merged ? { output: merged } : {}),
    chunks: [...chunkResults.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v),
    reusedChunkCount,
    refusedChunkCount,
    rescuedChunkCount,
    failedChunkCount,
    cancelled,
    stopLossTriggered,
    ...(stopLossReason ? { stopLossReason } : {}),
    totalInputTokens,
    totalOutputTokens,
  };
}
