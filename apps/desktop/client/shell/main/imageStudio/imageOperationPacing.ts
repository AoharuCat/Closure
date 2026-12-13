import {
  type ConnectionGateView,
  type EffectiveVisualPlan,
  type IntervalPreferences,
  type SendWindow,
  type VisualChange,
} from '@closure/shared-contracts';
import {
  classifyVisualChange,
  DEFAULT_IMAGE_INTERVAL,
  imageSendWindow,
} from '@closure/shared-contracts/server';

export { DEFAULT_IMAGE_INTERVAL };
export type { ConnectionGateView, EffectiveVisualPlan, IntervalPreferences };

/** Actual caller-owned connection reservation outcome, not authority/provider proof.
 * A read snapshot cannot mint a reservation. Main holds it until physical completion. */
export type ImageConnectionReservation = Readonly<{
  connectionId: string;
  kind: 'held' | 'busy' | 'unknown';
}>;
export interface ImagePacingSnapshot {
  readonly phase: 'queued' | 'interval' | 'blocked';
  readonly connectionId: string;
  readonly change: VisualChange;
  readonly remainingMs: number;
  readonly until: number | null;
  readonly reason: string | null;
}
export interface ImagePacingDecision {
  readonly window: SendWindow;
  readonly checkpoint: ImagePacingSnapshot;
}

/** @deprecated Artificial local cooldown/interval preferences are ignored; always returns zero-delay policy. */
export function imageIntervalPreferences(_input?: {
  enabled?: boolean;
  minorSeconds?: number;
  majorSeconds?: number;
  newCompositionSeconds?: number;
}): IntervalPreferences {
  return DEFAULT_IMAGE_INTERVAL;
}

/** Pure connection-gate admission decision immediately before native image attempt dispatch.
 * Preserves single-connection mutual exclusion, unknown-outcome locks, and cancellation guards,
 * with ZERO artificial local cooldown/interval wait. */
export function imageOperationPacing(input: {
  connectionId: string;
  reservation: ImageConnectionReservation;
  gate: ConnectionGateView;
  previous: EffectiveVisualPlan | null;
  next: EffectiveVisualPlan;
  preferences?: IntervalPreferences;
  now: number;
}): ImagePacingDecision {
  const change = input.previous
    ? classifyVisualChange(input.previous, input.next)
    : 'new-composition';
  const window: SendWindow =
    input.reservation.connectionId !== input.connectionId
      ? { kind: 'blocked', reason: 'connection-mismatch' }
      : input.reservation.kind === 'unknown'
        ? { kind: 'blocked', reason: 'unknown-outcome' }
        : input.reservation.kind === 'busy'
          ? { kind: 'blocked', reason: 'in-flight' }
          : imageSendWindow(
              input.connectionId,
              input.gate,
              DEFAULT_IMAGE_INTERVAL,
              change,
              input.now,
            );
  return {
    window,
    checkpoint: {
      connectionId: input.connectionId,
      change,
      phase:
        window.kind === 'ready'
          ? 'queued'
          : window.kind === 'wait'
            ? 'blocked'
            : window.reason === 'in-flight'
              ? 'queued'
              : 'blocked',
      remainingMs: 0,
      until: null,
      reason:
        window.kind === 'blocked'
          ? window.reason
          : window.kind === 'wait'
            ? 'service-limited'
            : null,
    },
  };
}
