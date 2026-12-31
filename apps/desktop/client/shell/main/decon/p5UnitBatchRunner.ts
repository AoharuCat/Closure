import type {
  DeconCost,
  DeconJob,
  DeconProgressEvent,
  DeconReportKind,
  DeconSpan,
  GenerationFinishReason,
} from '@closure/shared-contracts';
import { isDeconSlotAntigravityAcp } from '@closure/creative-domains/decon/deconAcpBudget';
import type { DeconGenerateText } from '@closure/creative-domains/decon/deconLlmCore';
import { runDeconPassUnits } from './deconPassUnitRunner';
import {
  applyDeconCostUpdate,
  capDeconUnit,
  estimateDeconCallTokens,
  failDeconUnit,
  runDeconLlmCall,
  writeDeconCost,
  writeDeconPassState,
  type DeconBoundaryStop,
  type DeconCallCostDelta,
} from './deconRun';

export type DeconP5CallOutcome =
  | { ok: true; text: string; nativeCost?: DeconCost; callCostDelta?: DeconCallCostDelta }
  | {
      ok: false;
      kind: 'capped' | 'failed' | 'content-filter' | 'empty';
      message: string;
      finishReason?: GenerationFinishReason;
      cause?: unknown;
      nativeCost?: DeconCost;
      callCostDelta?: DeconCallCostDelta;
    };

/** Single P5 report generation call delegating to `runDeconLlmCall` with cost and error metadata preserved. */
export async function callDeconP5Generate(args: {
  markdownOutputAllocation?: import('@closure/shared-contracts').PiNativeMarkdownOutputAllocation;
  generate: DeconGenerateText;
  jobId: string;
  job: DeconJob;
  costRef: { cost: DeconCost };
  deferCostWrite?: boolean;
  pass: string;
  unit: string;
  system: string;
  user: string;
  maxTokens: number;
  unitLabel: string;
  nowIso: () => string;
  notify?: (event: DeconProgressEvent) => void;
}): Promise<DeconP5CallOutcome> {
  const call = await runDeconLlmCall({
    jobId: args.jobId,
    pass: args.pass,
    unit: args.unit,
    slot: 'writer-draft',
    ...(args.markdownOutputAllocation === undefined
      ? {}
      : { markdownOutputAllocation: args.markdownOutputAllocation }),
    system: args.system,
    user: args.user,
    maxTokens: args.maxTokens,
    budget: args.job.budget,
    cost: args.costRef.cost,
    ...(args.deferCostWrite ? { deferCostWrite: true } : {}),
    job: args.job,
    generate: args.generate,
    ...(args.notify !== undefined ? { notify: args.notify } : {}),
    nowIso: args.nowIso,
    label: args.unitLabel,
  });
  args.costRef.cost = call.cost;
  const costMeta = {
    ...(call.nativeCost !== undefined ? { nativeCost: call.nativeCost } : {}),
    ...(call.callCostDelta !== undefined ? { callCostDelta: call.callCostDelta } : {}),
  };
  if (call.ok) return { ok: true, text: call.text, ...costMeta };
  const errMeta = {
    ...costMeta,
    ...(call.finishReason !== undefined ? { finishReason: call.finishReason } : {}),
    ...(call.cause !== undefined ? { cause: call.cause } : {}),
  };
  if (call.kind === 'budget-capped') {
    return { ok: false, kind: 'capped', message: call.note, ...errMeta };
  }
  if (call.kind === 'length') {
    return {
      ok: false,
      kind: 'capped',
      message: `${call.note}——已挂起（不落半程报告），调整预算后续跑`,
      ...errMeta,
    };
  }
  if (call.kind === 'content-filter') {
    return { ok: false, kind: 'content-filter', message: call.note, ...errMeta };
  }
  if (call.kind === 'empty') return { ok: false, kind: 'empty', message: call.note, ...errMeta };
  return { ok: false, kind: 'failed', message: call.note, ...errMeta };
}

export interface P5ReportWorkItem {
  unit: string;
  label: string;
  user: string;
  anchors: DeconSpan[];
  unitLabel: string;
}

export interface RunP5ReportBatchInput<TStats> {
  jobId: string;
  job: DeconJob;
  pass: string;
  kind: DeconReportKind;
  system: string;
  maxTokens: number;
  items: readonly P5ReportWorkItem[];
  stats: TStats;
  generate: DeconGenerateText;
  nowIso: () => string;
  notify?: (event: DeconProgressEvent) => void;
  acpByteBudget?: boolean;
  callGenerate: (args: Parameters<typeof callDeconP5Generate>[0]) => Promise<DeconP5CallOutcome>;
  commitReport: (args: {
    jobId: string;
    pass: string;
    kind: DeconReportKind;
    unit: string;
    contentMd: string;
    anchors: DeconSpan[];
    dimension: string | null;
    stats: TStats;
    unitLabel: string;
    nowIso: () => string;
  }) => { ok: true } | { ok: false; result: { status: string; message?: string } };
  mapBoundary: (
    stop: DeconBoundaryStop,
    stats: TStats,
  ) => { status: string; message?: string; stats?: TStats };
}

/** Shared windowed-concurrency runner for P5 per-chapter and per-scene reports. */
export async function runP5ReportBatch<TStats>(
  input: RunP5ReportBatchInput<TStats>,
): Promise<
  | { status: 'done'; stats: TStats }
  | { status: 'paused'; stats: TStats }
  | { status: 'cancelled'; stats: TStats }
  | { status: 'capped'; message: string; stats: TStats }
  | { status: 'failed'; message: string; stats: TStats }
  | { status: 'stale'; message: string }
> {
  if (input.items.length === 0) return { status: 'done', stats: input.stats };
  let sharedCost = input.job.cost;
  const applyCostUpdate = (update: {
    nativeCost?: DeconCost;
    callCostDelta?: DeconCallCostDelta;
  }) => {
    const next = applyDeconCostUpdate(sharedCost, input.pass, update);
    if (next !== sharedCost) {
      sharedCost = next;
      writeDeconCost(input.jobId, input.job, sharedCost, input.nowIso());
    }
  };

  const outcome = await runDeconPassUnits({
    jobId: input.jobId,
    job: input.job,
    pass: input.pass,
    slot: 'writer-draft',
    isAcp: isDeconSlotAntigravityAcp('writer-draft', input.acpByteBudget),
    items: input.items,
    unitOf: (item) => item.unit,
    labelOf: (item) => item.unitLabel,
    nowIso: input.nowIso,
    notify: input.notify,
    getCost: () => sharedCost,
    estUnitTokens: (item) => estimateDeconCallTokens(input.system, item.user, input.maxTokens),
    executeAttempt: async (item) => {
      writeDeconPassState(input.jobId, input.pass, item.unit, 'running', null, input.nowIso());
      const costRef = { cost: sharedCost };
      const call = await input.callGenerate({
        generate: input.generate,
        jobId: input.jobId,
        job: input.job,
        costRef,
        deferCostWrite: true,
        pass: input.pass,
        unit: item.unit,
        system: input.system,
        user: item.user,
        maxTokens: input.maxTokens,
        unitLabel: item.unitLabel,
        nowIso: input.nowIso,
        notify: input.notify,
      });
      applyCostUpdate(call);
      if (!call.ok) {
        const error = call.cause !== undefined ? call.cause : new Error(call.message);
        if (call.kind === 'capped') {
          return { ok: false, error: new Error(call.message), kindHint: 'budget-capped' as const };
        }
        if (call.kind === 'content-filter') {
          return { ok: false, error, finishReason: 'content_filter' };
        }
        if (call.kind === 'empty') {
          return { ok: false, error, kindHint: 'empty' as const };
        }
        return {
          ok: false,
          error,
          ...(call.finishReason !== undefined ? { finishReason: call.finishReason } : {}),
        };
      }
      return { ok: true, value: call.text };
    },
    commitOk: (item, text) => {
      const commit = input.commitReport({
        jobId: input.jobId,
        pass: input.pass,
        kind: input.kind,
        unit: item.unit,
        contentMd: text,
        anchors: item.anchors,
        dimension: null,
        stats: input.stats,
        unitLabel: item.unitLabel,
        nowIso: input.nowIso,
      });
      if (!commit.ok) {
        throw new Error(commit.result.message ?? `${item.unitLabel}落库失败`);
      }
    },
    onCapped: (item, note) =>
      capDeconUnit(input.jobId, input.pass, item.unit, note, input.nowIso()),
  });

  if (outcome.cappedMessage !== null) {
    return { status: 'capped', message: outcome.cappedMessage, stats: input.stats };
  }
  if (outcome.avalancheReason !== null) {
    return { status: 'paused', stats: input.stats };
  }
  if (outcome.stoppedByBoundary !== null) {
    return input.mapBoundary(outcome.stoppedByBoundary, input.stats) as
      | { status: 'paused'; stats: TStats }
      | { status: 'cancelled'; stats: TStats }
      | { status: 'stale'; message: string }
      | { status: 'failed'; message: string; stats: TStats };
  }
  if (outcome.fatalMessage !== null) {
    const key = input.items[outcome.completedCount]?.unit ?? input.items.at(-1)!.unit;
    failDeconUnit(input.jobId, input.pass, key, outcome.fatalMessage, input.nowIso());
    return { status: 'failed', message: outcome.fatalMessage, stats: input.stats };
  }
  return { status: 'done', stats: input.stats };
}
