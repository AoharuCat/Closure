import type { ConnectionGateView, EffectiveVisualPlan } from './imageOperationPacing';

interface ConnectionFlight {
  owner: object;
  done: Promise<void>;
  release(): void;
}
interface ImageConnection {
  flight?: ConnectionFlight;
  unknown: boolean;
  lastCompletedAt: number | null;
  previous: EffectiveVisualPlan | null;
}
// One Main-process physical image slot per actual configured connection. Native
// actions/tasks own work, counts and recovery; this stores no queue or authority.
const connections = new Map<string, ImageConnection>();
export function reserveImageConnection(connectionId: string, owner: object) {
  let state = connections.get(connectionId);
  if (!state) {
    state = { unknown: false, lastCompletedAt: null, previous: null };
    connections.set(connectionId, state);
  }
  const view = (): ConnectionGateView => ({
    connectionId,
    inFlight: Boolean(state!.flight),
    unknownOutcome: state!.unknown,
    cancelled: false,
    lastCompletedAt: state!.lastCompletedAt,
    serviceState: 'ready',
    retryAt: null,
  });
  if (state.unknown)
    return { kind: 'unknown' as const, connectionId, gate: view(), previous: state.previous };
  if (state.flight)
    return {
      kind: 'busy' as const,
      connectionId,
      gate: view(),
      previous: state.previous,
      done: state.flight.done,
    };
  let release!: () => void;
  const flight: ConnectionFlight = {
    owner,
    done: new Promise<void>((resolve) => {
      release = resolve;
    }),
    release: () => release(),
  };
  state.flight = flight;
  let released = false;
  return {
    kind: 'held' as const,
    connectionId,
    gate: { ...view(), inFlight: false },
    previous: state.previous,
    finish(outcome: 'not-sent' | 'completed' | 'unknown', now: number, plan: EffectiveVisualPlan) {
      if (released || state!.flight !== flight || flight.owner !== owner)
        throw new Error('image-connection-reservation-changed');
      released = true;
      if (outcome === 'completed') {
        state!.lastCompletedAt = now;
        state!.previous = structuredClone(plan);
      }
      if (outcome === 'unknown') state!.unknown = true;
      delete state!.flight;
      flight.release();
    },
  };
}

/**
 * P0-4: Explicitly clears the `unknown` outcome lock on a physical image connection
 * after author reconciliation, preventing permanent deadlock until app restart.
 * Refuses to clear while an active flight is still executing on this connection.
 */
export function clearImageConnectionUnknown(
  connectionId: string,
  proof?: { readonly reconciled?: boolean; readonly reason?: string },
): { readonly cleared: boolean; readonly previousUnknown: boolean; readonly error?: string } {
  const key = typeof connectionId === 'string' ? connectionId.trim() : '';
  if (!key)
    return { cleared: false, previousUnknown: false, error: 'image-connection-id-required' };
  if (proof?.reconciled !== true) {
    return {
      cleared: false,
      previousUnknown: Boolean(connections.get(key)?.unknown),
      error: 'image-connection-reconcile-required',
    };
  }
  const state = connections.get(key);
  if (!state) return { cleared: false, previousUnknown: false };
  if (state.flight) {
    return { cleared: false, previousUnknown: state.unknown, error: 'image-connection-in-flight' };
  }
  const previousUnknown = state.unknown;
  state.unknown = false;
  return { cleared: previousUnknown, previousUnknown };
}

export function isImageConnectionUnknown(connectionId: string): boolean {
  return Boolean(connections.get(connectionId)?.unknown);
}

/** Wait only for an actual live owner; no polling timer or independent task queue. */
export async function waitForImageConnection(
  done: Promise<void>,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  let abort!: () => void;
  const stopped = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    await Promise.race([done, stopped]);
    signal.throwIfAborted();
  } finally {
    signal.removeEventListener('abort', abort);
  }
}
