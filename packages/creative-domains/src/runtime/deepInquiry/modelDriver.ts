import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  RuntimeThreePointTrace,
  getSharedRuntimeThreePointTrace,
  type RuntimeThreePointTraceOptions,
  type ThreePointTraceCallRecord,
  type ThreePointTraceEvent,
  type ThreePointTraceOutcome,
  type ThreePointTraceStage,
} from '@closure/desktop-agent';
import { CircuitOpenError } from '@closure/model-protocols';
import {
  isCliProtocol,
  parseJsonLoose,
  resolveModelInfoWithDefaults,
  type DeepInquiryRoleModels,
  type EffectiveRatingTrack,
  type GenerateFallbackEntry,
  type ModelConfig,
  type ModelProtocol,
  type ModelRef,
  type ModelRetryStatusEvent,
  type PiDynamicRequestLeasePolicy,
  type ResolvedModel,
  type TaskModelSlot,
} from '@closure/shared-contracts';
import {
  acquireAttemptFor,
  classifyFailureKind,
  recordFailureFor,
  recordSuccessFor,
  releaseProbe,
} from '@closure/shell-core/ipc/circuitBreaker';
import { readModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import { runWithModelRetryObserver } from '@closure/shell-core/model/modelRetryContext';
import { resolveModel } from '@closure/pi-runtime-host/runtime/modelGateway/modelResolution';
import { generateL5Text, generateL5TextStream } from '@closure/shell-core/core/l5CreativePorts';
import {
  isEnhancedSafetyRefusalSignal,
  resolveEnhancedSafetyFallbackModelRef,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedSafetyFallback';
import type { runRoutedNativeOneShot } from '@closure/pi-runtime-host/runtime/piDurable/nativeOneShotRouting';
import { computeDynamicLeaseRequestAmount } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import {
  getSharedAllyCardRunner,
  resolveConsentedAllyCliAssignment,
  type AllyCardSteerItem,
} from './allyCardRunner';
import { guardAcpPromptPayload } from './deepInquiryPromptGuard';
import { runDeepInquiryHttpWithFallbacks } from './modelDriverHttpFallback';
import { scopeConfigForLocalOnly } from '@closure/pi-runtime-host/runtime/modelGateway/localOnlyPolicy';
import { canonicalInquiryRunKey, withNonAcpLlmConcurrencyLimit } from './multiOpenConcurrency';
import { emitDeepInquiryEvent } from './eventBus';
import { getDeepInquiryStore, isDeepInquiryStoreOpen } from './sqliteStore';
export {
  RuntimeThreePointTrace,
  getSharedRuntimeThreePointTrace,
  type RuntimeThreePointTraceOptions,
  type ThreePointTraceCallRecord,
  type ThreePointTraceEvent,
  type ThreePointTraceOutcome,
  type ThreePointTraceStage,
};

export type InquiryModelRole = 'coordinator' | 'research' | 'synthesis' | 'review';

export const LEASE_BUDGET_CATEGORIES = [
  'leader',
  'sister',
  'followup',
  'red_team',
  'compaction',
  'vision',
] as const;

export type LeaseBudgetCategory = (typeof LEASE_BUDGET_CATEGORIES)[number];

export interface InquiryModelTraceContext {
  readonly callId?: string;
  readonly runId?: string;
  readonly sessionId?: string;
  readonly nodeId?: string;
  readonly cardId?: string;
  readonly idempotencyKey?: string;
}

export interface InquiryModelCallInput {
  readonly projectPath: string;
  readonly role: InquiryModelRole;
  readonly roleModels?: DeepInquiryRoleModels;
  readonly systemPrompt: string;
  readonly userPrompt: string;
  readonly maxOutputTokens?: number;
  readonly thinkingAllowanceTokens?: number;
  readonly temperature?: number;
  readonly useAllyCliIfConsented?: boolean;
  readonly effectiveRatingTrack?: EffectiveRatingTrack;
  readonly targetChapterId?: string;
  readonly signal?: AbortSignal;
  readonly onDelta?: (deltaText: string) => void;
  readonly onRetry?: (event: ModelRetryStatusEvent) => void;
  readonly retryTargetId?: string;
  readonly leaseTracker?: DynamicRequestLeaseTracker;
  readonly leaseCategory?: LeaseBudgetCategory;
  readonly trace?: RuntimeThreePointTrace;
  readonly traceContext?: InquiryModelTraceContext;
  readonly onSteerAcknowledged?: (
    steers: readonly AllyCardSteerItem[],
    completedTurnIndex: number,
  ) => void;
}

export interface InquiryModelCallResult {
  readonly text: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly modelLabel: string;
  readonly allyProvider?: string;
  /** Steer IDs already absorbed atomically by AllyCardRunner turn-end steering (prevents duplicate follow-up calls). */
  readonly appliedSteerIds?: readonly string[];
  readonly supportsVision: boolean;
}

export interface InquiryModelDriver {
  complete(input: InquiryModelCallInput): Promise<InquiryModelCallResult>;
  supportsVisionForRole(r: InquiryModelRole, m?: DeepInquiryRoleModels, p?: string): boolean;
}

export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 3.2));
}

export interface RequestLeaseAdmissionResult {
  readonly admitted: boolean;
  readonly leaseId: string;
  readonly leasedTokens: number;
  readonly heldTokensAfter: number;
  readonly settledTokens: number;
  readonly category?: LeaseBudgetCategory;
  readonly reason?: 'lease-ceiling-exceeded';
}

export type LeaseReservationResult =
  | {
      readonly ok: true;
      readonly leaseId: string;
      readonly category: LeaseBudgetCategory;
      readonly leasedTokens: number;
      readonly usedTokens: number;
      readonly settledTokens: number;
      readonly heldTokensAfter: number;
      readonly softCeilingTokens?: number;
    }
  | {
      readonly ok: false;
      readonly reason: 'soft_ceiling_reached';
      readonly category: LeaseBudgetCategory;
      readonly leasedTokens: number;
      readonly usedTokens: number;
      readonly settledTokens: number;
      readonly heldTokens: number;
      readonly softCeilingTokens: number;
    };

export class LeaseBudgetSoftCeilingError extends Error {
  readonly code = 'soft_ceiling_reached' as const;
  readonly result: Extract<LeaseReservationResult, { ok: false }>;

  constructor(result: Extract<LeaseReservationResult, { ok: false }>) {
    super(
      `Soft token ceiling reached (${result.usedTokens}/${result.softCeilingTokens}) for category "${result.category}" (requested ${result.leasedTokens})`,
    );
    this.name = 'LeaseBudgetSoftCeilingError';
    this.result = result;
  }
}

function createEmptyCategoryRecord(): Record<LeaseBudgetCategory, number> {
  return { leader: 0, sister: 0, followup: 0, red_team: 0, compaction: 0, vision: 0 };
}

function defaultLeaseCategoryForRole(role: InquiryModelRole): LeaseBudgetCategory {
  if (role === 'coordinator') return 'leader';
  if (role === 'review') return 'red_team';
  return 'sister';
}

export class DynamicRequestLeaseTracker {
  private unlimitedCeiling: boolean;
  private softCeilingTokens: number | undefined;
  private settledTokens: number;
  private readonly settledByCategory: Record<LeaseBudgetCategory, number> =
    createEmptyCategoryRecord();
  private readonly activeHolds = new Map<
    string,
    { readonly tokens: number; readonly category: LeaseBudgetCategory }
  >();
  private seq = 0;

  constructor(init?: {
    unlimitedCeiling?: boolean;
    softCeilingTokens?: number;
    initialSettledTokens?: number;
  }) {
    this.unlimitedCeiling = init?.unlimitedCeiling ?? true;
    this.softCeilingTokens = init?.softCeilingTokens;
    this.settledTokens = Math.max(0, Math.trunc(init?.initialSettledTokens ?? 0));
  }

  snapshot(): {
    unlimitedCeiling: boolean;
    softCeilingTokens?: number;
    settledTokens: number;
    heldTokens: number;
    activeLeaseCount: number;
    byCategory: Record<LeaseBudgetCategory, { settledTokens: number; heldTokens: number }>;
    leaseHealth: 'healthy' | 'deep-reading' | 'near-ceiling';
  } {
    const heldByCategory = createEmptyCategoryRecord();
    let heldTokens = 0;
    for (const hold of this.activeHolds.values()) {
      heldTokens += hold.tokens;
      heldByCategory[hold.category] += hold.tokens;
    }
    const byCategory = {} as Record<
      LeaseBudgetCategory,
      { settledTokens: number; heldTokens: number }
    >;
    for (const cat of LEASE_BUDGET_CATEGORIES) {
      byCategory[cat] = {
        settledTokens: this.settledByCategory[cat],
        heldTokens: heldByCategory[cat],
      };
    }
    let leaseHealth: 'healthy' | 'deep-reading' | 'near-ceiling' = 'healthy';
    if (!this.unlimitedCeiling && this.softCeilingTokens && this.softCeilingTokens > 0) {
      const ratio = (this.settledTokens + heldTokens) / this.softCeilingTokens;
      if (ratio >= 0.85) leaseHealth = 'near-ceiling';
      else if (ratio >= 0.5) leaseHealth = 'deep-reading';
    } else if (this.settledTokens >= 120_000) {
      leaseHealth = 'deep-reading';
    }
    return {
      unlimitedCeiling: this.unlimitedCeiling,
      ...(this.softCeilingTokens !== undefined
        ? { softCeilingTokens: this.softCeilingTokens }
        : {}),
      settledTokens: this.settledTokens,
      heldTokens,
      activeLeaseCount: this.activeHolds.size,
      byCategory,
      leaseHealth,
    };
  }

  private computeLeaseTokens(input: {
    estimatedInputTokens?: number;
    requestedMaxOutputTokens: number;
    thinkingAllowanceTokens?: number;
  }): number {
    const estimatedInputTokens = Math.max(0, Math.trunc(input.estimatedInputTokens ?? 0));
    const requestedMaxOutputTokens = Math.max(1, Math.trunc(input.requestedMaxOutputTokens));
    const thinkingAllowanceTokens =
      input.thinkingAllowanceTokens !== undefined
        ? Math.max(0, Math.trunc(input.thinkingAllowanceTokens))
        : undefined;
    const policy: PiDynamicRequestLeasePolicy = {
      source: 'dynamic-request-lease',
      version: 1,
      unlimitedCeiling: this.unlimitedCeiling,
      estimatedInputTokens,
      requestedMaxOutputTokens,
      ...(thinkingAllowanceTokens !== undefined ? { thinkingAllowanceTokens } : {}),
    };
    return (
      computeDynamicLeaseRequestAmount(policy) ??
      estimatedInputTokens + requestedMaxOutputTokens + (thinkingAllowanceTokens ?? 0)
    );
  }

  private currentHeldTokens(): number {
    let held = 0;
    for (const hold of this.activeHolds.values()) held += hold.tokens;
    return held;
  }

  /**
   * Wave 18A category-aware pre-request reservation gate (leader / sister / followup /
   * red_team / compaction / vision). Returns structured `{ ok: false, reason: 'soft_ceiling_reached',
   * usedTokens, softCeilingTokens }` on ceiling hit so DAG callers can emit `partial` and resume
   * losslessly after `updateBudget(...)`.
   */
  reserve(input: {
    category: LeaseBudgetCategory;
    estimatedInputTokens?: number;
    requestedMaxOutputTokens: number;
    thinkingAllowanceTokens?: number;
  }): LeaseReservationResult {
    const leasedTokens = this.computeLeaseTokens(input);
    const currentHeld = this.currentHeldTokens();
    const enforceCeiling =
      !this.unlimitedCeiling && this.softCeilingTokens !== undefined && this.softCeilingTokens > 0;
    if (
      enforceCeiling &&
      this.settledTokens + currentHeld + leasedTokens > this.softCeilingTokens!
    ) {
      return {
        ok: false,
        reason: 'soft_ceiling_reached',
        category: input.category,
        leasedTokens,
        usedTokens: this.settledTokens + currentHeld,
        settledTokens: this.settledTokens,
        heldTokens: currentHeld,
        softCeilingTokens: this.softCeilingTokens!,
      };
    }
    this.seq += 1;
    const leaseId = `lease-${this.seq}`;
    this.activeHolds.set(leaseId, { tokens: leasedTokens, category: input.category });
    const heldTokensAfter = currentHeld + leasedTokens;
    return {
      ok: true,
      leaseId,
      category: input.category,
      leasedTokens,
      usedTokens: this.settledTokens + heldTokensAfter,
      settledTokens: this.settledTokens,
      heldTokensAfter,
      ...(this.softCeilingTokens !== undefined
        ? { softCeilingTokens: this.softCeilingTokens }
        : {}),
    };
  }

  admit(input: {
    estimatedInputTokens: number;
    requestedMaxOutputTokens: number;
    thinkingAllowanceTokens?: number;
    category?: LeaseBudgetCategory;
  }): RequestLeaseAdmissionResult {
    const category = input.category ?? 'sister';
    const res = this.reserve({
      category,
      estimatedInputTokens: Math.max(1, Math.trunc(input.estimatedInputTokens)),
      requestedMaxOutputTokens: input.requestedMaxOutputTokens,
      thinkingAllowanceTokens: input.thinkingAllowanceTokens,
    });
    if (!res.ok) {
      return {
        admitted: false,
        leaseId: '',
        leasedTokens: res.leasedTokens,
        heldTokensAfter: res.heldTokens,
        settledTokens: res.settledTokens,
        category,
        reason: 'lease-ceiling-exceeded',
      };
    }
    return {
      admitted: true,
      leaseId: res.leaseId,
      leasedTokens: res.leasedTokens,
      heldTokensAfter: res.heldTokensAfter,
      settledTokens: res.settledTokens,
      category,
    };
  }

  settle(
    leaseId: string,
    actualTokens: number,
    categoryOverride?: LeaseBudgetCategory,
  ): ReturnType<DynamicRequestLeaseTracker['snapshot']> {
    const hold = this.activeHolds.get(leaseId);
    this.activeHolds.delete(leaseId);
    const charged = Math.max(0, Math.trunc(actualTokens));
    this.settledTokens += charged;
    const cat = categoryOverride ?? hold?.category;
    if (cat) this.settledByCategory[cat] += charged;
    return this.snapshot();
  }

  release(leaseId: string): void {
    this.activeHolds.delete(leaseId);
  }

  releaseWithoutCharge(leaseId: string): void {
    this.release(leaseId);
  }

  /** Executes an async unit under a pre-reserved lease, settling actual tokens or releasing on throw. */
  async withLease<T>(
    input: {
      category: LeaseBudgetCategory;
      estimatedInputTokens?: number;
      requestedMaxOutputTokens: number;
      thinkingAllowanceTokens?: number;
    },
    executor: (leaseId: string) => Promise<{ readonly result: T; readonly actualTokens: number }>,
  ): Promise<
    | {
        readonly ok: true;
        readonly result: T;
        readonly actualTokens: number;
        readonly leaseId: string;
      }
    | Extract<LeaseReservationResult, { ok: false }>
  > {
    const reservation = this.reserve(input);
    if (!reservation.ok) return reservation;
    let settled = false;
    try {
      const { result, actualTokens } = await executor(reservation.leaseId);
      this.settle(reservation.leaseId, actualTokens, input.category);
      settled = true;
      return { ok: true, result, actualTokens, leaseId: reservation.leaseId };
    } finally {
      if (!settled) this.release(reservation.leaseId);
    }
  }

  addDirectSettledTokens(
    actualTokens: number,
    category: LeaseBudgetCategory = 'followup',
  ): ReturnType<DynamicRequestLeaseTracker['snapshot']> {
    const charged = Math.max(0, Math.trunc(actualTokens));
    this.settledTokens += charged;
    this.settledByCategory[category] += charged;
    return this.snapshot();
  }

  updateBudget(patch: {
    unlimitedCeiling?: boolean;
    softCeilingTokens?: number;
    addTokensDelta?: number;
  }): ReturnType<DynamicRequestLeaseTracker['snapshot']> {
    if (patch.unlimitedCeiling !== undefined) {
      this.unlimitedCeiling = patch.unlimitedCeiling;
    }
    if (patch.softCeilingTokens !== undefined) {
      this.softCeilingTokens = Math.max(0, Math.trunc(patch.softCeilingTokens));
    }
    if (patch.addTokensDelta !== undefined && patch.addTokensDelta !== 0) {
      const base = this.softCeilingTokens ?? this.settledTokens;
      this.softCeilingTokens = Math.max(0, Math.trunc(base + patch.addTokensDelta));
    }
    return this.snapshot();
  }
}

/** Tolerant JSON parser resilient to fences, nested reasoning tags, trailing commas, and chatter. */
export function extractStructuredJson<T>(rawText: string): T | undefined {
  return parseJsonLoose<T>(rawText, { root: 'any' });
}

const activeLeaseTrackers = new Map<string, DynamicRequestLeaseTracker>();
const activeLeaseRunKey = canonicalInquiryRunKey;

export function registerActiveRunLeaseTracker(
  projectPath: string,
  runId: string,
  tracker: DynamicRequestLeaseTracker,
): void {
  activeLeaseTrackers.set(activeLeaseRunKey(projectPath, runId), tracker);
}

export function unregisterActiveRunLeaseTracker(
  projectPath: string,
  runId: string,
  tracker: DynamicRequestLeaseTracker,
): void {
  const key = activeLeaseRunKey(projectPath, runId);
  if (activeLeaseTrackers.get(key) === tracker) {
    activeLeaseTrackers.delete(key);
  }
}

export function settleOutOfBandTokensOnActiveRun(
  projectPath: string,
  runId: string,
  deltaTokens: number,
): ReturnType<DynamicRequestLeaseTracker['snapshot']> | undefined {
  const tracker = activeLeaseTrackers.get(activeLeaseRunKey(projectPath, runId));
  if (!tracker) return undefined;
  return tracker.addDirectSettledTokens(deltaTokens);
}

const PROTOCOL_ALIASES: Readonly<Record<string, ModelProtocol>> = {
  chatgpt: 'openai-chatgpt',
  'chatgpt-auth': 'openai-chatgpt',
  'openai-chatgpt': 'openai-chatgpt',
  'antigravity-cli': 'antigravity-cli',
  antigravity: 'antigravity-cli',
  acp: 'antigravity-cli',
  'gemini-cli': 'antigravity-cli',
  'claude-code-cli': 'claude-code-cli',
  'claude-cli': 'claude-code-cli',
  'codex-cli': 'codex-cli',
};

const ROLE_TASK_PRIORITY: Readonly<Record<InquiryModelRole, readonly TaskModelSlot[]>> = {
  coordinator: ['dialogue', 'dispatch', 'plan-review', 'writer-draft'],
  research: ['dialogue', 'writer-selfcheck', 'extraction', 'writer-draft'],
  synthesis: ['writer-draft', 'dialogue', 'plan-review'],
  review: ['review-judge', 'multi-review', 'plan-review', 'dialogue'],
};

export function isNonApiNativeProtocol(protocol: ModelProtocol): boolean {
  return protocol === 'openai-chatgpt' || isCliProtocol(protocol);
}

export interface ResolvedInquiryRoleAssignment {
  readonly ref: ModelRef;
  readonly resolved: ResolvedModel;
  readonly fallbacks?: GenerateFallbackEntry[];
  readonly allyProvider?: string;
}

function isTextCapableInConfig(config: ModelConfig, keyId: string, modelId: string): boolean {
  const keyEntry = config.keys.find((k) => k.id === keyId);
  if (!keyEntry) return true;
  if (keyEntry.protocol === 'codex-cli') return false;
  const modelEntry = keyEntry.models.find((m) => m.id === modelId);
  if (!modelEntry) return false;
  if (modelEntry.enabled === false) return false;
  return (modelEntry.capability ?? 'text') === 'text';
}

function tryResolveValidTextModel(ref: ModelRef, config: ModelConfig): ResolvedModel | undefined {
  if (!isTextCapableInConfig(config, ref.keyId, ref.modelId)) {
    return undefined;
  }
  try {
    const resolved = resolveModel(ref, config);
    if (resolved.protocol === 'codex-cli') return undefined;
    if (!isTextCapableInConfig(config, resolved.keyId, resolved.modelId)) {
      return undefined;
    }
    return resolved;
  } catch {
    return undefined;
  }
}

function resolveByProtocolAlias(
  protocol: ModelProtocol,
  explicitModelId: string | undefined,
  config: ModelConfig,
): ResolvedModel | undefined {
  if (protocol === 'codex-cli') return undefined;
  const matchingKeys = config.keys.filter((k) => k.protocol === protocol);
  for (const keyEntry of matchingKeys) {
    if (explicitModelId && explicitModelId !== 'default') {
      const candidate = tryResolveValidTextModel(
        { keyId: keyEntry.id, modelId: explicitModelId },
        config,
      );
      if (candidate) return candidate;
    }
    const firstTextModel = keyEntry.models.find(
      (m) => m.enabled !== false && (m.capability ?? 'text') === 'text',
    );
    if (firstTextModel) {
      const candidate = tryResolveValidTextModel(
        { keyId: keyEntry.id, modelId: firstTextModel.id },
        config,
      );
      if (candidate) return candidate;
    }
  }
  return undefined;
}

function resolveExplicitModelKeyString(
  rawKey: string | undefined,
  config: ModelConfig,
): { resolved: ResolvedModel } | { retiredSkip: true } | undefined {
  if (!rawKey || !rawKey.trim() || rawKey.trim() === 'default') {
    return undefined;
  }
  const trimmed = rawKey.trim();
  const lower = trimmed.toLowerCase();

  // 1. UI standard `${keyId}::${modelId}` double-colon format (`novelModel.ts`)
  const dblIdx = trimmed.indexOf('::');
  if (dblIdx > 0 && dblIdx < trimmed.length - 2) {
    const prefix = trimmed.slice(0, dblIdx).trim();
    const suffix = trimmed.slice(dblIdx + 2).trim();
    const aliasProto = PROTOCOL_ALIASES[prefix.toLowerCase()];
    if (aliasProto === 'codex-cli') return { retiredSkip: true };
    if (aliasProto) {
      const viaAlias = resolveByProtocolAlias(aliasProto, suffix, config);
      if (viaAlias) return { resolved: viaAlias };
    }
    const keyEntry = config.keys.find((k) => k.id === prefix);
    if (keyEntry?.protocol === 'codex-cli') return { retiredSkip: true };
    const resolved = resolveModel({ keyId: prefix, modelId: suffix }, config);
    return { resolved };
  }

  // 2. Bare protocol alias (`chatgpt`, `chatgpt-auth`, `openai-chatgpt`, `antigravity-cli`, `acp`, `claude-code-cli`)
  const bareProto = PROTOCOL_ALIASES[lower];
  if (bareProto === 'codex-cli') return { retiredSkip: true };
  if (bareProto) {
    const viaAlias = resolveByProtocolAlias(bareProto, undefined, config);
    if (viaAlias) return { resolved: viaAlias };
    throw new Error(`未在模型配置中找到已启用的 ${bareProto} 通道模型`);
  }

  // 3. Single-colon `${keyId}:${modelId}` or `${protocolAlias}:${modelId}`
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx > 0 && colonIdx < trimmed.length - 1) {
    const prefix = trimmed.slice(0, colonIdx).trim();
    const suffix = trimmed.slice(colonIdx + 1).trim();
    const aliasProto = PROTOCOL_ALIASES[prefix.toLowerCase()];
    if (aliasProto === 'codex-cli') return { retiredSkip: true };
    if (aliasProto) {
      const viaAlias = resolveByProtocolAlias(aliasProto, suffix, config);
      if (viaAlias) return { resolved: viaAlias };
    }
    const keyEntry = config.keys.find((k) => k.id === prefix);
    if (keyEntry?.protocol === 'codex-cli') return { retiredSkip: true };
    const resolved = resolveModel({ keyId: prefix, modelId: suffix }, config);
    return { resolved };
  }

  // 4. Slash `${keyId}/${modelId}` or provider-prefixed modelId (`auto/glm-5.3`, `deepseek-ai/...`)
  const slashIdx = trimmed.indexOf('/');
  if (slashIdx > 0 && slashIdx < trimmed.length - 1) {
    const prefix = trimmed.slice(0, slashIdx).trim();
    const suffix = trimmed.slice(slashIdx + 1).trim();
    const aliasProto = PROTOCOL_ALIASES[prefix.toLowerCase()];
    if (aliasProto === 'codex-cli') return { retiredSkip: true };
    if (aliasProto) {
      const viaAlias = resolveByProtocolAlias(aliasProto, suffix, config);
      if (viaAlias) return { resolved: viaAlias };
    }
    const matchingKey = config.keys.find((k) => k.id === prefix);
    if (matchingKey) {
      if (matchingKey.protocol === 'codex-cli') return { retiredSkip: true };
      return { resolved: resolveModel({ keyId: prefix, modelId: suffix }, config) };
    }
  }

  // 5. Bare `keyId` or bare `modelId`
  const exactKey = config.keys.find((k) => k.id === trimmed);
  if (exactKey) {
    if (exactKey.protocol === 'codex-cli') return { retiredSkip: true };
    const textModel = exactKey.models.find(
      (m) => m.enabled !== false && (m.capability ?? 'text') === 'text',
    );
    const resolved = resolveModel(
      { keyId: exactKey.id, modelId: textModel?.id ?? 'default' },
      config,
    );
    return { resolved };
  }

  for (const keyEntry of config.keys) {
    if (keyEntry.protocol === 'codex-cli') continue;
    const matchedModel = keyEntry.models.find(
      (m) => m.id === trimmed && m.enabled !== false && (m.capability ?? 'text') === 'text',
    );
    if (matchedModel) {
      const candidate = tryResolveValidTextModel(
        { keyId: keyEntry.id, modelId: matchedModel.id },
        config,
      );
      if (candidate) return { resolved: candidate };
    }
  }

  const fallbackResolved = resolveModel({ keyId: trimmed, modelId: 'default' }, config);
  return { resolved: fallbackResolved };
}

export function resolveInquiryRoleAssignment(
  role: InquiryModelRole,
  roleModels?: DeepInquiryRoleModels,
  useAllyCliIfConsented?: boolean,
  configOverride?: ModelConfig,
  projectPath?: string,
): ResolvedInquiryRoleAssignment {
  const config = scopeConfigForLocalOnly(projectPath, configOverride ?? readModelConfigFromDisk());

  // 1. Optional consented Ally CLI collaborator (`antigravity-cli` / `claude-code-cli`)
  //    unified through `allyCardRunner.ts` (Closure 5-layer ACP sandbox + consent gate).
  const allyAssignment = resolveConsentedAllyCliAssignment({
    projectPath,
    roleModels,
    useAllyCliIfConsented,
    config,
  });
  if (allyAssignment) {
    return allyAssignment;
  }

  // 2. Explicit role model key from `roleModels`
  const explicitKeyStr =
    role === 'coordinator'
      ? roleModels?.coordinatorModelKey
      : role === 'research'
        ? roleModels?.researchModelKey
        : role === 'synthesis'
          ? roleModels?.synthesisModelKey
          : roleModels?.reviewModelKey;

  const explicitAttempt = resolveExplicitModelKeyString(explicitKeyStr, config);
  if (explicitAttempt && 'resolved' in explicitAttempt) {
    return {
      ref: {
        keyId: explicitAttempt.resolved.keyId,
        modelId: explicitAttempt.resolved.modelId,
      },
      resolved: explicitAttempt.resolved,
    };
  }

  // 3. Global `config.taskModels` role-priority slots (Dialogue / Draft / Review defaults)
  for (const slot of ROLE_TASK_PRIORITY[role]) {
    const slotAssign = config.taskModels?.[slot];
    if (!slotAssign?.keyId || !slotAssign?.modelId) continue;
    const primary = tryResolveValidTextModel(
      { keyId: slotAssign.keyId, modelId: slotAssign.modelId },
      config,
    );
    if (!primary) continue;

    let fallbacks: GenerateFallbackEntry[] | undefined;
    if (!isNonApiNativeProtocol(primary.protocol) && slotAssign.fallbacks?.length) {
      const validFallbacks: GenerateFallbackEntry[] = [];
      for (const fb of slotAssign.fallbacks) {
        const fbResolved = tryResolveValidTextModel(
          { keyId: fb.keyId, modelId: fb.modelId },
          config,
        );
        if (fbResolved && !isNonApiNativeProtocol(fbResolved.protocol)) {
          validFallbacks.push({
            ref: { keyId: fbResolved.keyId, modelId: fbResolved.modelId },
          });
        }
      }
      if (validFallbacks.length > 0) fallbacks = validFallbacks;
    }

    return {
      ref: { keyId: primary.keyId, modelId: primary.keyId ? primary.modelId : slotAssign.modelId },
      resolved: primary,
      ...(fallbacks ? { fallbacks } : {}),
    };
  }

  // 4. Scan all enabled `capability === 'text'` models across `config.keys`
  //    (skips embedding/rerank/image, retired `codex-cli`, and unconfigured keys missing apiKey/auth).
  const validCandidates: ResolvedModel[] = [];
  for (const keyEntry of config.keys) {
    if (keyEntry.protocol === 'codex-cli') continue;
    for (const modelEntry of keyEntry.models) {
      if (modelEntry.enabled === false) continue;
      if ((modelEntry.capability ?? 'text') !== 'text') continue;
      const resolved = tryResolveValidTextModel(
        { keyId: keyEntry.id, modelId: modelEntry.id },
        config,
      );
      if (resolved) {
        validCandidates.push(resolved);
      }
    }
  }

  if (validCandidates.length > 0) {
    const canCrossAssignReview =
      role === 'review' &&
      validCandidates.length >= 2 &&
      !isNonApiNativeProtocol(validCandidates[0]!.protocol) &&
      !isNonApiNativeProtocol(validCandidates[1]!.protocol);
    const primary = canCrossAssignReview ? validCandidates[1]! : validCandidates[0]!;
    const httpFallbacks: GenerateFallbackEntry[] = !isNonApiNativeProtocol(primary.protocol)
      ? validCandidates
          .filter(
            (c) =>
              (c.keyId !== primary.keyId || c.modelId !== primary.modelId) &&
              !isNonApiNativeProtocol(c.protocol),
          )
          .slice(0, 3)
          .map((c) => ({ ref: { keyId: c.keyId, modelId: c.modelId } }))
      : [];

    return {
      ref: { keyId: primary.keyId, modelId: primary.modelId },
      resolved: primary,
      ...(httpFallbacks.length > 0 ? { fallbacks: httpFallbacks } : {}),
    };
  }

  // 5. Final fallback (supports unit-test mocks where `config.keys` is empty and `resolveModel` is stubbed)
  const fallbackResolved = resolveModel({ keyId: 'default', modelId: 'default' }, config);
  return {
    ref: { keyId: fallbackResolved.keyId, modelId: fallbackResolved.modelId },
    resolved: fallbackResolved,
  };
}

export function isInquiryRoleAntigravityAcp(
  role: InquiryModelRole,
  roleModels?: DeepInquiryRoleModels,
  useAllyCliIfConsented?: boolean,
  projectPath?: string,
): boolean {
  try {
    const a = resolveInquiryRoleAssignment(
      role,
      roleModels,
      useAllyCliIfConsented,
      undefined,
      projectPath,
    );
    return a.resolved.protocol === 'antigravity-cli' || a.allyProvider === 'antigravity-cli';
  } catch {
    return false;
  }
}

function resolveModelInfoForEntry(config: ModelConfig, resolved: ResolvedModel) {
  const m = config.keys
    .find((k) => k.id === resolved.keyId)
    ?.models.find((e) => e.id === resolved.modelId);
  return m ? resolveModelInfoWithDefaults(m.id, m.defaults) : null;
}

function checkModelSupportsVision(config: ModelConfig, resolved: ResolvedModel): boolean {
  return Boolean(resolveModelInfoForEntry(config, resolved)?.vision);
}

function resolveModelMaxOutputCap(config: ModelConfig, resolved: ResolvedModel): number {
  const limit = resolveModelInfoForEntry(config, resolved)?.limits?.maxOutputTokens;
  return typeof limit === 'number' && limit >= 4096 ? limit : 32768;
}

const REASONING_CONCISE_BUDGET_GUARD =
  '【输出长度护栏】请控制内部思考篇幅，优先确保完整输出最终要求的 JSON 或 Markdown 正文，切勿在内部推演中耗尽输出长度上限。';

const productionInquiryModelDriver: InquiryModelDriver = {
  supportsVisionForRole(role, roleModels, projectPath) {
    try {
      const cfg = readModelConfigFromDisk();
      const { resolved } = resolveInquiryRoleAssignment(role, roleModels, false, cfg, projectPath);
      return checkModelSupportsVision(cfg, resolved);
    } catch {
      return false;
    }
  },

  async complete(input: InquiryModelCallInput): Promise<InquiryModelCallResult> {
    const trace = input.trace ?? getSharedRuntimeThreePointTrace();
    const traceCallId = input.traceContext?.callId ?? `inq-model-${randomUUID()}`;
    const traceIdempotencyKey = input.traceContext?.idempotencyKey ?? traceCallId;
    const leaseCategory = input.leaseCategory ?? defaultLeaseCategoryForRole(input.role);
    trace.recordStarted({
      callId: traceCallId,
      toolOrOperation: `deep-inquiry:${input.role}`,
      ...(input.traceContext?.runId !== undefined ? { runId: input.traceContext.runId } : {}),
      ...(input.traceContext?.sessionId !== undefined
        ? { sessionId: input.traceContext.sessionId }
        : {}),
      ...(input.traceContext?.nodeId !== undefined ? { nodeId: input.traceContext.nodeId } : {}),
      ...(input.traceContext?.cardId !== undefined
        ? { cardId: input.traceContext.cardId }
        : input.retryTargetId !== undefined
          ? { cardId: input.retryTargetId }
          : {}),
      idempotencyKey: traceIdempotencyKey,
      metadata: { role: input.role, leaseCategory },
    });

    let activeLeaseId: string | undefined;
    let leaseSettled = false;
    if (input.leaseTracker) {
      const estimatedInputTokens = estimateTextTokens(`${input.systemPrompt}\n${input.userPrompt}`);
      const reservation = input.leaseTracker.reserve({
        category: leaseCategory,
        estimatedInputTokens,
        requestedMaxOutputTokens: input.maxOutputTokens ?? 16384,
        thinkingAllowanceTokens: input.thinkingAllowanceTokens,
      });
      if (!reservation.ok) {
        trace.recordExecutorReturned(traceCallId, {
          outcome: 'budget_gated',
          errorMessage: 'soft_ceiling_reached',
          metadata: {
            usedTokens: reservation.usedTokens,
            softCeilingTokens: reservation.softCeilingTokens,
            category: reservation.category,
          },
        });
        trace.recordReceiptPersisted(traceCallId, { outcome: 'budget_gated' });
        throw new LeaseBudgetSoftCeilingError(reservation);
      }
      activeLeaseId = reservation.leaseId;
    }

    try {
      const config = readModelConfigFromDisk();
      const assignment = resolveInquiryRoleAssignment(
        input.role,
        input.roleModels,
        input.useAllyCliIfConsented,
        config,
        input.projectPath,
      );
      const { ref, resolved, fallbacks, allyProvider } = assignment;
      if (allyProvider !== undefined) {
        const allyRes = await getSharedAllyCardRunner().runCard({
          projectPath: input.projectPath,
          role: input.role,
          roleModels: input.roleModels,
          protocolOverride: allyProvider as 'antigravity-cli' | 'claude-code-cli',
          systemPrompt: input.systemPrompt,
          userPrompt: input.userPrompt,
          maxOutputTokens: input.maxOutputTokens,
          temperature: input.temperature,
          ...(input.effectiveRatingTrack
            ? { effectiveRatingTrack: input.effectiveRatingTrack }
            : {}),
          ...(input.targetChapterId ? { targetChapterId: input.targetChapterId } : {}),
          signal: input.signal,
          onDelta: input.onDelta,
          onRetry: input.onRetry,
          retryTargetId: input.retryTargetId,
          trace,
          traceContext: {
            ...input.traceContext,
            callId: `${traceCallId}:ally`,
            idempotencyKey: `${traceIdempotencyKey}:ally`,
          },
          onSteerAcknowledged: (steers, completedTurnIndex) => {
            input.onSteerAcknowledged?.(steers, completedTurnIndex);
            const runId = input.traceContext?.runId;
            const resolvedRoot = path.resolve(input.projectPath);
            if (runId && isDeepInquiryStoreOpen(resolvedRoot)) {
              const store = getDeepInquiryStore(resolvedRoot);
              const targetCardId = input.traceContext?.cardId ?? input.retryTargetId;
              for (const s of steers) {
                const ack = store.updateSteerStatus(s.steerId, 'acknowledged');
                if (ack) {
                  emitDeepInquiryEvent({
                    projectPath: resolvedRoot,
                    runId,
                    ...(targetCardId ? { cardId: targetCardId } : {}),
                    kind: 'steer-receipt',
                    deltaText: `acknowledged:${ack.steerId}`,
                  });
                }
              }
            }
          },
        });
        trace.recordExecutorReturned(traceCallId, {
          outcome: 'ok',
          metadata: {
            totalTokens: allyRes.totalTokens,
            modelLabel: allyRes.modelLabel,
            channel: 'ally-card-runner',
            allyProvider: allyRes.allyProvider,
            turnsExecuted: allyRes.turnsExecuted,
            steersApplied: allyRes.appliedSteers.length,
          },
        });
        if (input.leaseTracker && activeLeaseId) {
          input.leaseTracker.settle(activeLeaseId, allyRes.totalTokens, leaseCategory);
          leaseSettled = true;
        }
        trace.recordReceiptPersisted(traceCallId, {
          outcome: 'ok',
          metadata: { totalTokens: allyRes.totalTokens, modelLabel: allyRes.modelLabel },
        });
        const appliedSteerIds = allyRes.appliedSteers.length
          ? allyRes.appliedSteers.map((s) => s.steerId)
          : undefined;
        return {
          text: allyRes.text,
          inputTokens: allyRes.inputTokens,
          outputTokens: allyRes.outputTokens,
          totalTokens: allyRes.totalTokens,
          modelLabel: allyRes.modelLabel,
          allyProvider: allyRes.allyProvider,
          ...(appliedSteerIds !== undefined ? { appliedSteerIds } : {}),
          supportsVision: allyRes.supportsVision,
        };
      }

      const supportsVision = checkModelSupportsVision(config, resolved);
      const modelHardCap = resolveModelMaxOutputCap(config, resolved);
      const effectiveMaxTokens = Math.min(
        modelHardCap,
        Math.max(input.maxOutputTokens ?? 16384, 16384),
      );

      const finalizeTurn = (
        text: string,
        usage:
          | { promptTokens?: number; completionTokens?: number; totalTokens?: number }
          | undefined,
        modelLabel: string,
        channel: 'native-oneshot' | 'http-gateway',
      ) => {
        const inputTokens =
          usage?.promptTokens ?? estimateTextTokens(`${input.systemPrompt}\n${input.userPrompt}`);
        const outputTokens = usage?.completionTokens ?? estimateTextTokens(text);
        const totalTokens = usage?.totalTokens ?? inputTokens + outputTokens;
        trace.recordExecutorReturned(traceCallId, {
          outcome: 'ok',
          metadata: { totalTokens, modelLabel, channel },
        });
        if (input.leaseTracker && activeLeaseId) {
          input.leaseTracker.settle(activeLeaseId, totalTokens, leaseCategory);
          leaseSettled = true;
        }
        trace.recordReceiptPersisted(traceCallId, {
          outcome: 'ok',
          metadata: { totalTokens, modelLabel },
        });
        return {
          text,
          inputTokens,
          outputTokens,
          totalTokens,
          modelLabel,
          ...(allyProvider !== undefined ? { allyProvider } : {}),
          supportsVision,
        };
      };

      if (isNonApiNativeProtocol(resolved.protocol)) {
        const acq = acquireAttemptFor(ref.keyId, ref.modelId);
        if (!acq.admitted && acq.verdict.kind === 'open') {
          throw new CircuitOpenError(ref.keyId, ref.modelId, acq.verdict.cooldownLeftMs);
        }
        const guarded =
          resolved.protocol === 'antigravity-cli'
            ? guardAcpPromptPayload({
                systemPrompt: input.systemPrompt,
                userPrompt: input.userPrompt,
              })
            : { systemPrompt: input.systemPrompt, userPrompt: input.userPrompt };
        let probeSettled = false;
        let streamed = '';
        let nativeRes: Awaited<ReturnType<typeof runRoutedNativeOneShot>>;
        try {
          const { runRoutedNativeOneShot: callOneShot } = await import(
            '@closure/pi-runtime-host/runtime/piDurable/nativeOneShotRouting'
          );
          const execOneShot = () =>
            callOneShot({
              projectPath: path.resolve(input.projectPath),
              source: `deep-inquiry:${input.role}`,
              invocationKey: `${input.role}:${randomUUID()}`,
              attempt: 1,
              modelRef: ref,
              system: guarded.systemPrompt.trim() ? guarded.systemPrompt : undefined,
              history: undefined,
              user: guarded.userPrompt,
              apiDefaults: {
                maxOutputTokens: effectiveMaxTokens,
                generation: { temperature: input.temperature ?? 0.3 },
              },
              onDelta: input.onDelta
                ? (deltaText) => {
                    if (deltaText) {
                      streamed += deltaText;
                      input.onDelta?.(deltaText);
                    }
                  }
                : undefined,
              origin: { lane: 'background' },
              ...(input.effectiveRatingTrack
                ? { effectiveRatingTrack: input.effectiveRatingTrack }
                : {}),
              ...(input.targetChapterId ? { targetChapterId: input.targetChapterId } : {}),
              abortSignal: input.signal,
            });
          const runNativeOneShot = () =>
            resolved.protocol === 'antigravity-cli'
              ? execOneShot()
              : withNonAcpLlmConcurrencyLimit(execOneShot, input.signal);
          nativeRes = input.onRetry
            ? await runWithModelRetryObserver(
                { scope: 'deep-inquiry', targetId: input.retryTargetId, onRetry: input.onRetry },
                runNativeOneShot,
              )
            : await runNativeOneShot();
          if (acq.isProbe && acq.probeEpoch !== undefined) {
            releaseProbe(acq.key, acq.probeEpoch, true);
            probeSettled = true;
          } else {
            recordSuccessFor(ref.keyId, ref.modelId);
          }
        } catch (nativeErr) {
          const fk = classifyFailureKind(nativeErr);
          if (fk.affectsBreaker) {
            if (acq.isProbe && acq.probeEpoch !== undefined) {
              releaseProbe(acq.key, acq.probeEpoch, false);
              probeSettled = true;
            } else {
              recordFailureFor(ref.keyId, ref.modelId);
            }
          }
          throw nativeErr;
        } finally {
          if (acq.isProbe && acq.probeEpoch !== undefined && !probeSettled) {
            releaseProbe(acq.key, acq.probeEpoch, 'abort');
          }
        }

        return finalizeTurn(
          nativeRes.content || streamed,
          nativeRes.usage,
          `${nativeRes.modelRef.keyId}:${nativeRes.modelRef.modelId}`,
          'native-oneshot',
        );
      }

      const completed = await runDeepInquiryHttpWithFallbacks({
        projectPath: input.projectPath,
        role: input.role,
        systemPrompt: input.systemPrompt,
        userPrompt: input.userPrompt,
        temperature: input.temperature,
        signal: input.signal,
        onDelta: input.onDelta,
        onRetry: input.onRetry,
        retryTargetId: input.retryTargetId,
        effectiveRatingTrack: input.effectiveRatingTrack,
        targetChapterId: input.targetChapterId,
        ref,
        resolved,
        fallbacks,
        config,
        effectiveMaxTokens,
        modelHardCap,
        conciseBudgetGuard: REASONING_CONCISE_BUDGET_GUARD,
        deps: {
          handleGenerateText: generateL5Text,
          handleGenerateTextStream: generateL5TextStream,
          isEnhancedSafetyRefusalSignal,
          resolveEnhancedSafetyFallbackModelRef,
          runWithModelRetryObserver,
        },
      });
      const resRef = completed.response.modelRef ?? ref;
      return finalizeTurn(
        completed.text,
        completed.response.usage,
        `${resRef.keyId}:${resRef.modelId}`,
        'http-gateway',
      );
    } catch (err) {
      const outcome: Exclude<ThreePointTraceOutcome, 'pending'> =
        classifyFailureKind(err).kind === 'abort' ? 'aborted' : 'error';
      const errorMessage = err instanceof Error ? err.message : String(err);
      trace.recordExecutorReturned(traceCallId, { outcome, errorMessage });
      trace.recordReceiptPersisted(traceCallId, { outcome, errorMessage });
      throw err;
    } finally {
      if (input.leaseTracker && activeLeaseId && !leaseSettled)
        input.leaseTracker.release(activeLeaseId);
    }
  },
};

let overrideModelDriver: InquiryModelDriver | null = null;
export const getDeepInquiryModelDriver = (): InquiryModelDriver =>
  overrideModelDriver ?? productionInquiryModelDriver;
export const setDeepInquiryModelDriverForTests = (driver: InquiryModelDriver | null): void => {
  overrideModelDriver = driver;
};
