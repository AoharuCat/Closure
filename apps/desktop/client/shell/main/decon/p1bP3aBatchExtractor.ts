import {
  utf8ByteLength,
  type DeconCost,
  type DeconDictionaryEntry,
  type DeconJob,
  type DeconProgressEvent,
  type Material,
} from '@closure/shared-contracts';
import type { MaterialParagraphBlock } from '../ipc/toolHandlers/materialIngest';
import { getLogger } from '@closure/shell-core/logger';
import { DECON_ACP_CHUNK_MAX_UTF8_BYTES, isDeconSlotAntigravityAcp } from '@closure/creative-domains/decon/deconAcpBudget';
import {
  DECON_P1B_P3A_BATCH_SYSTEM_PROMPT,
  buildBatchPrevWindow,
  buildDeconChapterBatches,
  buildP1bP3aBatchUserPrompt,
  formatDeconChapterRangeUnit,
  verifyBatchChapterPair,
  type BatchPairStatsDelta,
  type DeconBatchPolicy,
} from '@closure/creative-domains/decon/deconBatchPlan';
import {
  DeconBudgetReservationGate,
  resolveEffectiveDeconConcurrency,
  runWindowedDeconUnits,
  type DeconUnitExecContext,
} from './deconConcurrencyPool';
import { createDeconAvalancheBreaker, type sleepWithDeconAbort } from './deconErrorClassifier';
import { parseJsonObjectSlice, type DeconGenerateText } from '@closure/creative-domains/decon/deconLlmCore';
import { seedPendingDeconPassUnits } from './deconPassUnitRunner';
import {
  DeconJobGoneError,
  applyDeconCostUpdate,
  capDeconUnit,
  checkDeconRunBoundary,
  failDeconUnit,
  pauseDeconJobOnAvalanche,
  skipDeconUnitWithError,
  writeDeconCost,
  type DeconBoundaryStop,
} from './deconRun';
import type { DeconP1bSegment } from './p1Extract';
import type { ExtractDeconP1bChapterInput } from './p1ExtractUnit';
import {
  addDelta,
  emptyBatchResult,
  emptyDelta,
  estimateBatchChapterTokens,
  invokeBatchWithRetry,
  invokeSingleChapterWithRetry,
  persistChapterRows,
  type BatchExecResult,
} from './p1bP3aBatchRetry';
export { estimateBatchChapterTokens };

export interface DeconP1bWorkItem {
  chapter: Material['chapters'][number];
  unit: string;
  segments: DeconP1bSegment[];
}

export type DeconP1bP3aBatchHooks = Pick<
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

export type DeconP1bP3aBatchStatsDelta = BatchPairStatsDelta;

export interface RunDeconP1bP3aBatchedInput {
  jobId: string;
  job: DeconJob;
  policy: DeconBatchPolicy;
  workItems: readonly DeconP1bWorkItem[];
  dictionaryEntries: readonly DeconDictionaryEntry[];
  synopses: Map<number, string>;
  derived: string;
  blocks: readonly MaterialParagraphBlock[];
  chapterLabel: (chapterIndex: number) => string;
  generate: DeconGenerateText;
  initialCost: DeconCost;
  notify?: (event: DeconProgressEvent) => void;
  nowIso: () => string;
  acpByteBudget?: boolean;
  sleepMs?: typeof sleepWithDeconAbort;
  hooks: DeconP1bP3aBatchHooks;
}

export type RunDeconP1bP3aBatchedOutcome =
  | { status: 'done'; delta: DeconP1bP3aBatchStatsDelta }
  | { status: 'paused'; delta: DeconP1bP3aBatchStatsDelta }
  | { status: 'cancelled'; delta: DeconP1bP3aBatchStatsDelta }
  | { status: 'capped'; message: string; delta: DeconP1bP3aBatchStatsDelta }
  | { status: 'stale'; message: string; delta: DeconP1bP3aBatchStatsDelta }
  | { status: 'failed'; message: string; delta: DeconP1bP3aBatchStatsDelta };

class BatchStopSentinel extends Error {}

/** Run `p1b+p3a` single-pass batched extraction with retry, bisection, and monotonic budget accounting. */
export async function runDeconP1bP3aBatched(
  input: RunDeconP1bP3aBatchedInput,
): Promise<RunDeconP1bP3aBatchedOutcome> {
  const { jobId, job, policy, workItems, derived, blocks, chapterLabel, generate, nowIso, hooks } =
    input;
  const delta = emptyDelta();
  if (workItems.length === 0) return { status: 'done', delta };

  // Keep persisted pass_state/product unit as String(chapter.index); batch notify uses ch:A-B.
  seedPendingDeconPassUnits(
    jobId,
    'p1b',
    workItems.map((i) => i.unit),
    nowIso(),
  );
  const batches = buildDeconChapterBatches(
    workItems.map((item) => ({ item, ...item.chapter })),
    policy,
  ).map((g) => g.map((e) => e.item));

  const acpMode = isDeconSlotAntigravityAcp('extraction', input.acpByteBudget);
  let sharedCost = input.initialCost;
  const budgetGate = new DeconBudgetReservationGate(job.budget, sharedCost);
  const breaker = createDeconAvalancheBreaker();
  const unsettledTokens = new Set<number>();
  const remainingBudgetTokens =
    typeof job.budget.totalTokens === 'number'
      ? Math.max(0, job.budget.totalTokens - sharedCost.totalTokens)
      : null;
  const concurrency = resolveEffectiveDeconConcurrency({
    requested: job.concurrency,
    slot: 'extraction',
    isAcp: acpMode,
    remainingBudgetTokens,
    estUnitTokens: estimateBatchChapterTokens(batches[0]!),
  });

  let budgetCapTriggered = false;
  let cappedMessage: string | null = null;
  let boundaryStop: DeconBoundaryStop | null = null;
  let fatalMessage: string | null = null;
  let fatalUnit: string | null = null;
  const checkBoundary = () =>
    budgetCapTriggered || cappedMessage !== null ? null : checkDeconRunBoundary(jobId);

  const execSubBatch = async (
    sub: readonly DeconP1bWorkItem[],
    prevSnap: ReadonlyMap<number, string>,
    acc: BatchExecResult,
    costRef: { value: DeconCost },
    ctx: DeconUnitExecContext,
  ): Promise<void> => {
    if (
      !sub.length ||
      budgetCapTriggered ||
      acc.cappedNote ||
      acc.fatalMessage ||
      acc.boundaryStop
    ) {
      return;
    }
    const stop = checkBoundary();
    if (stop) {
      acc.boundaryStop = stop;
      return;
    }
    const bisect = async (list: readonly DeconP1bWorkItem[], syn: ReadonlyMap<number, string>) => {
      const mid = Math.ceil(list.length / 2);
      await execSubBatch(list.slice(0, mid), syn, acc, costRef, ctx);
      await execSubBatch(list.slice(mid), syn, acc, costRef, ctx);
    };
    if (sub.length === 1) {
      const only = sub[0]!;
      const res = await invokeSingleChapterWithRetry({
        jobId,
        job,
        only,
        prevSnap,
        dictionaryEntries: input.dictionaryEntries,
        derived,
        blocks,
        chapterLabel,
        generate,
        costRef,
        onCostUpdate: (upd) => acc.costUpdates.push(upd),
        notify: input.notify,
        nowIso,
        acpByteBudget: input.acpByteBudget,
        hooks,
        ctx,
        checkBoundary,
        sleepMs: input.sleepMs,
      });
      if (res.kind === 'ok') {
        persistChapterRows(jobId, job, derived, only, res.value.facts, null, nowIso());
        addDelta(acc.delta, {
          extracted: 1,
          droppedNoAnchor: res.value.droppedNoAnchor,
          droppedMalformed: res.value.droppedMalformed,
          synopsisSentencesDropped: res.value.synopsisSentencesDropped,
        });
        acc.newSynopses.push({
          chapterIndex: only.chapter.index,
          synopsis: res.value.facts.synopsis,
        });
      } else if (res.kind === 'capped') {
        budgetCapTriggered = true;
        acc.cappedNote = res.note;
        acc.cappedUnit = only.unit;
      } else if (res.kind === 'fatal') {
        acc.fatalMessage = res.note;
        acc.fatalUnit = only.unit;
      } else if (res.kind === 'skip') {
        acc.skipped.push({ unit: only.unit, errorKind: res.errorKind, errorNote: res.errorNote });
      } else if (res.boundary) {
        acc.boundaryStop = res.boundary;
      }
      return;
    }

    const rangeUnit = formatDeconChapterRangeUnit(sub.map((i) => i.chapter.index));
    const userPrompt = buildP1bP3aBatchUserPrompt(
      sub.map((i) => ({
        chapterIndex: i.chapter.index,
        blockStart: i.segments[0]!.blockStart,
        blockEnd: i.segments.at(-1)!.blockEnd,
      })),
      input.dictionaryEntries,
      buildBatchPrevWindow(prevSnap, sub[0]!.chapter.index, chapterLabel),
      derived,
      blocks,
      chapterLabel,
    );
    const totalBytes =
      utf8ByteLength(DECON_P1B_P3A_BATCH_SYSTEM_PROMPT) + utf8ByteLength(userPrompt);
    if (acpMode && totalBytes > DECON_ACP_CHUNK_MAX_UTF8_BYTES) {
      await bisect(sub, prevSnap);
      return;
    }
    input.notify?.({ jobId, status: 'running', pass: 'p1b', unit: rangeUnit });
    const batchCall = await invokeBatchWithRetry({
      jobId,
      job,
      rangeUnit,
      userPrompt,
      generate,
      costRef,
      onCostUpdate: (upd) => acc.costUpdates.push(upd),
      notify: input.notify,
      nowIso,
      ctx,
      checkBoundary,
      sleepMs: input.sleepMs,
    });
    if (batchCall.kind === 'capped') {
      budgetCapTriggered = true;
      acc.cappedNote = batchCall.note;
      acc.cappedUnit = sub[0]!.unit;
      return;
    }
    if (batchCall.kind === 'fatal') {
      acc.fatalMessage = batchCall.note;
      acc.fatalUnit = sub[0]!.unit;
      return;
    }
    if (batchCall.kind === 'stopped') {
      if (batchCall.boundary) acc.boundaryStop = batchCall.boundary;
      return;
    }
    if (batchCall.kind === 'skip') {
      for (const item of sub) {
        acc.skipped.push({
          unit: item.unit,
          errorKind: batchCall.errorKind,
          errorNote: batchCall.errorNote,
        });
      }
      return;
    }
    if (batchCall.kind === 'bisect') {
      await bisect(sub, prevSnap);
      return;
    }

    const parsed = parseJsonObjectSlice(batchCall.text);
    const byChapter = new Map<number, { facts: unknown; labels: unknown }>();
    for (const el of Array.isArray(parsed?.chapters) ? parsed.chapters : []) {
      if (!el || typeof el !== 'object') continue;
      const r = el as Record<string, unknown>;
      if (
        typeof r.chapterIndex === 'number' &&
        Number.isInteger(r.chapterIndex) &&
        !byChapter.has(r.chapterIndex)
      ) {
        byChapter.set(r.chapterIndex, { facts: r.facts, labels: r.labels });
      }
    }
    const missing: DeconP1bWorkItem[] = [];
    const localSyn = new Map(prevSnap);
    for (const item of sub) {
      const entry = byChapter.get(item.chapter.index);
      const pair = entry
        ? verifyBatchChapterPair(
            item.chapter.index,
            item.segments[0]!.blockStart,
            item.segments.at(-1)!.blockEnd,
            entry.facts,
            entry.labels,
            derived,
            blocks,
            hooks as Parameters<typeof verifyBatchChapterPair>[7],
          )
        : null;
      if (!pair) {
        missing.push(item);
        continue;
      }
      persistChapterRows(jobId, job, derived, item, pair.facts, pair.labels, nowIso());
      addDelta(acc.delta, pair.d);
      localSyn.set(item.chapter.index, pair.facts.synopsis);
      acc.newSynopses.push({ chapterIndex: item.chapter.index, synopsis: pair.facts.synopsis });
    }
    if (missing.length > 0) {
      getLogger().warn(
        { jobId, rangeUnit, missingCount: missing.length },
        'decon p1b+p3a batch: bisecting missing or invalid chapters',
      );
      await bisect(missing, localSyn);
    }
  };

  let poolOutcome: Awaited<ReturnType<typeof runWindowedDeconUnits>>;
  try {
    poolOutcome = await runWindowedDeconUnits<readonly DeconP1bWorkItem[], BatchExecResult>({
      items: batches,
      initialConcurrency: concurrency,
      serialRootAdmission: true,
      checkBoundary,
      executeUnit: async (batch, _idx, ctx) => {
        if (budgetCapTriggered) return emptyBatchResult();
        const reserved = budgetGate.tryReserve('p1b', estimateBatchChapterTokens(batch));
        if (!reserved.ok) {
          budgetCapTriggered = true;
          const acc = emptyBatchResult();
          acc.cappedNote = `p1b+p3a 批次 ${formatDeconChapterRangeUnit(batch.map((b) => b.chapter.index))} 预算超限（${reserved.note}）`;
          acc.cappedUnit = batch[0]!.unit;
          return acc;
        }
        unsettledTokens.add(reserved.token);
        const acc = emptyBatchResult(reserved.token);
        const costRef = { value: sharedCost };
        try {
          await execSubBatch(batch, new Map(input.synopses), acc, costRef, ctx);
          return acc;
        } catch (err) {
          unsettledTokens.delete(reserved.token);
          budgetGate.release(reserved.token);
          throw err;
        }
      },
      commitInOrder: (_batch, res) => {
        for (const upd of res.costUpdates) {
          const next = applyDeconCostUpdate(sharedCost, 'p1b', upd);
          if (next !== sharedCost) {
            sharedCost = next;
            writeDeconCost(jobId, job, sharedCost, nowIso());
          }
        }
        if (res.reserveToken !== null) {
          unsettledTokens.delete(res.reserveToken);
          budgetGate.settle(res.reserveToken, sharedCost);
        }
        addDelta(delta, res.delta);
        if (res.delta.extracted > 0) breaker.recordSuccess();
        for (const s of res.newSynopses) input.synopses.set(s.chapterIndex, s.synopsis);
        for (const sk of res.skipped) {
          skipDeconUnitWithError(jobId, 'p1b', sk.unit, sk.errorKind, sk.errorNote, nowIso());
          const snap = breaker.recordSkippedError(sk.errorKind);
          if (snap.tripped) {
            pauseDeconJobOnAvalanche(
              jobId,
              snap.reason ?? '连续错误过多，已自动暂停以防雪崩',
              nowIso(),
            );
            boundaryStop = { status: 'paused' };
            throw new BatchStopSentinel();
          }
        }
        if (res.cappedNote !== null) {
          cappedMessage = res.cappedNote;
          capDeconUnit(
            jobId,
            'p1b',
            res.cappedUnit ?? workItems[0]!.unit,
            res.cappedNote,
            nowIso(),
          );
          throw new BatchStopSentinel();
        }
        if (res.fatalMessage !== null) {
          fatalMessage = res.fatalMessage;
          fatalUnit = res.fatalUnit;
          throw new BatchStopSentinel();
        }
        if (res.boundaryStop !== null && !budgetCapTriggered && cappedMessage === null) {
          boundaryStop = res.boundaryStop;
          throw new BatchStopSentinel();
        }
      },
    });
  } finally {
    for (const token of unsettledTokens) budgetGate.release(token);
    unsettledTokens.clear();
  }

  if (poolOutcome.fatalError instanceof DeconJobGoneError) throw poolOutcome.fatalError;
  if (cappedMessage !== null) return { status: 'capped', message: cappedMessage, delta };
  if (fatalMessage !== null) {
    if (fatalUnit) failDeconUnit(jobId, 'p1b', fatalUnit, fatalMessage, nowIso());
    return { status: 'failed', message: fatalMessage, delta };
  }
  const stop = boundaryStop ?? poolOutcome.stoppedByBoundary;
  if (stop) {
    if (stop.status === 'paused') return { status: 'paused', delta };
    if (stop.status === 'cancelled') return { status: 'cancelled', delta };
    return { status: stop.status, message: stop.message, delta };
  }
  if (
    poolOutcome.fatalError !== undefined &&
    !(poolOutcome.fatalError instanceof BatchStopSentinel)
  ) {
    const msg =
      poolOutcome.fatalError instanceof Error
        ? poolOutcome.fatalError.message
        : String(poolOutcome.fatalError);
    return { status: 'failed', message: msg, delta };
  }
  return { status: 'done', delta };
}
