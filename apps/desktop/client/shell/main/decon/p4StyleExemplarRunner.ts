import type { DeconCost, DeconStyleExemplarPack } from '@closure/shared-contracts';
import { applyDeconCostUpdate } from '@closure/creative-domains/decon/deconBudget';
import {
  DeconBudgetReservationGate,
  resolveEffectiveDeconConcurrency,
  runWindowedDeconUnits,
} from './deconConcurrencyPool';
import { parseJsonObjectSlice, type DeconGenerateSlot } from '@closure/creative-domains/decon/deconLlmCore';
import { DeconJobGoneError, type DeconBoundaryStop, type DeconLlmCallResult } from './deconRun';
import {
  DECON_EXEMPLAR_MAP_SYSTEM_PROMPT,
  DECON_EXEMPLAR_SELECT_SYSTEM_PROMPT,
  buildFullTextBatchPrompt,
  type ExemplarCandidate,
} from './styleExemplarCandidates';

export const EXEMPLAR_LLM_MAX_TOKENS = 6_144;
export const MAP_LLM_MAX_TOKENS = 2_048;
export const MAP_TRIGGER_THRESHOLD = 14;
export const REDUCE_PROMPT_CHAR_CAP = 56_000;
const REDUCE_BODY_BUDGET = REDUCE_PROMPT_CHAR_CAP - 2_000;
const MAP_BATCH_SIZE = 6;
const MAP_CONCURRENCY = 4;
const MAP_KEEP_PER_BATCH_MAX = 4;
const REDUCE_CANDIDATE_CAP = 20;
const TARGET_MIN_COUNT = 12;
const TARGET_MAX_COUNT = 20;
const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

const makeBatchHeader = (idx: number, total: number, count: number) =>
  `第 ${idx + 1}/${total} 批，共 ${count} 段完整原文，请精读并选出最顶尖的 3–4 段：`;
const makeReduceHeader = (count: number) =>
  `共 ${count} 段初筛高光完整原文，请终审精选 ${Math.min(TARGET_MIN_COUNT, count)}–${Math.min(TARGET_MAX_COUNT, count)} 段并提炼作者硬禁则：`;
const rankBatchFallback = (batch: readonly ExemplarCandidate[]) =>
  [...batch]
    .sort((a, b) => b.qualityScore - a.qualityScore)
    .slice(0, 2)
    .map((cand) => ({ cand, score: cand.qualityScore }));

export type ExemplarSelectLlmFn = (
  system: string,
  user: string,
  slot?: DeconGenerateSlot,
) => Promise<string | null>;

export interface MapReduceHooks {
  readonly concurrency?: number;
  readonly checkBoundary?: () => DeconBoundaryStop | null;
  readonly isStopped?: () => boolean;
  readonly runBatch?: (
    batch: ExemplarCandidate[],
    idx: number,
    system: string,
    user: string,
  ) => Promise<{ raw: string | null; meta?: unknown }>;
  readonly commitBatch?: (meta: unknown) => void;
  readonly onBoundary?: (stop: DeconBoundaryStop) => void;
}

function pickSegmentedReducePool(
  merged: ReadonlyArray<{ cand: ExemplarCandidate; score: number }>,
): ExemplarCandidate[] {
  const bySeg = new Map<number, Array<{ cand: ExemplarCandidate; score: number }>>();
  for (const entry of merged) {
    const arr = bySeg.get(entry.cand.segmentIndex) ?? [];
    arr.push(entry);
    bySeg.set(entry.cand.segmentIndex, arr);
  }
  for (const arr of bySeg.values()) arr.sort((a, b) => b.score - a.score);
  const segs = [...bySeg.keys()].sort((a, b) => a - b);
  const chosen: ExemplarCandidate[] = [];
  const used = new Set<string>();
  let usedChars = 0;
  for (
    let round = 0;
    round < REDUCE_CANDIDATE_CAP && chosen.length < REDUCE_CANDIDATE_CAP;
    round += 1
  ) {
    let added = false;
    for (const seg of segs) {
      if (chosen.length >= REDUCE_CANDIDATE_CAP) break;
      const entry = bySeg.get(seg)?.[round];
      if (!entry || used.has(entry.cand.candidateId)) continue;
      const costChars = entry.cand.fullText.length + 140;
      if (usedChars + costChars > REDUCE_BODY_BUDGET && chosen.length > 0) continue;
      used.add(entry.cand.candidateId);
      chosen.push(entry.cand);
      usedChars += costChars;
      added = true;
    }
    if (!added) break;
  }
  return chosen.sort((a, b) => a.span.charStart - b.span.charStart);
}

/** Two-stage Map-Reduce full-text screening with boundary and `DeconJobGoneError` propagation. */
export async function runStyleExemplarMapReduce(
  candidates: readonly ExemplarCandidate[],
  selectWithLlm: ExemplarSelectLlmFn,
  styleStatsSummary?: string,
  hooks: MapReduceHooks = {},
): Promise<string | null> {
  let pool: ExemplarCandidate[] = [...candidates];
  if (candidates.length > MAP_TRIGGER_THRESHOLD) {
    const batches: ExemplarCandidate[][] = [];
    for (let i = 0; i < candidates.length; i += MAP_BATCH_SIZE) {
      batches.push(candidates.slice(i, i + MAP_BATCH_SIZE));
    }
    const batchWinners = new Map<number, Array<{ cand: ExemplarCandidate; score: number }>>();
    const outcome = await runWindowedDeconUnits({
      items: batches,
      initialConcurrency: hooks.concurrency ?? MAP_CONCURRENCY,
      serialRootAdmission: false,
      checkBoundary: hooks.checkBoundary,
      executeUnit: async (batch, idx) => {
        if (hooks.isStopped?.()) return { winners: [], meta: undefined };
        const user = buildFullTextBatchPrompt(
          batch,
          makeBatchHeader(idx, batches.length, batch.length),
          REDUCE_PROMPT_CHAR_CAP,
        );
        let raw: string | null = null;
        let meta: unknown;
        try {
          if (hooks.runBatch) {
            const res = await hooks.runBatch(batch, idx, DECON_EXEMPLAR_MAP_SYSTEM_PROMPT, user);
            raw = res.raw;
            meta = res.meta;
          } else {
            raw = await selectWithLlm(DECON_EXEMPLAR_MAP_SYSTEM_PROMPT, user, 'extraction');
          }
        } catch (err) {
          if (err instanceof DeconJobGoneError) throw err;
          raw = null;
        }
        const byId = new Map(batch.map((c) => [c.candidateId, c]));
        const parsed = raw ? parseJsonObjectSlice(raw) : null;
        const keptRaw = Array.isArray(parsed?.kept) ? parsed.kept : [];
        const picked: Array<{ cand: ExemplarCandidate; score: number }> = [];
        const seen = new Set<string>();
        for (const rec of keptRaw) {
          if (!rec || typeof rec !== 'object') continue;
          const obj = rec as Record<string, unknown>;
          const cid = typeof obj.candidateId === 'string' ? obj.candidateId.trim() : '';
          const cand = byId.get(cid);
          if (!cand || seen.has(cid)) continue;
          const score =
            typeof obj.score === 'number' && Number.isFinite(obj.score)
              ? clamp(obj.score, 0, 100)
              : cand.qualityScore;
          seen.add(cid);
          picked.push({ cand, score });
        }
        const winners =
          picked.length > 0
            ? picked.sort((a, b) => b.score - a.score).slice(0, MAP_KEEP_PER_BATCH_MAX)
            : rankBatchFallback(batch);
        return { winners, meta };
      },
      commitInOrder: (_batch, res, idx) => {
        hooks.commitBatch?.(res.meta);
        batchWinners.set(idx, res.winners);
      },
    });
    if (outcome.fatalError instanceof DeconJobGoneError) throw outcome.fatalError;
    if (hooks.isStopped?.()) return null;
    if (outcome.stoppedByBoundary) {
      hooks.onBoundary?.(outcome.stoppedByBoundary);
      return null;
    }
    const postMapStop = hooks.checkBoundary?.() ?? null;
    if (postMapStop) {
      hooks.onBoundary?.(postMapStop);
      return null;
    }
    const merged: Array<{ cand: ExemplarCandidate; score: number }> = [];
    for (let i = 0; i < batches.length; i += 1) merged.push(...(batchWinners.get(i) ?? []));
    pool = pickSegmentedReducePool(merged);
  } else {
    pool = pickSegmentedReducePool(pool.map((cand) => ({ cand, score: cand.qualityScore })));
  }
  const preReduceStop = hooks.checkBoundary?.() ?? null;
  if (preReduceStop) {
    hooks.onBoundary?.(preReduceStop);
    return null;
  }
  if (hooks.isStopped?.()) return null;
  try {
    return await selectWithLlm(
      DECON_EXEMPLAR_SELECT_SYSTEM_PROMPT,
      buildFullTextBatchPrompt(
        pool,
        makeReduceHeader(pool.length),
        REDUCE_PROMPT_CHAR_CAP,
        styleStatsSummary,
      ),
      'writer-draft',
    );
  } catch (err) {
    if (err instanceof DeconJobGoneError) throw err;
    return null;
  }
}

export interface PickExemplarRunnerInput<TPack> {
  readonly pass: string;
  readonly unit: string;
  readonly jobId: string;
  readonly job: Parameters<typeof import('./deconRun').runDeconLlmCall>[0]['job'];
  readonly initialCost?: DeconCost;
  readonly generate: Parameters<typeof import('./deconRun').runDeconLlmCall>[0]['generate'];
  readonly notify?: Parameters<typeof import('./deconRun').runDeconLlmCall>[0]['notify'];
  readonly nowIsoFn: () => string;
  readonly useLlm: boolean;
  readonly runExtract: (
    selectWithLlm?: ExemplarSelectLlmFn,
    mapReduceHooks?: MapReduceHooks,
  ) => Promise<TPack | null>;
}

interface BatchMeta {
  readonly token?: number;
  readonly call?: DeconLlmCallResult;
  readonly cappedNote?: string;
}

export async function runPickStyleExemplarsWithLlm<TPack = DeconStyleExemplarPack>(
  input: PickExemplarRunnerInput<TPack>,
): Promise<{
  pack?: TPack;
  cappedMessage?: string;
  boundaryStop?: DeconBoundaryStop;
  cost: DeconCost;
}> {
  const {
    capDeconUnit,
    checkDeconRunBoundary,
    estimateDeconCallTokens,
    runDeconLlmCall,
    writeDeconCost,
  } = await import('./deconRun');
  let currentCost: DeconCost = input.initialCost ?? input.job.cost;
  let cappedMessage: string | undefined;
  let boundaryStop: DeconBoundaryStop | undefined;
  let stopDispatch = false;
  const gate = new DeconBudgetReservationGate(input.job.budget, currentCost);
  const recordCallCost = (call: DeconLlmCallResult) => {
    if (call.nativeCost === undefined && !call.callCostDelta) return;
    currentCost = applyDeconCostUpdate(currentCost, input.pass, {
      ...(call.nativeCost !== undefined ? { nativeCost: call.nativeCost } : {}),
      ...(call.callCostDelta ? { callCostDelta: call.callCostDelta } : {}),
    });
    writeDeconCost(input.jobId, input.job, currentCost, input.nowIsoFn());
  };
  const remaining =
    input.job.budget.totalTokens !== null
      ? Math.max(0, input.job.budget.totalTokens - currentCost.totalTokens)
      : null;
  const concurrency = resolveEffectiveDeconConcurrency({
    requested: MAP_CONCURRENCY,
    slot: 'extraction',
    remainingBudgetTokens: remaining,
  });
  const selectWithLlm: ExemplarSelectLlmFn = async (system, user, slot = 'writer-draft') => {
    if (stopDispatch || cappedMessage || boundaryStop) return null;
    const isMap = slot === 'extraction';
    const pickCall = await runDeconLlmCall({
      jobId: input.jobId,
      pass: input.pass,
      unit: input.unit,
      slot,
      system,
      user,
      maxTokens: isMap ? MAP_LLM_MAX_TOKENS : EXEMPLAR_LLM_MAX_TOKENS,
      budget: input.job.budget,
      cost: currentCost,
      job: input.job,
      generate: input.generate,
      notify: input.notify,
      nowIso: input.nowIsoFn,
      label: isMap ? '范段初筛' : '范段终审',
      deferCostWrite: true,
    });
    recordCallCost(pickCall);
    if (!pickCall.ok) {
      if (pickCall.kind === 'budget-capped') {
        stopDispatch = true;
        cappedMessage = pickCall.note;
        capDeconUnit(input.jobId, input.pass, input.unit, pickCall.note, input.nowIsoFn());
      }
      return null;
    }
    return pickCall.text;
  };
  const mapReduceHooks: MapReduceHooks = {
    concurrency,
    checkBoundary: () => (cappedMessage ? null : checkDeconRunBoundary(input.jobId)),
    isStopped: () => stopDispatch || Boolean(cappedMessage || boundaryStop),
    onBoundary: (stop) => {
      if (!cappedMessage) boundaryStop = stop;
    },
    runBatch: async (_batch, _idx, system, user) => {
      if (stopDispatch || cappedMessage || boundaryStop) return { raw: null, meta: {} };
      const est = estimateDeconCallTokens(system, user, MAP_LLM_MAX_TOKENS);
      const reserved = gate.tryReserve(input.pass, est);
      if (!reserved.ok) {
        stopDispatch = true;
        return { raw: null, meta: { cappedNote: reserved.note } satisfies BatchMeta };
      }
      const call = await runDeconLlmCall({
        jobId: input.jobId,
        pass: input.pass,
        unit: input.unit,
        slot: 'extraction',
        system,
        user,
        maxTokens: MAP_LLM_MAX_TOKENS,
        budget: input.job.budget,
        cost: currentCost,
        job: input.job,
        generate: input.generate,
        notify: input.notify,
        nowIso: input.nowIsoFn,
        label: '范段初筛',
        deferCostWrite: true,
      });
      if (!call.ok && call.kind === 'budget-capped') stopDispatch = true;
      return {
        raw: call.ok ? call.text : null,
        meta: { token: reserved.token, call } satisfies BatchMeta,
      };
    },
    commitBatch: (rawMeta) => {
      const meta = (rawMeta ?? {}) as BatchMeta;
      if (meta.call) recordCallCost(meta.call);
      if (meta.token !== undefined) gate.settle(meta.token, currentCost);
      const capNote =
        meta.cappedNote ??
        (meta.call && !meta.call.ok && meta.call.kind === 'budget-capped'
          ? meta.call.note
          : undefined);
      if (capNote && !cappedMessage) {
        stopDispatch = true;
        cappedMessage = capNote;
        capDeconUnit(input.jobId, input.pass, input.unit, capNote, input.nowIsoFn());
      }
    },
  };
  const pack =
    (await (input.useLlm ? input.runExtract(selectWithLlm, mapReduceHooks) : input.runExtract())) ??
    undefined;
  return {
    ...(cappedMessage || boundaryStop ? {} : { pack }),
    cost: currentCost,
    ...(cappedMessage ? { cappedMessage } : boundaryStop ? { boundaryStop } : {}),
  };
}
