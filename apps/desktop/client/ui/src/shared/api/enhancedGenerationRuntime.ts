import {
  enhancedRuntimeResolveInputSchema,
  enhancedRuntimeListInputSchema,
  enhancedRuntimeReadInputSchema,
  enhancedRuntimeContinueInputSchema,
  enhancedRuntimeCancelInputSchema,
  parseEnhancedRuntimeList,
  parseEnhancedRuntimeGoal,
  parseEnhancedRuntimeRatings,
  type EnhancedGenerationRuntimeApi,
  type EnhancedRuntimeGoal,
  type EnhancedRuntimeGoalResult,
  type EnhancedRuntimeListResult,
} from '@closure/shared-contracts';
import { getDesktopNamespace } from './callDesktop';

export type EnhancedGoalExecutionMode = 'tvd' | 'tagged-direct';

export type EnhancedGoalTriggerReason =
  | 'manual'
  | 'explicit-r18-tag'
  | 'writing-rules-r18'
  | 'persisted-rating-threshold'
  | 'reusable-rating-threshold'
  | 'classifier-auto'
  | 'safety-refusal-fallback'
  | 'force-direct';

export interface EnhancedGoalValidationProgress {
  passed: number;
  total: number;
}

export interface EnhancedGoalProcessMeta {
  executionMode?: EnhancedGoalExecutionMode;
  activeModelLabel?: string;
  attemptOrdinal?: number;
  triggerReason?: EnhancedGoalTriggerReason;
  validationProgress?: EnhancedGoalValidationProgress;
}

export type EnhancedRuntimeGoalWithProcess = EnhancedRuntimeGoal & EnhancedGoalProcessMeta;

export const ENHANCED_RUNTIME_WHITELISTED_CONTROL_ERRORS = [
  'budget-addition-required',
  'control-stale',
  'restorer-unavailable',
  'explicit-multi-unit-required',
  'model-changed',
  'writer-busy',
  'source-drifted',
] as const;

export type EnhancedRuntimeWhitelistedErrorCode =
  (typeof ENHANCED_RUNTIME_WHITELISTED_CONTROL_ERRORS)[number];

export type EnhancedRuntimeEntryError =
  'control-failed' | 'control-refused' | 'ratings-failed' | EnhancedRuntimeWhitelistedErrorCode;

const SANITIZED_PROCESS_KEYS = new Set<string>([
  'executionMode',
  'activeModelLabel',
  'attemptOrdinal',
  'triggerReason',
  'validationProgress',
]);

const VALID_TRIGGER_REASONS = new Set<string>([
  'manual',
  'explicit-r18-tag',
  'writing-rules-r18',
  'persisted-rating-threshold',
  'reusable-rating-threshold',
  'classifier-auto',
  'safety-refusal-fallback',
  'force-direct',
]);

const SAFE_MODEL_LABEL_RE = /^[A-Za-z0-9._:/@-]{1,128}$/;

const WHITELISTED_ERROR_RE =
  /enhanced-generation:(budget-addition-required|control-stale|restorer-unavailable|explicit-multi-unit-required|model-changed|writer-busy|source-drifted)\b/;

export function extractEnhancedRuntimeControlErrorCode(
  cause: unknown,
): EnhancedRuntimeWhitelistedErrorCode | null {
  const message = cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : '';
  const match = WHITELISTED_ERROR_RE.exec(message);
  if (!match) return null;
  return match[1] as EnhancedRuntimeWhitelistedErrorCode;
}

export function isEnhancedRuntimeWhitelistedErrorCode(
  value: string | undefined,
): value is EnhancedRuntimeWhitelistedErrorCode {
  return (
    value !== undefined &&
    (ENHANCED_RUNTIME_WHITELISTED_CONTROL_ERRORS as readonly string[]).includes(value)
  );
}

export function formatEnhancedRuntimeError(
  code: EnhancedRuntimeEntryError | 'read-failed',
  t: (key: string, params?: Record<string, string | number>) => string,
): string {
  return t(`enhancedRuntime.errors.${code}`);
}

function sanitizeProcessMeta(raw: Record<string, unknown>): EnhancedGoalProcessMeta {
  const meta: EnhancedGoalProcessMeta = {};
  if (raw.executionMode === 'tvd' || raw.executionMode === 'tagged-direct') {
    meta.executionMode = raw.executionMode;
  }
  if (typeof raw.activeModelLabel === 'string') {
    const trimmed = raw.activeModelLabel.trim();
    if (SAFE_MODEL_LABEL_RE.test(trimmed)) meta.activeModelLabel = trimmed;
  }
  if (
    typeof raw.attemptOrdinal === 'number' &&
    Number.isInteger(raw.attemptOrdinal) &&
    raw.attemptOrdinal >= 1
  ) {
    meta.attemptOrdinal = raw.attemptOrdinal;
  }
  if (typeof raw.triggerReason === 'string' && VALID_TRIGGER_REASONS.has(raw.triggerReason)) {
    meta.triggerReason = raw.triggerReason as EnhancedGoalTriggerReason;
  }
  if (
    raw.validationProgress &&
    typeof raw.validationProgress === 'object' &&
    !Array.isArray(raw.validationProgress)
  ) {
    const vp = raw.validationProgress as Record<string, unknown>;
    if (
      typeof vp.passed === 'number' &&
      Number.isInteger(vp.passed) &&
      vp.passed >= 0 &&
      typeof vp.total === 'number' &&
      Number.isInteger(vp.total) &&
      vp.total >= 1 &&
      vp.passed <= vp.total
    ) {
      meta.validationProgress = { passed: vp.passed, total: vp.total };
    }
  }
  return meta;
}

function splitGoalProcessMeta(rawGoal: unknown): {
  stripped: unknown;
  meta: EnhancedGoalProcessMeta;
} {
  if (!rawGoal || typeof rawGoal !== 'object' || Array.isArray(rawGoal)) {
    return { stripped: rawGoal, meta: {} };
  }
  const source = rawGoal as Record<string, unknown>;
  let hasAny = false;
  for (const key of SANITIZED_PROCESS_KEYS) {
    if (key in source) {
      hasAny = true;
      break;
    }
  }
  if (!hasAny) return { stripped: rawGoal, meta: {} };
  const stripped: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (!SANITIZED_PROCESS_KEYS.has(key)) stripped[key] = value;
  }
  return { stripped, meta: sanitizeProcessMeta(source) };
}

function attachProcessMeta(
  goal: EnhancedRuntimeGoal,
  meta: EnhancedGoalProcessMeta,
): EnhancedRuntimeGoalWithProcess {
  if (Object.keys(meta).length === 0) return goal;
  return { ...goal, ...meta };
}

function parseGoalResultWithProcess(
  request: Parameters<typeof parseEnhancedRuntimeGoal>[0],
  raw: unknown,
): EnhancedRuntimeGoalResult {
  if (
    raw &&
    typeof raw === 'object' &&
    !Array.isArray(raw) &&
    (raw as Record<string, unknown>).status === 'available'
  ) {
    const record = raw as Record<string, unknown>;
    const { stripped, meta } = splitGoalProcessMeta(record.goal);
    const parsed = parseEnhancedRuntimeGoal(request, { ...record, goal: stripped });
    if (parsed.status === 'available') {
      return { status: 'available', goal: attachProcessMeta(parsed.goal, meta) };
    }
    return parsed;
  }
  return parseEnhancedRuntimeGoal(request, raw);
}

function parseListResultWithProcess(
  request: Parameters<typeof parseEnhancedRuntimeList>[0],
  raw: unknown,
): EnhancedRuntimeListResult {
  if (
    raw &&
    typeof raw === 'object' &&
    !Array.isArray(raw) &&
    (raw as Record<string, unknown>).status === 'available' &&
    Array.isArray((raw as Record<string, unknown>).goals)
  ) {
    const record = raw as Record<string, unknown>;
    const rawGoals = record.goals as unknown[];
    const metas: EnhancedGoalProcessMeta[] = [];
    const strippedGoals = rawGoals.map((item) => {
      const { stripped, meta } = splitGoalProcessMeta(item);
      metas.push(meta);
      return stripped;
    });
    const parsed = parseEnhancedRuntimeList(request, { ...record, goals: strippedGoals });
    if (parsed.status === 'available') {
      return {
        status: 'available',
        goals: parsed.goals.map((goal, idx) => attachProcessMeta(goal, metas[idx] ?? {})),
      };
    }
    return parsed;
  }
  return parseEnhancedRuntimeList(request, raw);
}

export function getEnhancedGoalProcessMeta(
  goal: EnhancedRuntimeGoal | null | undefined,
): EnhancedGoalProcessMeta {
  if (!goal || typeof goal !== 'object') return {};
  return sanitizeProcessMeta(goal as unknown as Record<string, unknown>);
}

function bridge(): EnhancedGenerationRuntimeApi {
  const api = getDesktopNamespace('chapter');
  if (
    !api ||
    typeof api.resolveGoals !== 'function' ||
    typeof api.listGoals !== 'function' ||
    typeof api.readGoal !== 'function' ||
    typeof api.readContentRatings !== 'function' ||
    typeof api.continueGoal !== 'function' ||
    typeof api.cancelGoal !== 'function'
  ) {
    throw new Error('enhanced-generation:bridge-unavailable');
  }
  return api as EnhancedGenerationRuntimeApi;
}

export const enhancedGenerationRuntimeApi: EnhancedGenerationRuntimeApi = {
  async resolveGoals(input) {
    const request = enhancedRuntimeResolveInputSchema.parse(input);
    return parseListResultWithProcess(request, await bridge().resolveGoals(request));
  },
  async listGoals(input) {
    const request = enhancedRuntimeListInputSchema.parse(input);
    return parseListResultWithProcess(request, await bridge().listGoals(request));
  },
  async readGoal(input) {
    const request = enhancedRuntimeReadInputSchema.parse(input);
    return parseGoalResultWithProcess(request, await bridge().readGoal(request));
  },
  async readContentRatings(input) {
    const request = enhancedRuntimeReadInputSchema.parse(input);
    return parseEnhancedRuntimeRatings(request, await bridge().readContentRatings(request));
  },
  async continueGoal(input) {
    const request = enhancedRuntimeContinueInputSchema.parse(input);
    return parseGoalResultWithProcess(request, await bridge().continueGoal(request));
  },
  async cancelGoal(input) {
    const request = enhancedRuntimeCancelInputSchema.parse(input);
    return parseGoalResultWithProcess(request, await bridge().cancelGoal(request));
  },
};
