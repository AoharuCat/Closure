import type { CliProtocol, ModelRef, PiInvocationCarrier } from '@closure/shared-contracts';
import {
  isCliProtocol,
  isGoogleProtocol,
  cliExecutionSourceSchema,
} from '@closure/shared-contracts';
import { isPlainObject } from './runBudget';

/** A main-process selected request; the native assignment remains the authority model. */
export interface ExternalInvocationTarget {
  readonly protocol:
    | CliProtocol
    | 'google-generative-ai'
    | 'google-vertex'
    | 'google-studio'
    | 'openai-compatible'
    | 'anthropic-compatible';
  readonly hardLimits?: PiInvocationCarrier['modelHardLimits'];
  readonly modelRef: ModelRef;
  readonly executionSource?: import('@closure/shared-contracts').CliExecutionSource;
  readonly fallbackIndex: number;
  readonly previousAttemptId?: string;
}
export interface ExternalFallbackFailure {
  readonly kind: 'auth' | 'quota' | 'timeout' | 'server' | 'network';
  readonly reason: string;
}
const eligible = new Set(['auth', 'quota', 'timeout', 'server', 'network']);
export function externalTargetMatchesSelection(
  target: unknown,
  controls: unknown,
): target is ExternalInvocationTarget {
  if (
    !isPlainObject(target) ||
    (!isCliProtocol(String(target.protocol)) &&
      !isGoogleProtocol(String(target.protocol)) &&
      target.protocol !== 'openai-compatible' &&
      target.protocol !== 'anthropic-compatible') ||
    !isPlainObject(target.modelRef) ||
    !Number.isSafeInteger(target.fallbackIndex) ||
    (target.fallbackIndex as number) < 0 ||
    !isPlainObject(controls) ||
    !Array.isArray(controls.fallbacks)
  )
    return false;
  const index = target.fallbackIndex as number;
  if (target.executionSource !== undefined) {
    const source = cliExecutionSourceSchema.safeParse(target.executionSource);
    if (!source.success || source.data.protocol !== target.protocol) return false;
  }
  if (index === 0 && controls.cliExecutionSource !== undefined) {
    const original = cliExecutionSourceSchema.safeParse(controls.cliExecutionSource);
    if (
      !original.success ||
      JSON.stringify(original.data) !== JSON.stringify(target.executionSource)
    )
      return false;
  }
  const selected = index === 0 ? controls.modelRef : controls.fallbacks[index - 1]?.ref;
  return (
    isPlainObject(selected) &&
    target.modelRef.keyId === selected.keyId &&
    target.modelRef.modelId === selected.modelId &&
    typeof selected.keyId === 'string' &&
    typeof selected.modelId === 'string' &&
    (index === 0
      ? target.previousAttemptId === undefined
      : typeof target.previousAttemptId === 'string' && target.previousAttemptId.length > 0)
  );
}
/** Retired failures retain unknown charges; this proves only that no native result/effect was released. */
export function isRetiredExternalInvocation(
  outcome: unknown,
  originalRequestId: string,
  controls: unknown,
): boolean {
  if (
    !isPlainObject(outcome) ||
    !isPlainObject(outcome.cliInvocation) ||
    !isPlainObject(outcome.cliFallbackRetired)
  )
    return false;
  const invocation = outcome.cliInvocation,
    retired = outcome.cliFallbackRetired;
  return (
    invocation.version === 1 &&
    invocation.originalRequestId === originalRequestId &&
    externalTargetMatchesSelection(invocation.target, controls) &&
    retired.version === 1 &&
    retired.noVisibleOutput === true &&
    retired.noNativeToolBatch === true &&
    typeof retired.kind === 'string' &&
    eligible.has(retired.kind) &&
    typeof retired.reason === 'string' &&
    retired.reason.length > 0
  );
}

/** Terminated external CLI attempt witness for an unanswered chapter-chain director/plan-review local root
 *  or crashed write_chapter parent; retains unknown charges and verifies exact request/target alignment. */
export function isTerminatedExternalChapterAttempt(
  outcome: unknown,
  originalRequestId: string,
  controls: unknown,
): boolean {
  if (!isPlainObject(outcome) || !isPlainObject(outcome.cliInvocation)) return false;
  const invocation = outcome.cliInvocation;
  return (
    invocation.version === 1 &&
    invocation.originalRequestId === originalRequestId &&
    externalTargetMatchesSelection(invocation.target, controls) &&
    isCliProtocol(invocation.target.protocol)
  );
}

/** Physical HTTP limits belong to the selected source, independently of accounting holds. */
export function hasHttpInvocationHardLimits(
  target: ExternalInvocationTarget,
): target is ExternalInvocationTarget & {
  hardLimits: NonNullable<ExternalInvocationTarget['hardLimits']>;
} {
  return (
    !isCliProtocol(target.protocol) &&
    isPlainObject(target.hardLimits) &&
    target.hardLimits.version === 1 &&
    Number.isSafeInteger(target.hardLimits.contextWindow) &&
    target.hardLimits.contextWindow > 0 &&
    Number.isSafeInteger(target.hardLimits.maxOutputTokens) &&
    target.hardLimits.maxOutputTokens > 0 &&
    typeof target.hardLimits.provenance === 'string' &&
    target.hardLimits.provenance.length > 0
  );
}

/** Historical accounting comparison; admission uses the actual target instead. */
export function isStrictHttpFallbackHold(
  outcome: unknown,
  hold: unknown,
  controls: unknown,
): boolean {
  if (
    !isPlainObject(outcome) ||
    !isPlainObject(outcome.cliInvocation) ||
    !isPlainObject(hold) ||
    !isPlainObject(hold.bound)
  )
    return false;
  const target = outcome.cliInvocation.target;
  if (!externalTargetMatchesSelection(target, controls) || !hasHttpInvocationHardLimits(target))
    return false;
  return (
    hold.bound.source === 'validated-hard-model-limits' &&
    hold.bound.contextWindow === target.hardLimits.contextWindow &&
    hold.bound.maxOutputTokens === target.hardLimits.maxOutputTokens &&
    hold.bound.provenance === target.hardLimits.provenance
  );
}
