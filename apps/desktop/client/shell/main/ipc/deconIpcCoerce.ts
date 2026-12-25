import {
  DECON_TIERS,
  deconBudgetSchema,
  deconConcurrencySchema,
  deconModelOverridesSchema,
  deconPassSchema,
  deconScopeSchema,
  type DeconBudget,
  type DeconCreateInput,
  type DeconJob,
  type DeconModelOverrides,
  type DeconScopeInput,
  type DeconStartInput,
  type Material,
} from '@closure/shared-contracts';
import {
  listDeconPassStates,
  markDeconPassStateForceSkipped,
  resetSkippedDeconPassStates,
  updateDeconJobStatus,
} from '@closure/storage-engine/db/closure-decon';
import {
  computeTargetChaptersCharCount,
  isFullBookScope,
  resolveJobTargetChapters,
} from '@closure/creative-domains/decon/deconScope';
import {
  deconFingerprintMismatch,
  extractMaterialId,
  readDeconCurrentFingerprints,
  type DeconFingerprintPair,
} from '../decon/deconJob';
import { DECON_STALE_NOTE } from '../decon/deconRun';

export interface DeconCreateExtraFields {
  scope?: DeconScopeInput;
  concurrency?: number;
  modelOverrides?: DeconModelOverrides;
}

export interface DeconStartExtraFields {
  retrySkippedUnits?: DeconStartInput['retrySkippedUnits'];
  forceSkipUnit?: DeconStartInput['forceSkipUnit'];
}

/** Coerce DeconBudget from raw IPC input. */
export function coerceDeconBudget(raw: unknown): { ok: true; budget: DeconBudget } | { ok: false } {
  if (raw === null || typeof raw !== 'object') return { ok: false };
  const input = raw as Record<string, unknown>;
  const candidate = {
    totalTokens: input.totalTokens === null ? null : input.totalTokens,
    ...(typeof input.perPass === 'object' && input.perPass !== null
      ? { perPass: input.perPass }
      : {}),
  };
  const parsed = deconBudgetSchema.safeParse(candidate);
  return parsed.success ? { ok: true, budget: parsed.data } : { ok: false };
}

/** Coerce full `decon:create` IPC payload including scope, concurrency, and modelOverrides. */
export function coerceDeconCreateInput(
  rawInput: unknown,
):
  | { ok: true; input: Omit<DeconCreateInput, 'budget'>; budget?: DeconBudget }
  | { ok: false; message: string } {
  if (rawInput === null || typeof rawInput !== 'object')
    return { ok: false, message: 'decon:create 需要 {materialId, tier}' };
  const raw = rawInput as Record<string, unknown>;
  if (typeof raw.materialId !== 'string' || raw.materialId.length === 0)
    return { ok: false, message: 'decon:create 需要 materialId' };
  if (typeof raw.tier !== 'string' || !(DECON_TIERS as readonly string[]).includes(raw.tier))
    return { ok: false, message: `decon:create tier 须为 ${DECON_TIERS.join('|')} 之一` };
  let dimensions: string[] | undefined;
  if (raw.dimensions !== undefined && raw.dimensions !== null) {
    if (
      !Array.isArray(raw.dimensions) ||
      raw.dimensions.some((d) => typeof d !== 'string' || d.length === 0)
    )
      return { ok: false, message: 'decon:create dimensions 须为非空字符串数组' };
    dimensions = raw.dimensions as string[];
  }
  let reviewCheckpoints: boolean | undefined;
  if (raw.reviewCheckpoints !== undefined && raw.reviewCheckpoints !== null) {
    if (typeof raw.reviewCheckpoints !== 'boolean')
      return { ok: false, message: 'decon:create reviewCheckpoints 须为布尔（缺省 = 闸门默认开）' };
    reviewCheckpoints = raw.reviewCheckpoints;
  }
  let budget: DeconBudget | undefined;
  if (raw.budget !== undefined && raw.budget !== null) {
    const coerced = coerceDeconBudget(raw.budget);
    if (!coerced.ok)
      return {
        ok: false,
        message:
          'decon:create budget 形态坏（totalTokens 须为正整数或 null；perPass 须为正整数表）',
      };
    budget = coerced.budget;
  }
  const extra = coerceDeconCreateExtras(raw);
  if (!extra.ok) return { ok: false, message: extra.message };
  return {
    ok: true,
    input: {
      materialId: raw.materialId,
      tier: raw.tier as DeconCreateInput['tier'],
      dimensions,
      ...(reviewCheckpoints !== undefined ? { reviewCheckpoints } : {}),
      ...extra.extras,
    },
    budget,
  };
}

/** Coerce optional scope / concurrency / modelOverrides fields on `decon:create`. */
export function coerceDeconCreateExtras(
  raw: Record<string, unknown>,
): { ok: true; extras: DeconCreateExtraFields } | { ok: false; message: string } {
  const extras: DeconCreateExtraFields = {};
  if (raw.scope !== undefined && raw.scope !== null) {
    const parsed = deconScopeSchema.safeParse(raw.scope);
    if (!parsed.success) {
      return {
        ok: false,
        message: `decon:create scope 形态无效：${parsed.error.issues[0]?.message ?? '格式错误'}`,
      };
    }
    extras.scope = parsed.data;
  }
  if (raw.concurrency !== undefined && raw.concurrency !== null) {
    const parsed = deconConcurrencySchema.safeParse(raw.concurrency);
    if (!parsed.success) {
      return { ok: false, message: 'decon:create concurrency 须为 1..6 的整数' };
    }
    extras.concurrency = parsed.data;
  }
  if (raw.modelOverrides !== undefined && raw.modelOverrides !== null) {
    const parsed = deconModelOverridesSchema.safeParse(raw.modelOverrides);
    if (!parsed.success) {
      return { ok: false, message: 'decon:create modelOverrides 形态无效' };
    }
    if (parsed.data.extraction !== undefined) {
      extras.modelOverrides = parsed.data;
    }
  }
  return { ok: true, extras };
}

/** Coerce optional retrySkippedUnits / forceSkipUnit fields on `decon:start`. */
export function coerceDeconStartExtras(
  rawInput: unknown,
): { ok: true; extras: DeconStartExtraFields } | { ok: false; message: string } {
  if (rawInput === null || typeof rawInput !== 'object') return { ok: true, extras: {} };
  const raw = rawInput as Record<string, unknown>;
  const extras: DeconStartExtraFields = {};

  if (raw.retrySkippedUnits !== undefined && raw.retrySkippedUnits !== null) {
    if (raw.retrySkippedUnits === 'all') {
      extras.retrySkippedUnits = 'all';
    } else if (Array.isArray(raw.retrySkippedUnits)) {
      const units: Array<{ pass: string; unit: string }> = [];
      for (const item of raw.retrySkippedUnits) {
        if (
          item === null ||
          typeof item !== 'object' ||
          typeof (item as { pass?: unknown }).pass !== 'string' ||
          typeof (item as { unit?: unknown }).unit !== 'string' ||
          !deconPassSchema.safeParse((item as { pass: string }).pass).success ||
          !(item as { unit: string }).unit.trim()
        ) {
          return {
            ok: false,
            message: 'decon:start retrySkippedUnits 须为合法 {pass, unit} 数组或 "all"',
          };
        }
        units.push({
          pass: (item as { pass: string }).pass,
          unit: (item as { unit: string }).unit.trim(),
        });
      }
      extras.retrySkippedUnits = units;
    } else {
      return {
        ok: false,
        message: 'decon:start retrySkippedUnits 须为合法 {pass, unit} 数组或 "all"',
      };
    }
  }

  if (raw.forceSkipUnit !== undefined && raw.forceSkipUnit !== null) {
    if (typeof raw.forceSkipUnit !== 'object') {
      return { ok: false, message: 'decon:start forceSkipUnit 须为 {pass, unit, note?}' };
    }
    const u = raw.forceSkipUnit as Record<string, unknown>;
    if (
      typeof u.pass !== 'string' ||
      typeof u.unit !== 'string' ||
      !deconPassSchema.safeParse(u.pass).success ||
      !u.unit.trim() ||
      (u.note !== undefined && typeof u.note !== 'string')
    ) {
      return { ok: false, message: 'decon:start forceSkipUnit 形态无效' };
    }
    extras.forceSkipUnit = {
      pass: u.pass,
      unit: u.unit.trim(),
      ...(typeof u.note === 'string' ? { note: u.note } : {}),
    };
  }

  return { ok: true, extras };
}

export type PrepareDeconStartResult =
  | { ok: true; retryUnits: Array<{ pass: string; unit: string }> }
  | {
      ok: false;
      error: 'not-found' | 'stale-fingerprints' | 'invalid-state';
      job?: DeconJob;
      message: string;
    };

/**
 * Validate job status whitelist and dual-fingerprint freshness BEFORE applying
 * forceSkipUnit / retrySkippedUnits mutations, preventing dirty DB writes on stale/done/invalid states.
 */
export function prepareDeconStartMutations(
  prior: DeconJob,
  extras: DeconStartExtraFields,
  nowIso: string,
  isInflight: boolean,
  readFingerprints: (
    materialId: string,
  ) => DeconFingerprintPair | null = readDeconCurrentFingerprints,
): PrepareDeconStartResult {
  const hasUnitMutation =
    extras.forceSkipUnit !== undefined || extras.retrySkippedUnits !== undefined;
  if (hasUnitMutation) {
    if (prior.status === 'running' && isInflight) {
      return {
        ok: false,
        error: 'invalid-state',
        job: prior,
        message: '拆解任务正在运行中，请先暂停后再执行跳过或重试操作',
      };
    }
    if (
      extras.forceSkipUnit !== undefined &&
      !['failed', 'paused', 'capped', 'running'].includes(prior.status)
    ) {
      return {
        ok: false,
        error: 'invalid-state',
        job: prior,
        message: `状态 ${prior.status} 不允许强制跳过单元`,
      };
    }
    if (
      extras.retrySkippedUnits !== undefined &&
      !['done', 'paused', 'failed', 'capped', 'running'].includes(prior.status)
    ) {
      return {
        ok: false,
        error: 'invalid-state',
        job: prior,
        message: `状态 ${prior.status} 不允许重试跳过单元`,
      };
    }
    const current = readFingerprints(extractMaterialId(prior.materialRef));
    if (current === null) {
      return {
        ok: false,
        error: 'not-found',
        job: prior,
        message: '材料已不存在（或派生不可读）——无法校验双指纹',
      };
    }
    if (deconFingerprintMismatch(prior, current)) {
      updateDeconJobStatus(prior.jobId, 'stale', DECON_STALE_NOTE, nowIso);
      return {
        ok: false,
        error: 'stale-fingerprints',
        job: { ...prior, status: 'stale', error: DECON_STALE_NOTE, updatedAt: nowIso },
        message: DECON_STALE_NOTE,
      };
    }
  }
  if (extras.forceSkipUnit !== undefined) {
    markDeconPassStateForceSkipped(prior.jobId, extras.forceSkipUnit, nowIso);
  }
  const retryMap = new Map<string, { pass: string; unit: string }>();
  if (['failed', 'capped', 'paused', 'running'].includes(prior.status)) {
    for (const row of listDeconPassStates(prior.jobId)) {
      if (['failed', 'capped', 'running'].includes(row.status)) {
        retryMap.set(`${row.pass}::${row.unit}`, { pass: row.pass, unit: row.unit });
      }
    }
  }
  if (extras.retrySkippedUnits !== undefined) {
    const reset = resetSkippedDeconPassStates(prior.jobId, extras.retrySkippedUnits, nowIso);
    for (const item of reset) retryMap.set(`${item.pass}::${item.unit}`, item);
    if (prior.status === 'done' && reset.length > 0) {
      updateDeconJobStatus(prior.jobId, 'paused', null, nowIso);
    }
  }
  return { ok: true, retryUnits: Array.from(retryMap.values()) };
}

/** Resolve scoped chapter/char counts and uncached P1b chapter count for accurate cost estimation. */
export function resolveScopedEstimateStats(
  material: Material | null,
  job: DeconJob,
  p1bCachedCount?: number,
): { chapterCount: number; charCount: number; p1bUncachedChapters?: number } {
  if (material === null) return { chapterCount: 0, charCount: 0 };
  const targetChapters = resolveJobTargetChapters(material.chapters, job.scope);
  const charCount = isFullBookScope(job.scope)
    ? material.quality.charCount
    : computeTargetChaptersCharCount(targetChapters);
  const p1bUncachedChapters =
    p1bCachedCount !== undefined ? Math.max(0, targetChapters.length - p1bCachedCount) : undefined;
  return { chapterCount: targetChapters.length, charCount, p1bUncachedChapters };
}
