import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type {
  ModelConfig,
  ModelRef,
  ResolvedModel,
  TextGenerationRequest,
  TextGenerationResponse,
} from '@closure/shared-contracts';
import {
  MODEL_CAPABILITY_PROBE_MAX_TOKENS,
  MODEL_CAPABILITY_PROBE_SCHEMA_VERSION,
  buildModelProbeProfileKey,
  modelCapabilityProbeProfileSchema,
  modelCapabilityProbeStoreSchema,
  resolveStaticThinkingBaseline,
  sanitizeModelProbeBaseUrlHost,
  type ModelCapabilityProbeOutcome,
  type ModelCapabilityProbeProfile,
  type ModelCapabilityProbeStore,
} from '@closure/shared-contracts/server';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { truncateForLedger } from '@closure/model-protocols';
import { readModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import {
  assertNotShowcaseSandboxBilling,
  assertNotShowcaseSandboxWrite,
  type ShowcaseTargetObject,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { assertRefLocalForProject, resolveModelForProject } from './localOnlyPolicy';
import type { resolveModel } from './modelResolution';

const DEFAULT_PROBE_TOKEN_BUDGET = 256;
const MIN_PROBE_TOKEN_BUDGET = 32;
const PER_SUBPROBE_CAP = 128;

export type ModelCapabilityProbeKind = 'json_output' | 'thinking_off';

export type ModelCapabilityProbeDispatcher = (input: {
  readonly resolved: ResolvedModel;
  readonly request: TextGenerationRequest;
  readonly probeKind: ModelCapabilityProbeKind;
  readonly signal?: AbortSignal;
}) => Promise<TextGenerationResponse>;

export class ModelCapabilityProbeDeniedError extends Error {
  constructor(
    readonly code: 'explicit-trigger-required' | 'token-budget-exceeded',
    message: string,
  ) {
    super(`[${code}] ${message}`);
    this.name = 'ModelCapabilityProbeDeniedError';
  }
}

export interface RunModelCapabilityProbeInput {
  readonly explicitTrigger: boolean;
  readonly ref: ModelRef;
  readonly projectPath?: string;
  readonly projectId?: string;
  readonly storePath?: string;
  readonly config?: ModelConfig;
  readonly maxTotalTokens?: number;
  readonly probeThinkingOffWhenStaticIllegal?: boolean;
  readonly signal?: AbortSignal;
  readonly now?: () => Date;
  readonly dispatchProbe?: ModelCapabilityProbeDispatcher;
  readonly resolveModel?: typeof resolveModel;
  readonly event?: ShowcaseTargetObject['event'];
  readonly senderId?: number | null;
}

const emptyStore = (updatedAt: string): ModelCapabilityProbeStore => ({
  schemaVersion: MODEL_CAPABILITY_PROBE_SCHEMA_VERSION,
  updatedAt,
  profiles: {},
});

const sanitizeErr = (prefix: string, err: unknown, apiKey?: string): string => {
  let raw = err instanceof Error ? err.message : String(err);
  const trimmedKey = apiKey?.trim();
  if (trimmedKey && trimmedKey.length >= 6) {
    raw = raw.split(trimmedKey).join('[redacted]');
  }
  return truncateForLedger(`${prefix}: ${raw}`);
};

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (err instanceof Error) {
    return err.name === 'AbortError' || (err as { code?: unknown }).code === 'ABORT_ERR';
  }
  return false;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  if (signal.reason instanceof Error) throw signal.reason;
  const err = new Error('Model capability probe aborted');
  err.name = 'AbortError';
  throw err;
}

function extractReportedTokens(res?: TextGenerationResponse): number | undefined {
  const usage = res?.usage;
  if (!usage) return undefined;
  if (typeof usage.totalTokens === 'number' && Number.isFinite(usage.totalTokens)) {
    return Math.max(0, Math.floor(usage.totalTokens));
  }
  const sum =
    (usage.promptTokens ?? 0) + (usage.completionTokens ?? 0) + (usage.thinkingTokens ?? 0);
  return Number.isFinite(sum) && sum > 0 ? Math.floor(sum) : undefined;
}

function parseJsonProbeOk(content: string): ModelCapabilityProbeOutcome {
  const trimmed = content.trim();
  if (!trimmed) return 'inconclusive';
  const unwrapped = trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    const parsed = JSON.parse(unwrapped) as unknown;
    return parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      (parsed as Record<string, unknown>).ok === true
      ? 'supported'
      : 'unsupported';
  } catch {
    return 'unsupported';
  }
}

function isUnsupportedThinkingError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /\b(?:400|422)\b|unsupported|invalid.*(?:thinking|reasoning)|thinking.*(?:disabled|not supported|illegal)/i.test(
    msg,
  );
}

async function defaultDispatchProbe(input: {
  readonly resolved: ResolvedModel;
  readonly request: TextGenerationRequest;
  readonly probeKind: ModelCapabilityProbeKind;
  readonly signal?: AbortSignal;
}): Promise<TextGenerationResponse> {
  const { generatePiTextAttempt } = await import('../piDurable/piTextCarrier');
  return generatePiTextAttempt(input.resolved, input.request, {
    ...(input.signal ? { signal: input.signal } : {}),
  });
}

function resolveValidatedBudget(raw?: number): number {
  const value = raw === undefined ? DEFAULT_PROBE_TOKEN_BUDGET : raw;
  if (
    !Number.isInteger(value) ||
    value < MIN_PROBE_TOKEN_BUDGET ||
    value > MODEL_CAPABILITY_PROBE_MAX_TOKENS
  ) {
    throw new ModelCapabilityProbeDeniedError(
      'token-budget-exceeded',
      `Micro-probe token budget must be an integer between ${MIN_PROBE_TOKEN_BUDGET} and ${MODEL_CAPABILITY_PROBE_MAX_TOKENS}.`,
    );
  }
  return value;
}

/** Load persisted capability probe profiles; degrades to an empty store on missing or corrupt files. */
export function loadModelCapabilityProbeStore(
  storePath: string,
  now: () => Date = () => new Date(),
): ModelCapabilityProbeStore {
  const nowIso = now().toISOString();
  if (!existsSync(storePath)) return emptyStore(nowIso);
  try {
    const parsed = modelCapabilityProbeStoreSchema.safeParse(
      JSON.parse(readFileSync(storePath, 'utf8')),
    );
    return parsed.success ? parsed.data : emptyStore(nowIso);
  } catch {
    return emptyStore(nowIso);
  }
}

/** Atomically persist a validated probe profile; strictly blocked in `00000` showcase sandbox. */
export function saveModelCapabilityProbeProfile(
  storePath: string,
  profile: ModelCapabilityProbeProfile,
  opts?: { readonly projectPath?: string; readonly projectId?: string; readonly now?: () => Date },
): ModelCapabilityProbeStore {
  assertNotShowcaseSandboxWrite({
    targetPath: storePath,
    projectPath: opts?.projectPath,
    projectId: opts?.projectId,
  });
  const validated = modelCapabilityProbeProfileSchema.parse(profile);
  const nowFn = opts?.now ?? (() => new Date());
  const nowIso = nowFn().toISOString();
  const current = loadModelCapabilityProbeStore(storePath, nowFn);
  const next: ModelCapabilityProbeStore = {
    schemaVersion: MODEL_CAPABILITY_PROBE_SCHEMA_VERSION,
    updatedAt: nowIso,
    profiles: { ...current.profiles, [validated.profileKey]: validated },
  };
  const dir = path.dirname(storePath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  atomicWriteFileSync(storePath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  return next;
}

/**
 * Run a strictly user-triggered, bounded (`<= 512` tokens) capability micro-probe for JSON output
 * and `thinking: off` compliance. Enforces `00000` sandbox zero-billing and `localModelOnly` gates.
 */
export async function runExplicitModelCapabilityProbe(
  input: RunModelCapabilityProbeInput,
): Promise<ModelCapabilityProbeProfile> {
  if (input.explicitTrigger !== true) {
    throw new ModelCapabilityProbeDeniedError(
      'explicit-trigger-required',
      'Model capability micro-probe requires explicitTrigger === true.',
    );
  }
  throwIfAborted(input.signal);
  const requestedTokenBudget = resolveValidatedBudget(input.maxTotalTokens);

  assertNotShowcaseSandboxBilling({
    projectPath: input.projectPath,
    projectId: input.projectId,
    targetPath: input.storePath,
    event: input.event,
    senderId: input.senderId,
  });

  const config = input.config ?? readModelConfigFromDisk();
  assertRefLocalForProject(input.projectPath, config, input.ref, 'model-capability-probe');
  const resolved = resolveModelForProject(input.ref, {
    projectPath: input.projectPath,
    config,
    slot: 'model-capability-probe',
    capability: 'text',
    ...(input.resolveModel ? { resolve: input.resolveModel } : {}),
  });

  const staticBaseline = resolveStaticThinkingBaseline(resolved.thinkingKind);
  const baseUrlHost = sanitizeModelProbeBaseUrlHost(resolved.baseUrl);
  const profileKey = buildModelProbeProfileKey({
    protocol: resolved.protocol,
    keyId: resolved.keyId,
    modelId: resolved.modelId,
    baseUrl: resolved.baseUrl,
  });

  const dispatch = input.dispatchProbe ?? defaultDispatchProbe;
  const diagnostics: string[] = [];
  let reportedTokensSum = 0;
  let hasReportedTokens = false;
  const recordTokens = (res?: TextGenerationResponse) => {
    const used = extractReportedTokens(res);
    if (used !== undefined) {
      reportedTokensSum += used;
      hasReportedTokens = true;
    }
  };

  const jsonMaxTokens = Math.min(PER_SUBPROBE_CAP, Math.floor(requestedTokenBudget / 2));
  const offMaxTokens = Math.min(PER_SUBPROBE_CAP, requestedTokenBudget - jsonMaxTokens);
  const tempField = staticBaseline.dropTemperature ? {} : { temperature: 0 };

  let jsonOutput: ModelCapabilityProbeOutcome = 'inconclusive';
  try {
    const jsonRes = await dispatch({
      resolved,
      probeKind: 'json_output',
      ...(input.signal ? { signal: input.signal } : {}),
      request: {
        model: resolved.modelId,
        messages: [{ role: 'user', content: 'Reply with ONLY valid JSON: {"ok":true}' }],
        maxTokens: jsonMaxTokens,
        ...tempField,
      },
    });
    recordTokens(jsonRes);
    jsonOutput = parseJsonProbeOk(jsonRes.text ?? '');
    if (jsonOutput !== 'supported')
      diagnostics.push(truncateForLedger(`json_output=${jsonOutput}`));
  } catch (err) {
    if (isAbortError(err, input.signal)) throw err;
    jsonOutput = 'inconclusive';
    diagnostics.push(sanitizeErr('json_output_error', err, resolved.apiKey));
  }

  throwIfAborted(input.signal);
  let thinkingOff: ModelCapabilityProbeOutcome = 'skipped';
  let observedReasoningOnOffProbe: boolean | undefined;
  if (staticBaseline.offLegal === false && input.probeThinkingOffWhenStaticIllegal !== true) {
    thinkingOff = 'unsupported';
    diagnostics.push(
      truncateForLedger(`thinking_off skipped: static offLegal=false (${resolved.thinkingKind})`),
    );
  } else if (reportedTokensSum >= requestedTokenBudget) {
    thinkingOff = 'skipped';
    diagnostics.push('thinking_off skipped: token budget exhausted after json_output probe');
  } else {
    const remainingBudget = hasReportedTokens
      ? Math.max(1, requestedTokenBudget - reportedTokensSum)
      : offMaxTokens;
    const effectiveOffMaxTokens = Math.min(offMaxTokens, remainingBudget);
    try {
      const offRes = await dispatch({
        resolved,
        probeKind: 'thinking_off',
        ...(input.signal ? { signal: input.signal } : {}),
        request: {
          model: resolved.modelId,
          messages: [{ role: 'user', content: 'Reply with ONLY the word OK.' }],
          maxTokens: effectiveOffMaxTokens,
          thinking: { level: 'off' },
          ...tempField,
        },
      });
      recordTokens(offRes);
      const hasReasoning =
        Boolean(offRes.reasoning?.trim()) || (offRes.usage?.thinkingTokens ?? 0) > 0;
      observedReasoningOnOffProbe = hasReasoning;
      if (hasReasoning) {
        thinkingOff = 'unsupported';
        diagnostics.push('thinking_off ignored: provider still emitted reasoning content');
      } else if ((offRes.text ?? '').trim().length > 0) {
        thinkingOff = 'supported';
      } else {
        thinkingOff = 'inconclusive';
        diagnostics.push('thinking_off returned empty content');
      }
    } catch (err) {
      if (isAbortError(err, input.signal)) throw err;
      thinkingOff = isUnsupportedThinkingError(err) ? 'unsupported' : 'inconclusive';
      diagnostics.push(sanitizeErr('thinking_off_error', err, resolved.apiKey));
    }
  }

  const nowFn = input.now ?? (() => new Date());
  const profile = modelCapabilityProbeProfileSchema.parse({
    profileKey,
    keyId: resolved.keyId,
    modelId: resolved.modelId,
    protocol: resolved.protocol,
    ...(baseUrlHost ? { baseUrlHost } : {}),
    ...(resolved.thinkingKind ? { thinkingKind: resolved.thinkingKind } : {}),
    staticOffLegal: staticBaseline.offLegal,
    staticExternalForm: staticBaseline.externalForm,
    probedAt: nowFn().toISOString(),
    jsonOutput,
    thinkingOff,
    ...(observedReasoningOnOffProbe !== undefined ? { observedReasoningOnOffProbe } : {}),
    requestedTokenBudget,
    ...(hasReportedTokens ? { reportedTotalTokens: reportedTokensSum } : {}),
    diagnostics: diagnostics.slice(0, 8).map((line) => truncateForLedger(line)),
  });

  if (input.storePath) {
    saveModelCapabilityProbeProfile(input.storePath, profile, {
      projectPath: input.projectPath,
      projectId: input.projectId,
      now: nowFn,
    });
  }
  return profile;
}
