/**
 * P0-4: Shared `stopAnlas` hard circuit breaker for native `imageOperation.ts`.
 * Shares the exact same `createNovelAiAnlasBalanceReader` + `evaluateOpusZeroAnlas`
 * and off-by-one-safe boundary (`balance < stopAnlas || balance - cost < stopAnlas`)
 * as `visualPipelineService.ts`.
 */

import {
  createNovelAiAnlasBalanceReader,
  type AnlasBalanceReadResult,
  type NovelAiAnlasBalanceReader,
} from './anlasBalanceReader';
import { evaluateOpusZeroAnlas } from './hybridPromptCompiler';
import { getStudioPreferences } from './studioPreferencesStore';

export type NativeImageAnlasReader = (opts?: {
  readonly signal?: AbortSignal;
}) => Promise<number | null | AnlasBalanceReadResult> | number | null | AnlasBalanceReadResult;

export interface AssertNativeImageAnlasFloorInput {
  readonly stopAnlas: number;
  readonly estimatedCost: number | ((confirmedOpus: boolean) => number);
  readonly signal?: AbortSignal;
  readonly readAnlasBalance?: NativeImageAnlasReader;
  readonly phase: 'vibe-encode' | 'image-generate';
}

export function resolveNativeStopAnlasFloor(explicitResolver?: () => number): number {
  if (explicitResolver) {
    const val = explicitResolver();
    return typeof val === 'number' && Number.isFinite(val) && val > 0 ? Math.floor(val) : 0;
  }
  try {
    const snap = getStudioPreferences();
    const gen = snap.generation as unknown as Record<string, unknown>;
    const raw = gen.stopAnlas;
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
      return Math.floor(raw);
    }
  } catch {
    // Isolated unit tests without studio preferences store default to 0.
  }
  return 0;
}

export function estimateNativeNovelAiDispatchCost(params: {
  width: number;
  height: number;
  steps: number;
  samples: number;
  hasCref?: boolean;
  vibeCount?: number;
  confirmedOpusTier?: boolean;
}): number {
  return evaluateOpusZeroAnlas({
    width: params.width,
    height: params.height,
    steps: params.steps,
    sampleCount: params.samples,
    hasCref: params.hasCref,
    vibeCount: params.vibeCount,
    uncachedVibeCount: 0,
    confirmedOpusTier: params.confirmedOpusTier,
  }).estimatedAnlas;
}

function normalizeBalance(raw: number | null | AnlasBalanceReadResult):
  | {
      ok: true;
      balance: number;
      confirmedOpus?: boolean;
    }
  | {
      ok: false;
      detail: string;
    } {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    return { ok: true, balance: Math.floor(raw) };
  }
  if (raw && typeof raw === 'object' && 'status' in raw) {
    if (
      raw.status === 'ok' &&
      typeof raw.balance === 'number' &&
      Number.isFinite(raw.balance) &&
      raw.balance >= 0
    ) {
      return {
        ok: true,
        balance: Math.floor(raw.balance),
        confirmedOpus: raw.subscription?.isOpus === true,
      };
    }
    if (raw.status === 'unknown') {
      return { ok: false, detail: raw.detail || raw.reason };
    }
  }
  return { ok: false, detail: '无法核验实时 Anlas 余额快照' };
}

/**
 * Enforces the `stopAnlas` hard breaker BEFORE sending a paid NovelAI Vibe encode or image request.
 * Strictly Fail-Closed: throws before dispatch if balance is unknown or `balance - cost < stopAnlas`.
 */
export async function assertNativeImageAnlasFloor(
  input: AssertNativeImageAnlasFloorInput,
): Promise<{ checked: boolean; balance: number | null; confirmedOpus: boolean }> {
  const stopAnlas = Math.max(0, Math.floor(input.stopAnlas));
  if (stopAnlas <= 0) {
    return { checked: false, balance: null, confirmedOpus: false };
  }

  const reader: NativeImageAnlasReader | NovelAiAnlasBalanceReader =
    input.readAnlasBalance ?? createNovelAiAnlasBalanceReader();
  let raw: number | null | AnlasBalanceReadResult;
  try {
    raw = await reader({ signal: input.signal });
  } catch (err) {
    throw new Error(
      `image-operation-anlas-balance-unknown:${input.phase}:${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const norm = normalizeBalance(raw);
  if (!norm.ok) {
    throw new Error(`image-operation-anlas-balance-unknown:${input.phase}:${norm.detail}`);
  }

  const confirmedOpus = norm.confirmedOpus === true;
  const rawCost =
    typeof input.estimatedCost === 'function'
      ? input.estimatedCost(confirmedOpus)
      : input.estimatedCost;
  const cost = Math.max(0, Math.floor(rawCost));
  if (norm.balance < stopAnlas || norm.balance - cost < stopAnlas) {
    throw new Error(
      `image-operation-stop-anlas-reached:${input.phase}:balance=${norm.balance},cost=${cost},stopAnlas=${stopAnlas}`,
    );
  }

  return {
    checked: true,
    balance: norm.balance,
    confirmedOpus,
  };
}
