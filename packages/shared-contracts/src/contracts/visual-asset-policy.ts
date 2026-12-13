/** Feature-local projections. Host authority, scheduling and receipts remain native-owned. */
export type ImageCarrier = 'novelai' | 'http' | 'codex-cli' | 'antigravity-cli';
export type ImageOperation = 'generate' | 'reference' | 'edit' | 'inpaint';
export type ImageCapability =
  | ImageOperation
  | 'multi-reference'
  | 'transparent'
  | 'file-artifact'
  | 'native-batch';
export type CapabilityState = 'supported' | 'unsupported' | 'unverified';
export type ImageTarget = Readonly<{
  carrier: ImageCarrier;
  connectionId: string;
  configurationRevision: string;
  modelId: string;
  /** Exact host-resolved CLI/protocol/SDK identity, not a semver allowlist. */
  executionIdentity: string;
}>;
export type QualifiedTarget = Readonly<{
  target: ImageTarget;
  availability: 'ready' | 'offline' | 'unavailable';
  capabilities: Partial<Record<ImageCapability, CapabilityState>>;
  /** Host evidence for this target/operation combination. Discovery/vision do not qualify it. */
  evidenceId: string | null;
  maxNativeSamples: number;
}>;

export function sameImageTarget(a: ImageTarget, b: ImageTarget): boolean {
  return (
    a.carrier === b.carrier &&
    a.connectionId === b.connectionId &&
    a.configurationRevision === b.configurationRevision &&
    a.modelId === b.modelId &&
    a.executionIdentity === b.executionIdentity
  );
}

export type ImageRequestNeeds = Readonly<{
  operation: ImageOperation;
  samples: number;
  referenceCount: number;
  hasMask: boolean;
  transparent: boolean;
}>;
export type ImageRefusal =
  | 'target-changed'
  | 'target-unavailable'
  | 'capability-unverified'
  | 'capability-unsupported'
  | 'invalid-input'
  | 'batch-unavailable';
export type CapabilityDecision =
  | { allowed: true }
  | { allowed: false; reason: ImageRefusal; capability?: ImageCapability };

/** UI preflight only. Main requalifies source, authority and actual transport before dispatch. */
export function qualifyImageRequest(
  target: ImageTarget,
  qualification: QualifiedTarget,
  needs: ImageRequestNeeds,
): CapabilityDecision {
  if (!sameImageTarget(target, qualification.target))
    return { allowed: false, reason: 'target-changed' };
  if (qualification.availability !== 'ready')
    return { allowed: false, reason: 'target-unavailable' };
  if (
    !Number.isSafeInteger(needs.samples) ||
    needs.samples < 1 ||
    needs.samples > 3 ||
    !Number.isSafeInteger(needs.referenceCount) ||
    needs.referenceCount < 0 ||
    (needs.operation === 'generate' && (needs.referenceCount > 0 || needs.hasMask)) ||
    (needs.operation !== 'generate' && needs.referenceCount === 0) ||
    needs.hasMask !== (needs.operation === 'inpaint')
  )
    return { allowed: false, reason: 'invalid-input' };
  const required: ImageCapability[] = [needs.operation, 'file-artifact'];
  if (needs.referenceCount > 1) required.push('multi-reference');
  if (needs.transparent) required.push('transparent');
  if (needs.samples > 1) required.push('native-batch');
  for (const capability of required) {
    const state = qualification.capabilities[capability];
    if (state === 'unsupported')
      return { allowed: false, reason: 'capability-unsupported', capability };
    if (state !== 'supported' || !qualification.evidenceId?.trim())
      return { allowed: false, reason: 'capability-unverified', capability };
  }
  if (
    !Number.isSafeInteger(qualification.maxNativeSamples) ||
    qualification.maxNativeSamples < needs.samples
  ) {
    return { allowed: false, reason: 'batch-unavailable' };
  }
  return { allowed: true };
}

export type VisualChange = 'minor' | 'major' | 'new-composition';
export type EffectiveVisualPlan = Readonly<{
  subject: string;
  scene: string;
  purpose: string;
  composition: string;
  outfit: string;
  lighting: string;
  style: string;
  references: string;
  operation: ImageOperation;
  /** Semantic classifier output from the effective request, never raw string-distance. */
  detailChange: 'minor' | 'major' | 'uncertain';
}>;

export function classifyVisualChange(
  previous: EffectiveVisualPlan,
  next: EffectiveVisualPlan,
): VisualChange {
  if (
    previous.subject !== next.subject ||
    previous.scene !== next.scene ||
    previous.purpose !== next.purpose ||
    previous.composition !== next.composition
  )
    return 'new-composition';
  if (
    previous.outfit !== next.outfit ||
    previous.lighting !== next.lighting ||
    previous.style !== next.style ||
    previous.references !== next.references ||
    previous.operation !== next.operation ||
    next.detailChange !== 'minor'
  )
    return 'major';
  return 'minor';
}

/** @deprecated Artificial local image cooldown/interval wait has been removed; retained for legacy compatibility with zero delay. */
export type IntervalPreferences = Readonly<{
  enabled: boolean;
  minor: number;
  major: number;
  'new-composition': number;
}>;
export const DEFAULT_IMAGE_INTERVAL: IntervalPreferences = Object.freeze({
  enabled: false,
  minor: 0,
  major: 0,
  'new-composition': 0,
});
export type ConnectionGateView = Readonly<{
  connectionId: string;
  inFlight: boolean;
  unknownOutcome: boolean;
  cancelled: boolean;
  lastCompletedAt: number | null;
  serviceState: 'ready' | 'limited' | 'denied';
  retryAt: number | null;
}>;
export type SendWindow =
  | { kind: 'ready' }
  | { kind: 'wait'; until: number; remainingMs: number }
  | {
      kind: 'blocked';
      reason:
        | 'invalid-clock'
        | 'invalid-preference'
        | 'connection-mismatch'
        | 'cancelled'
        | 'in-flight'
        | 'unknown-outcome'
        | 'service-denied'
        | 'service-limited';
    };

/** A projection of the ONE host connection gate; never a reservation, queue or timer.
 * Artificial local cooldown/interval delays are permanently disabled; only real connection
 * mutual exclusion, unknown-outcome locks, cancellation, and remote provider rate limits apply. */
export function imageSendWindow(
  connectionId: string,
  gate: ConnectionGateView,
  _preferences: IntervalPreferences,
  _change: VisualChange,
  now: number,
): SendWindow {
  if (gate.connectionId !== connectionId) return { kind: 'blocked', reason: 'connection-mismatch' };
  if (
    !Number.isSafeInteger(now) ||
    now < 0 ||
    (gate.lastCompletedAt !== null &&
      (!Number.isSafeInteger(gate.lastCompletedAt) ||
        gate.lastCompletedAt < 0 ||
        gate.lastCompletedAt > now)) ||
    (gate.retryAt !== null && (!Number.isSafeInteger(gate.retryAt) || gate.retryAt < 0))
  )
    return { kind: 'blocked', reason: 'invalid-clock' };
  if (gate.cancelled) return { kind: 'blocked', reason: 'cancelled' };
  if (gate.unknownOutcome) return { kind: 'blocked', reason: 'unknown-outcome' };
  if (gate.inFlight) return { kind: 'blocked', reason: 'in-flight' };
  if (gate.serviceState === 'denied') return { kind: 'blocked', reason: 'service-denied' };
  if (gate.serviceState === 'limited' && gate.retryAt === null)
    return { kind: 'blocked', reason: 'service-limited' };
  if (gate.retryAt !== null && gate.retryAt > now) {
    return { kind: 'wait', until: gate.retryAt, remainingMs: gate.retryAt - now };
  }
  return { kind: 'ready' };
}

export type RecoveryFacts = Readonly<{
  execution: 'not-sent' | 'running' | 'unknown' | 'failed' | 'completed';
  received: boolean;
  imported: boolean;
  indexed: boolean;
  bound: boolean;
  notified: boolean;
  bindingRequested: boolean;
}>;
export type RecoveryAction =
  | 'none'
  | 'observe'
  | 'reconcile'
  | 'import'
  | 'index'
  | 'bind'
  | 'notify'
  | 'inconsistent';

/** No branch returns generate: suffix failures cannot repeat a billable operation. */
export function nextImageRecovery(facts: RecoveryFacts): RecoveryAction {
  if (
    (facts.imported && !facts.received) ||
    (facts.indexed && !facts.imported) ||
    (facts.bound && !facts.indexed) ||
    (facts.notified && (!facts.indexed || (facts.bindingRequested && !facts.bound)))
  )
    return 'inconsistent';
  // Preserve recovered images even if upstream remains unknown/failed.
  if (facts.received) {
    if (!facts.imported) return 'import';
    if (!facts.indexed) return 'index';
    if (facts.bindingRequested && !facts.bound) return 'bind';
    if (!facts.notified) return 'notify';
  }
  if (facts.execution === 'unknown' || (facts.execution === 'completed' && !facts.received))
    return 'reconcile';
  if (facts.execution === 'running') return 'observe';
  return 'none';
}
