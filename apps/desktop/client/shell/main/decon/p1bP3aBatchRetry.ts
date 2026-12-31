import type {
  DeconChapterLabels,
  DeconCost,
  DeconDictionaryEntry,
  DeconFacts,
  DeconJob,
  DeconProgressEvent,
  DeconUnitErrorKind,
} from '@closure/shared-contracts';
import { getDb } from '@closure/storage-engine/db';
import {
  computeChapterContentHash,
  getDeconJob,
  upsertDeconChapterFacts,
  upsertDeconPassState,
  upsertDeconProduct,
} from '@closure/storage-engine/db/closure-decon';
import type { MaterialParagraphBlock } from '../ipc/toolHandlers/materialIngest';
import {
  DECON_P1B_P3A_BATCH_MAX_TOKENS,
  DECON_P1B_P3A_BATCH_SYSTEM_PROMPT,
  buildBatchPrevWindow,
  type BatchPairStatsDelta,
} from '@closure/creative-domains/decon/deconBatchPlan';
import { DECON_CHARS_PER_TOKEN } from '@closure/creative-domains/decon/deconBudget';
import type { DeconUnitExecContext } from './deconConcurrencyPool';
import {
  classifyDeconUnitError,
  computeDeconBackoffMs,
  sleepWithDeconAbort,
} from './deconErrorClassifier';
import { hashDeconFactsOutput } from './deconJob';
import type { DeconGenerateText } from '@closure/creative-domains/decon/deconLlmCore';
import { runDeconUnitWithRetry } from './deconPassUnitRunner';
import {
  DeconJobGoneError,
  applyDeconCostUpdate,
  runDeconLlmCall,
  sha256DeconContent,
  writeDeconPassState,
  type DeconBoundaryStop,
  type DeconCostUpdatePayload,
} from './deconRun';
import {
  extractDeconP1bChapter,
  type ExtractDeconP1bChapterInput,
  type ExtractDeconP1bChapterOutput,
} from './p1ExtractUnit';
import type { DeconP1bWorkItem } from './p1bP3aBatchExtractor';

export interface BatchSkippedEntry {
  unit: string;
  errorKind: DeconUnitErrorKind;
  errorNote: string;
}

export interface BatchExecResult {
  reserveToken: number | null;
  costUpdates: DeconCostUpdatePayload[];
  skipped: BatchSkippedEntry[];
  cappedNote: string | null;
  cappedUnit: string | null;
  boundaryStop: DeconBoundaryStop | null;
  fatalMessage: string | null;
  fatalUnit: string | null;
  delta: BatchPairStatsDelta;
  newSynopses: Array<{ chapterIndex: number; synopsis: string }>;
}

export const emptyDelta = (): BatchPairStatsDelta => ({
  extracted: 0,
  droppedNoAnchor: 0,
  droppedMalformed: 0,
  synopsisSentencesDropped: 0,
});

export const emptyBatchResult = (reserveToken: number | null = null): BatchExecResult => ({
  reserveToken,
  costUpdates: [],
  skipped: [],
  cappedNote: null,
  cappedUnit: null,
  boundaryStop: null,
  fatalMessage: null,
  fatalUnit: null,
  delta: emptyDelta(),
  newSynopses: [],
});

export function addDelta(target: BatchPairStatsDelta, add: BatchPairStatsDelta): void {
  target.extracted += add.extracted;
  target.droppedNoAnchor += add.droppedNoAnchor;
  target.droppedMalformed += add.droppedMalformed;
  target.synopsisSentencesDropped += add.synopsisSentencesDropped;
}

/** Estimate tokens from sum of actual chapter lengths (never slicing across skipped gaps). */
export function estimateBatchChapterTokens(batch: readonly DeconP1bWorkItem[]): number {
  const totalChars = batch.reduce(
    (sum, item) => sum + Math.max(0, item.chapter.charEnd - item.chapter.charStart),
    0,
  );
  return (
    Math.ceil((DECON_P1B_P3A_BATCH_SYSTEM_PROMPT.length + totalChars) / DECON_CHARS_PER_TOKEN) +
    DECON_P1B_P3A_BATCH_MAX_TOKENS
  );
}

/** Atomically persist verified chapter facts and optional p3a labels, guarding against deleted jobs. */
export function persistChapterRows(
  jobId: string,
  job: DeconJob,
  derived: string,
  item: DeconP1bWorkItem,
  facts: DeconFacts,
  labels: DeconChapterLabels | null,
  ts: string,
): void {
  if (getDeconJob(jobId) === null) throw new DeconJobGoneError(jobId);
  const chHash = computeChapterContentHash(
    derived.slice(item.chapter.charStart, item.chapter.charEnd),
  );
  const { materialRef, derivedHash } = job;
  const { index } = item.chapter;
  getDb().transaction(() => {
    upsertDeconChapterFacts({ materialRef, derivedHash, chapterIndex: index, facts }, chHash);
    const doneState = (pass: string, outputRef: string, outputHash: string) =>
      upsertDeconPassState({
        jobId,
        pass,
        unit: item.unit,
        status: 'done',
        outputRef,
        outputHash,
        updatedAt: ts,
      });
    doneState('p1b', `facts:${index}`, hashDeconFactsOutput(facts));
    if (
      labels &&
      upsertDeconProduct({ jobId, pass: 'p3a', unit: item.unit, payload: labels, updatedAt: ts })
    ) {
      doneState('p3a', `product:p3a:${item.unit}`, sha256DeconContent(JSON.stringify(labels)));
    }
  })();
}

export type BatchCallOutcome =
  | { kind: 'ok'; text: string }
  | { kind: 'bisect' }
  | { kind: 'capped'; note: string }
  | { kind: 'fatal'; note: string }
  | { kind: 'skip'; errorKind: DeconUnitErrorKind; errorNote: string }
  | { kind: 'stopped'; boundary: DeconBoundaryStop | null };

export interface BatchCallRetryArgs {
  jobId: string;
  job: DeconJob;
  rangeUnit: string;
  userPrompt: string;
  generate: DeconGenerateText;
  costRef: { value: DeconCost };
  onCostUpdate: (upd: DeconCostUpdatePayload) => void;
  notify?: (event: DeconProgressEvent) => void;
  nowIso: () => string;
  ctx: DeconUnitExecContext;
  checkBoundary: () => DeconBoundaryStop | null;
  sleepMs?: typeof sleepWithDeconAbort;
}

/** Invoke a multi-chapter batch LLM call with AIMD + backoff retry on transient/429 errors only. */
export async function invokeBatchWithRetry(args: BatchCallRetryArgs): Promise<BatchCallOutcome> {
  const sleep = args.sleepMs ?? sleepWithDeconAbort;
  let retriesUsed: Partial<Record<DeconUnitErrorKind, number>> = {};

  for (;;) {
    if (args.ctx.signal.aborted) return { kind: 'stopped', boundary: null };
    const stop = args.checkBoundary();
    if (stop) return { kind: 'stopped', boundary: stop };

    const call = await runDeconLlmCall({
      jobId: args.jobId,
      pass: 'p1b',
      unit: args.rangeUnit,
      slot: 'extraction',
      system: DECON_P1B_P3A_BATCH_SYSTEM_PROMPT,
      user: args.userPrompt,
      maxTokens: DECON_P1B_P3A_BATCH_MAX_TOKENS,
      budget: args.job.budget,
      cost: args.costRef.value,
      deferCostWrite: true,
      job: args.job,
      generate: args.generate,
      notify: args.notify,
      nowIso: args.nowIso,
      label: `p1b+p3a 批次 ${args.rangeUnit}`,
    });
    args.costRef.value = applyDeconCostUpdate(args.costRef.value, 'p1b', call);
    args.onCostUpdate(call);

    if (call.ok) return { kind: 'ok', text: call.text };
    if (call.cause instanceof DeconJobGoneError) throw call.cause;
    if (call.kind === 'budget-capped') return { kind: 'capped', note: call.note };
    if (call.kind === 'length' || call.kind === 'empty' || call.kind === 'content-filter') {
      return { kind: 'bisect' };
    }

    const cls = classifyDeconUnitError(call.cause ?? new Error(call.note), {
      finishReason: call.finishReason,
    });
    if (cls.abortJob || cls.kind === 'fatal_config') {
      return { kind: 'fatal', note: cls.sanitizedNote };
    }
    if (cls.triggerAimdBackoff) args.ctx.notifyRateLimit();

    if (cls.kind === 'rate_limit' || cls.kind === 'network_transient') {
      const used = retriesUsed[cls.kind] ?? 0;
      if (cls.retryable && used < cls.maxRetries) {
        retriesUsed = { ...retriesUsed, [cls.kind]: used + 1 };
        const delayMs = computeDeconBackoffMs(cls.kind, used);
        if (delayMs > 0) {
          const slept = await sleep(delayMs, args.ctx.signal, args.checkBoundary);
          if (slept.aborted || slept.stoppedByBoundary !== null) {
            return { kind: 'stopped', boundary: slept.stoppedByBoundary };
          }
        }
        continue;
      }
      return { kind: 'skip', errorKind: cls.kind, errorNote: cls.sanitizedNote };
    }
    return { kind: 'bisect' };
  }
}

export type SingleFallbackOutcome =
  | { kind: 'ok'; value: ExtractDeconP1bChapterOutput }
  | { kind: 'capped'; note: string }
  | { kind: 'fatal'; note: string }
  | { kind: 'skip'; errorKind: DeconUnitErrorKind; errorNote: string }
  | { kind: 'stopped'; boundary: DeconBoundaryStop | null };

export interface SingleFallbackArgs {
  jobId: string;
  job: DeconJob;
  only: DeconP1bWorkItem;
  prevSnap: ReadonlyMap<number, string>;
  dictionaryEntries: readonly DeconDictionaryEntry[];
  derived: string;
  blocks: readonly MaterialParagraphBlock[];
  chapterLabel: (idx: number) => string;
  generate: DeconGenerateText;
  costRef: { value: DeconCost };
  onCostUpdate: (upd: DeconCostUpdatePayload) => void;
  notify?: (event: DeconProgressEvent) => void;
  nowIso: () => string;
  acpByteBudget?: boolean;
  hooks: Pick<
    ExtractDeconP1bChapterInput,
    | 'systemPrompt'
    | 'maxTokens'
    | 'maxItemsPerSegment'
    | 'buildUserPrompt'
    | 'parseSegmentResponse'
    | 'capSynopsis'
    | 'buildAnchor'
    | 'isQuoteInSpan'
  >;
  ctx: DeconUnitExecContext;
  checkBoundary: () => DeconBoundaryStop | null;
  sleepMs?: typeof sleepWithDeconAbort;
}

/** Run single-chapter fallback through `runDeconUnitWithRetry`, rethrowing `DeconJobGoneError`. */
export async function invokeSingleChapterWithRetry(
  args: SingleFallbackArgs,
): Promise<SingleFallbackOutcome> {
  writeDeconPassState(args.jobId, 'p1b', args.only.unit, 'running', null, args.nowIso());
  args.notify?.({
    jobId: args.jobId,
    status: 'running',
    pass: 'p1b',
    unit: `ch:${args.only.chapter.index}`,
  });

  const retry = await runDeconUnitWithRetry<ExtractDeconP1bChapterOutput>({
    signal: args.ctx.signal,
    checkBoundary: args.checkBoundary,
    notifyRateLimit: args.ctx.notifyRateLimit,
    sleepMs: args.sleepMs,
    runAttempt: (_attempt, { corrective }) =>
      extractDeconP1bChapter({
        jobId: args.jobId,
        job: args.job,
        chapterIndex: args.only.chapter.index,
        chapterLabel: args.chapterLabel(args.only.chapter.index),
        unit: args.only.unit,
        segments: args.only.segments,
        dictionaryEntries: args.dictionaryEntries,
        prevSynopses: buildBatchPrevWindow(
          args.prevSnap,
          args.only.chapter.index,
          args.chapterLabel,
        ),
        derived: args.derived,
        blocks: args.blocks,
        generate: args.generate,
        getCost: () => args.costRef.value,
        onCostUpdate: (upd) => {
          args.costRef.value = applyDeconCostUpdate(args.costRef.value, 'p1b', upd);
          args.onCostUpdate(upd);
        },
        notify: args.notify,
        nowIso: args.nowIso,
        acpByteBudget: args.acpByteBudget,
        corrective,
        ...args.hooks,
      }),
  });

  if (retry.kind === 'ok') return { kind: 'ok', value: retry.value };
  if (retry.kind === 'capped') return { kind: 'capped', note: retry.note };
  if (retry.kind === 'stopped') return { kind: 'stopped', boundary: retry.stoppedByBoundary };
  if (retry.error instanceof DeconJobGoneError) throw retry.error;
  if (retry.kind === 'fatal') return { kind: 'fatal', note: retry.classified.sanitizedNote };
  return {
    kind: 'skip',
    errorKind: retry.classified.kind,
    errorNote: retry.classified.sanitizedNote,
  };
}
