import { AsyncLocalStorage } from 'node:async_hooks';
import type { AnyModel } from '@earendil-works/pi-ai';
import type { ModelRef, PiInvocationCarrier, ResolvedModel } from '@closure/shared-contracts';
import type { ChatgptPlanInherentBound } from '@closure/shared-contracts';
import type { PlanBinding, PlanMainLease } from '../chatgptPlan';
import type { BetterSqliteTransactionContext } from './sqliteAdapter';
import { PiAdmissionAuthorityError } from './authority';

const SOURCE = 'https://developers.openai.com/api/docs/models/compare';
const VERSION = 'openai-model-compare:2026-10-31:gpt-6.1-sol:v1';
const OFFICIAL_INTRINSIC_MODELS = new Set([
  'gpt-6.1-sol',
  'gpt-6-astra',
  'gpt-6.1-terra',
  'gpt-6-sol',
  'gpt-6-luna',
  'gpt-5.6-sol',
  'gpt-5.6-terra',
  'gpt-5.6-luna',
]);
export const PLAN_CONTEXT_WINDOW = 1_050_000;
export const PLAN_MAX_OUTPUT = 128_000;
export const PLAN_BINDING_REVISION = 'closure.chatgpt-plan-binding';

/** Main supplies its existing selected-account lease; this module never owns credentials. */
export interface NativeChatgptPlanRegistration {
  readonly binding: PlanBinding;
  /** Optional intrinsic-bound evidence from Main's selected-bearer /v1/models receipt. */
  readonly catalog?: {
    readonly connectionId: string;
    readonly registrationId: string;
    readonly models: readonly { readonly slug: string; readonly visibility: string }[];
  };
  readonly vision: boolean;
  readonly reasoning: boolean;
  withLease<T>(signal: AbortSignal, consume: (lease: PlanMainLease) => Promise<T>): Promise<T>;
}
export interface RegisteredChatgptPlan {
  readonly binding: PlanBinding;
  readonly vision: boolean;
  readonly reasoning: boolean;
  readonly hardLimits?: NonNullable<PiInvocationCarrier['modelHardLimits']>;
  readonly withLease: NativeChatgptPlanRegistration['withLease'];
}

export function samePlanBinding(a: PlanBinding, b: PlanBinding): boolean {
  return (
    a.keyId === b.keyId &&
    a.modelId === b.modelId &&
    a.connectionId === b.connectionId &&
    a.registrationId === b.registrationId
  );
}

export function registerNativeChatgptPlan(
  input: NativeChatgptPlanRegistration,
): RegisteredChatgptPlan {
  const b = input.binding;
  if (!b.keyId || !b.connectionId || !b.registrationId || !b.modelId) {
    throw new Error('chatgpt-plan-selected-model-unqualified');
  }
  const binding = Object.freeze({ ...b });
  const catalog = input.catalog;
  const qualified =
    catalog?.connectionId === b.connectionId &&
    catalog.registrationId === b.registrationId &&
    catalog.models.some((row) => row.slug === b.modelId && row.visibility === 'list');
  // Registration/lease authority permits none. Only qualified evidence grants a finite bound.
  if (!OFFICIAL_INTRINSIC_MODELS.has(b.modelId) || !qualified)
    return Object.freeze({
      binding,
      vision: input.vision,
      reasoning: input.reasoning,
      withLease: input.withLease.bind(input),
    });
  const plan: ChatgptPlanInherentBound = Object.freeze({
    ...binding,
    modelId: b.modelId,
    protocol: 'chatgpt-plan',
    outputLimit: 'provider-inherent',
    capabilitySource: SOURCE,
    capabilityVersion: VERSION,
  });
  return Object.freeze({
    binding,
    vision: input.vision,
    reasoning: input.reasoning,
    withLease: input.withLease.bind(input),
    hardLimits: Object.freeze({
      contextWindow: PLAN_CONTEXT_WINDOW,
      maxOutputTokens: PLAN_MAX_OUTPUT,
      version: 1,
      provenance: VERSION,
      plan,
    }),
  });
}

export function validPlanBound(limits: PiInvocationCarrier['modelHardLimits']): boolean {
  const p = limits?.plan;
  return (
    p !== undefined &&
    p !== null &&
    typeof p === 'object' &&
    p.protocol === 'chatgpt-plan' &&
    p.outputLimit === 'provider-inherent' &&
    typeof p.keyId === 'string' &&
    p.keyId !== '' &&
    typeof p.connectionId === 'string' &&
    p.connectionId !== '' &&
    typeof p.registrationId === 'string' &&
    p.registrationId !== '' &&
    typeof p.modelId === 'string' &&
    OFFICIAL_INTRINSIC_MODELS.has(p.modelId) &&
    p.capabilitySource === SOURCE &&
    p.capabilityVersion === VERSION &&
    limits?.provenance === VERSION &&
    limits.version === 1 &&
    limits.contextWindow === PLAN_CONTEXT_WINDOW &&
    limits.maxOutputTokens === PLAN_MAX_OUTPUT
  );
}

const models = new WeakMap<object, RegisteredChatgptPlan>();
export function bindPlanModel(model: AnyModel, registration: RegisteredChatgptPlan): void {
  models.set(model, registration);
}
export function registeredPlanModel(model: AnyModel): RegisteredChatgptPlan | undefined {
  return models.get(model);
}

export interface PlanTurn {
  registration: RegisteredChatgptPlan;
  lease: PlanMainLease;
  conversationId: string;
  historyBinding?: PlanBinding;
}
const turn = new AsyncLocalStorage<PlanTurn>();
const accounting = new AsyncLocalStorage<boolean>();
export function withPlanAccountingFacts<T>(consume: () => T): T {
  return accounting.run(true, consume);
}
export function assertPlanTurnCurrent(active: PlanTurn | undefined): void {
  if (!active) return;
  if (active.lease.signal.aborted) throw new Error('chatgpt-plan-lease-stale');
  active.lease.assertCurrent();
}
export function assertChatgptPlanMutationCurrent(options?: {
  entryConversationIds?: readonly string[];
  lookup?: (conversationId: string) => PlanTurn | undefined;
  activeCount?: number;
}): void {
  if (accounting.getStore()) return;
  const entryConversationIds = options?.entryConversationIds;
  if (entryConversationIds && entryConversationIds.length > 0) {
    for (const cid of entryConversationIds) {
      const active = options.lookup?.(cid) ?? currentChatgptPlanTurn(cid);
      if (!active) continue;
      try {
        assertPlanTurnCurrent(active);
      } catch {
        throw new PiAdmissionAuthorityError(
          'model-mismatch',
          'chatgpt-plan-lease-stale',
          'conversation',
          cid,
        );
      }
    }
    return;
  }
  const store = turn.getStore();
  if (!store) return;
  if (options?.lookup && options.lookup(store.conversationId) !== store) return;
  if ((options?.activeCount ?? 1) > 1) return;
  try {
    assertPlanTurnCurrent(store);
  } catch {
    throw new PiAdmissionAuthorityError(
      'model-mismatch',
      'chatgpt-plan-lease-stale',
      'conversation',
      store.conversationId,
    );
  }
}
export function currentChatgptPlanTurn(conversationId?: string): PlanTurn | undefined {
  const active = turn.getStore();
  if (!active || (conversationId !== undefined && active.conversationId !== conversationId))
    return undefined;
  return active;
}
export async function withNativeChatgptPlanTurn<T>(
  registration: RegisteredChatgptPlan,
  signal: AbortSignal,
  conversationId: string,
  historyBinding: PlanBinding | undefined,
  consume: () => Promise<T>,
  onBind?: (active: PlanTurn) => () => void,
): Promise<T> {
  return registration.withLease(signal, async (lease) => {
    if (!samePlanBinding(lease.binding, registration.binding))
      throw new Error('chatgpt-plan-registration-drift');
    lease.assertCurrent();
    const active: PlanTurn = { registration, lease, conversationId, historyBinding };
    return turn.run(active, async () => {
      const unbind = onBind?.(active);
      try {
        const result = await consume();
        lease.assertCurrent();
        return result;
      } finally {
        unbind?.();
      }
    });
  });
}

/** Scope is the actual native conversation, not a process-wide current selection. */
export function assertChatgptPlanCurrent(conversationId?: string): void {
  assertPlanTurnCurrent(currentChatgptPlanTurn(conversationId));
}

/** Existing binding history is the only source; never derive provenance from a new selection. */
export function readChatgptPlanHistoryBinding(
  tx: BetterSqliteTransactionContext,
  conversationId: string,
): PlanBinding | undefined {
  if (
    !tx.getSync(
      "SELECT id FROM entries WHERE conversation_id=? AND json_extract(record,'$.kind')='pi.assistant' LIMIT 1",
      Number(conversationId),
    )
  )
    return undefined;
  const rows = tx.allSync<{ plan_binding: string | null }>(
    `SELECT DISTINCT
    json_extract(binding_json, '$.authority.revisions."${PLAN_BINDING_REVISION}"') AS plan_binding
    FROM closure_pi_bindings WHERE conversation_id=?`,
    conversationId,
  );
  let original: PlanBinding | undefined;
  for (const row of rows) {
    const raw = row.plan_binding;
    if (!raw) throw new Error('chatgpt-plan-history-provenance-unavailable');
    const parsed = JSON.parse(raw) as PlanBinding;
    if (
      !parsed.keyId ||
      !parsed.connectionId ||
      !parsed.registrationId ||
      !parsed.modelId ||
      (original && !samePlanBinding(original, parsed))
    ) {
      throw new Error('chatgpt-plan-history-provenance-conflict');
    }
    original = parsed;
  }
  if (!original) throw new Error('chatgpt-plan-history-provenance-unavailable');
  return original;
}

export function planResolvedModel(
  registration: RegisteredChatgptPlan,
  ref: ModelRef,
): ResolvedModel {
  if (ref.keyId !== registration.binding.keyId || ref.modelId !== registration.binding.modelId)
    throw new Error('chatgpt-plan-selection-mismatch');
  return {
    ...ref,
    protocol: 'openai-chatgpt',
    baseUrl: '',
    apiKey: '',
    capability: 'text',
    vision: registration.vision,
    ...(registration.hardLimits === undefined
      ? {}
      : { limits: { contextWindow: PLAN_CONTEXT_WINDOW, maxOutputTokens: PLAN_MAX_OUTPUT } }),
  };
}
