import type { CliPreparedTurn, CliTurnCallbacks, CliTurnInput } from '@closure/shared-contracts';
import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * - `'current'`: validates live authority, consent, source, deadline, and settled tool effects
 *   for the already-admitted round.
 * - `'ingress-in-flight'`: runs the exact same live authority/consent/cancel/source/lease gates
 *   while allowing active in-process `native-operation-tool` occurrences owned by this
 *   conversation to remain dispatching; `'unknown'` and corrupt rows still fail closed.
 * - `'continuation'`: validates admission of a successor round/reply release.
 */
export type NativeReleasePhase = 'current' | 'ingress-in-flight' | 'continuation';
const releasePhase = new AsyncLocalStorage<NativeReleasePhase>();
/** Old media/carrier callers continue to request admission of another round. */
export const currentNativeReleasePhase = (): NativeReleasePhase =>
  releasePhase.getStore() ?? 'continuation';

type Check = () => void;
const synchronousConsents = new WeakSet<Check>();

/** Main's default read-only selection/consent check, never an injected qualifier. */
export function nativeReleaseConsent(check: Check): Check {
  synchronousConsents.add(check);
  return check;
}
export function isNativeReleaseConsent(check: () => void | Promise<void>): check is Check {
  return synchronousConsents.has(check as Check);
}

interface Registration {
  readonly owned: CliPreparedTurn;
  readonly input: CliTurnInput;
  readonly signal: AbortSignal;
  readonly identity: string;
  readonly callbacks: readonly unknown[];
  readonly validate: (phase: NativeReleasePhase) => Promise<void>;
  raw?: CliPreparedTurn;
  live: boolean;
}
const registrations = new WeakMap<CliTurnCallbacks, Registration>();
const byOwner = new WeakMap<CliPreparedTurn, Set<Registration>>();

// Only identity and frozen controls: never copy/hash author media or authentication.
function identity(input: CliTurnInput): string {
  const {
    protocol,
    executable,
    configRef,
    keyId,
    modelId,
    projectPath,
    sessionId,
    requestId,
    mode,
    nativeReference,
    budget,
    maxRounds,
    maxOutputTokens,
    generation,
    thinking,
    executionSource,
    jsonCompletionAllowance,
    markdownOutputAllocation,
  } = input;
  return JSON.stringify({
    protocol,
    executable,
    configRef,
    keyId,
    modelId,
    projectPath,
    sessionId,
    requestId,
    mode,
    nativeReference,
    budget,
    maxRounds,
    maxOutputTokens,
    generation,
    thinking,
    executionSource,
    jsonCompletionAllowance,
    markdownOutputAllocation,
  });
}
const callbackIdentity = (callbacks: CliTurnCallbacks): readonly unknown[] => [
  callbacks.onInputMediaAccess,
  callbacks.onAssistant,
  callbacks.onVisibleRound,
  callbacks.onModelIdentity,
  callbacks.onDelta,
  callbacks.onUsage,
];
function assertRegistration(
  registration: Registration,
  input: CliTurnInput,
  callbacks: CliTurnCallbacks,
): void {
  if (
    !registration.live ||
    registration.input !== input ||
    registration.signal !== input.signal ||
    registration.identity !== identity(input) ||
    callbackIdentity(callbacks).some(
      (callback, index) => callback !== registration.callbacks[index],
    )
  ) {
    throw new Error('cli-native-release-binding-mismatch');
  }
  input.signal.throwIfAborted();
}

/** Registration is a live validation function, never a successful check/authority. */
export function registerNativeReleaseValidation(
  owned: CliPreparedTurn,
  input: CliTurnInput,
  callbacks: CliTurnCallbacks,
  validate: (phase: NativeReleasePhase) => Promise<void>,
): () => void {
  if (registrations.has(callbacks) || !callbacks.onInputMediaAccess)
    throw new Error('cli-native-release-registration-conflict');
  const registration: Registration = {
    owned,
    input,
    signal: input.signal,
    identity: identity(input),
    callbacks: callbackIdentity(callbacks),
    validate,
    live: true,
  };
  registrations.set(callbacks, registration);
  const current = byOwner.get(owned) ?? new Set<Registration>();
  current.add(registration);
  byOwner.set(owned, current);
  return () => {
    registration.live = false;
    current.delete(registration);
  };
}

/** Called only by the owned prepared wrapper after its exact input/scope check. */
export function bindPreparedReleaseValidation(
  raw: CliPreparedTurn,
  owned: CliPreparedTurn,
  input: CliTurnInput,
  callbacks: CliTurnCallbacks,
): () => void {
  const registration = registrations.get(callbacks);
  if (!registration) return () => undefined;
  assertRegistration(registration, input, callbacks);
  if (registration.owned !== owned || registration.raw !== undefined)
    throw new Error('cli-native-release-owner-mismatch');
  registration.raw = raw;
  return () => {
    registration.live = false;
    byOwner.get(owned)?.delete(registration);
  };
}

export function retirePreparedReleaseValidations(owned: CliPreparedTurn): void {
  for (const registration of byOwner.get(owned) ?? []) registration.live = false;
  byOwner.delete(owned);
}

/** Each call performs a new complete validation. No proof/result escapes this call. */
export async function validatePreparedNativeRelease(
  raw: CliPreparedTurn,
  input: CliTurnInput,
  callbacks: CliTurnCallbacks,
  legacyGate: () => Promise<void>,
  phase: NativeReleasePhase = 'continuation',
): Promise<void> {
  const registration = registrations.get(callbacks);
  if (!registration) {
    await releasePhase.run(phase, legacyGate);
    return;
  }
  assertRegistration(registration, input, callbacks);
  if (registration.raw !== raw) throw new Error('cli-native-release-prepared-mismatch');
  await registration.validate(phase);
  assertRegistration(registration, input, callbacks);
}
