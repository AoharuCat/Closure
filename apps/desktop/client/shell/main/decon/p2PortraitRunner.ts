import type {
  DeconCanonEntry,
  DeconCost,
  DeconJob,
  DeconProgressEvent,
  DeconSpan,
} from '@closure/shared-contracts';
import { isDeconSlotAntigravityAcp } from '@closure/creative-domains/decon/deconAcpBudget';
import {
  DeconBudgetReservationGate,
  resolveEffectiveDeconConcurrency,
  runWindowedDeconUnits,
} from './deconConcurrencyPool';
import { runDeconUnitWithRetry, toDeconAttemptFailure } from './deconPassUnitRunner';
import type { DeconGenerateText } from '@closure/creative-domains/decon/deconLlmCore';
import {
  applyDeconCostUpdate,
  checkDeconRunBoundary,
  estimateDeconCallTokens,
  runDeconLlmCall,
  writeDeconCost,
  type DeconBoundaryStop,
  type DeconCostUpdatePayload,
} from './deconRun';
import {
  DECON_P2_CORE_PORTRAIT_LIMIT,
  partitionCoreAndMinorCharacters,
  type RankableCharacterLike,
} from '@closure/creative-domains/decon/p2TierScaling';

export interface PortraitCharacterInput extends RankableCharacterLike {
  canonical: string;
  aliases: readonly string[];
  anchors: DeconSpan[];
  mentionChapters: number[];
  mentionEntries: number;
  relationships: Array<{ with: string; kind: string }>;
  quotes: string[];
}

export interface RunCharacterPortraitsInput<TPortrait> {
  jobId: string;
  job: DeconJob;
  generate: DeconGenerateText;
  nowIso: () => string;
  notify?: (event: DeconProgressEvent) => void;
  anchored: readonly PortraitCharacterInput[];
  batchSize: number;
  maxTokens: number;
  systemPrompt: string;
  buildUserPrompt: (
    batch: ReadonlyArray<{ name: string; aliases: readonly string[]; quotes: readonly string[] }>,
    corrective: boolean,
  ) => string;
  parseResponse: (raw: string, allowedNames: ReadonlySet<string>) => Map<string, TPortrait> | null;
  getCost: () => DeconCost;
  onCost: (next: DeconCost) => void;
  onDegradedCount: (count: number) => void;
}

/**
 * Rank anchored characters by importance:
 * top `DECON_P2_CORE_PORTRAIT_LIMIT` (60) run through the windowed concurrency pool with retry;
 * remaining characters skip LLM synthesis and are tagged `portraitTier: 'minor'` by the caller.
 */
export async function runCoreCharacterPortraits<TPortrait>(
  input: RunCharacterPortraitsInput<TPortrait>,
): Promise<
  | {
      ok: true;
      portraits: Map<string, TPortrait>;
      degradedNames: Set<string>;
      minorNames: Set<string>;
    }
  | { ok: false; kind: 'capped' | 'failed'; message: string }
  | { ok: false; kind: 'stopped'; stop: DeconBoundaryStop | null }
> {
  const { core, minor } = partitionCoreAndMinorCharacters(
    input.anchored,
    DECON_P2_CORE_PORTRAIT_LIMIT,
  );
  const minorNames = new Set(minor.map((m) => m.canonical));
  const batches: PortraitCharacterInput[][] = [];
  for (let i = 0; i < core.length; i += input.batchSize) {
    batches.push(core.slice(i, i + input.batchSize));
  }

  const portraits = new Map<string, TPortrait>();
  const degradedNames = new Set<string>();
  if (batches.length === 0) {
    return { ok: true, portraits, degradedNames, minorNames };
  }

  let localCost = input.getCost();
  const applyCostUpdate = (update: DeconCostUpdatePayload) => {
    const next = applyDeconCostUpdate(localCost, 'p2', update);
    if (next !== localCost) {
      localCost = next;
      writeDeconCost(input.jobId, input.job, localCost, input.nowIso());
      input.onCost(localCost);
    }
  };

  const conc = resolveEffectiveDeconConcurrency({
    requested: input.job.concurrency,
    slot: 'extraction',
    isAcp: isDeconSlotAntigravityAcp('extraction'),
  });
  const budgetGate = new DeconBudgetReservationGate(input.job.budget, localCost);
  const checkBoundary = () => checkDeconRunBoundary(input.jobId);
  class PortraitPoolStopSentinel extends Error {
    constructor(
      readonly stopKind: 'capped' | 'fatal' | 'stopped',
      readonly detail: string,
      readonly boundary: DeconBoundaryStop | null = null,
    ) {
      super(detail);
    }
  }
  let cappedMsg: string | null = null;
  let fatalMsg: string | null = null;
  let stoppedBy: DeconBoundaryStop | null = null;
  let stoppedAborted = false;

  const poolRes = await runWindowedDeconUnits({
    items: batches,
    initialConcurrency: conc,
    checkBoundary,
    executeUnit: async (batch, _idx, uctx) => {
      const userPreview = input.buildUserPrompt(
        batch.map((m) => ({ name: m.canonical, aliases: m.aliases, quotes: m.quotes })),
        false,
      );
      const est = estimateDeconCallTokens(input.systemPrompt, userPreview, input.maxTokens);
      const reserved = budgetGate.tryReserve('p2', est);
      if (!reserved.ok) {
        return { kind: 'capped' as const, note: `canon 画像预算超限（${reserved.note}）` };
      }
      try {
        return await runDeconUnitWithRetry({
          signal: uctx.signal,
          checkBoundary,
          notifyRateLimit: uctx.notifyRateLimit,
          runAttempt: async (_attempt, { corrective }) => {
            const baseCost = localCost;
            const allowed = new Set(batch.map((m) => m.canonical));
            const call = await runDeconLlmCall({
              jobId: input.jobId,
              pass: 'p2',
              unit: 'character',
              slot: 'extraction',
              system: input.systemPrompt,
              user: input.buildUserPrompt(
                batch.map((m) => ({ name: m.canonical, aliases: m.aliases, quotes: m.quotes })),
                corrective,
              ),
              maxTokens: input.maxTokens,
              budget: input.job.budget,
              cost: baseCost,
              deferCostWrite: true,
              job: input.job,
              generate: input.generate,
              ...(input.notify !== undefined ? { notify: input.notify } : {}),
              nowIso: input.nowIso,
              label: 'canon 画像',
            });
            applyCostUpdate(call);
            if (!call.ok) return toDeconAttemptFailure(call);
            const parsed = input.parseResponse(call.text, allowed);
            if (parsed === null) {
              return {
                ok: false,
                error: new Error('canon 装配约束式校验失败'),
                kindHint: 'parse',
              };
            }
            return { ok: true, value: parsed };
          },
        });
      } finally {
        budgetGate.settle(reserved.token, localCost);
      }
    },
    commitInOrder: (batch, outcome) => {
      if (outcome.kind === 'ok') {
        for (const [name, fields] of outcome.value) portraits.set(name, fields);
        return;
      }
      if (outcome.kind === 'capped') {
        cappedMsg = outcome.note;
        throw new PortraitPoolStopSentinel('capped', outcome.note);
      }
      if (outcome.kind === 'fatal') {
        fatalMsg = outcome.classified.sanitizedNote;
        throw new PortraitPoolStopSentinel('fatal', fatalMsg);
      }
      if (outcome.kind === 'stopped') {
        stoppedBy = outcome.stoppedByBoundary;
        stoppedAborted = outcome.aborted;
        throw new PortraitPoolStopSentinel('stopped', 'stopped', outcome.stoppedByBoundary);
      }
      for (const m of batch) degradedNames.add(m.canonical);
      input.onDegradedCount(batch.length);
    },
  });

  if (cappedMsg !== null) return { ok: false, kind: 'capped', message: cappedMsg };
  if (fatalMsg !== null) return { ok: false, kind: 'failed', message: fatalMsg };
  if (poolRes.stoppedByBoundary !== null || stoppedBy !== null || stoppedAborted) {
    return { ok: false, kind: 'stopped', stop: poolRes.stoppedByBoundary ?? stoppedBy };
  }
  return { ok: true, portraits, degradedNames, minorNames };
}

/** Build character canon entries with minor-tier tagging and zero false degradation. */
export function buildCharacterCanonEntries<TPortrait>(args: {
  jobId: string;
  anchored: readonly PortraitCharacterInput[];
  portraits: ReadonlyMap<string, TPortrait>;
  degradedNames: ReadonlySet<string>;
  minorNames: ReadonlySet<string>;
  provenance: DeconCanonEntry['provenance'];
  capMentionChapters: (chapters: readonly number[]) => { chapters: number[]; total: number };
}): DeconCanonEntry[] {
  return args.anchored.map((m) => {
    const isMinor = args.minorNames.has(m.canonical);
    const fields = args.portraits.get(m.canonical);
    const degraded = !isMinor && args.degradedNames.has(m.canonical);
    const mentions = args.capMentionChapters(m.mentionChapters);
    return {
      jobId: args.jobId,
      domain: 'character',
      name: m.canonical,
      payload: {
        evidence: 'inferred',
        aliases: [...m.aliases],
        mentions: { chapters: mentions.chapters, total: mentions.total, entries: m.mentionEntries },
        relationships: m.relationships,
        ...(isMinor ? { portraitTier: 'minor' } : {}),
        ...(fields !== undefined ? { portrait: fields } : {}),
        ...(degraded ? { portraitDegraded: true } : {}),
      },
      anchors: m.anchors,
      provenance: args.provenance,
    };
  });
}
