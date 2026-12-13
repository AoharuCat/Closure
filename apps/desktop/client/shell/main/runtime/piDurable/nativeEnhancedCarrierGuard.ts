import { AsyncLocalStorage } from 'node:async_hooks';

export class NativeEnhancedCarrierDeadlockError extends Error {
  readonly code = 'nested-carrier-deadlock-prevented' as const;
  constructor(
    readonly carrierKey: string,
    detail?: string,
  ) {
    super(
      `native-enhanced-nested-carrier-deadlock-prevented:${carrierKey}${detail ? `:${detail}` : ''}`,
    );
    this.name = 'NativeEnhancedCarrierDeadlockError';
  }
}

interface CarrierStackFrame {
  readonly activeCarriers: ReadonlyMap<string, number>;
}

const carrierStack = new AsyncLocalStorage<CarrierStackFrame>();
const activeCarrierLeases = new Map<string, number>();

export function carrierKeyForSelection(input: {
  readonly protocol?: string;
  readonly keyId: string;
  readonly backend?: string;
  readonly endpoint?: string;
}): string {
  if (input.backend) {
    return `decision:${input.backend}:${input.endpoint ?? input.keyId}`;
  }
  return `text:${input.protocol ?? 'unknown'}:${input.keyId}`;
}

export function getActiveCarrierLeaseCount(carrierKey: string): number {
  return activeCarrierLeases.get(carrierKey) ?? 0;
}

/**
 * Prevents same-carrier nested self-deadlock when an outer enhanced goal or
 * turn already occupies a bounded carrier pool (e.g. local single-slot
 * llama-systemone or single-session CLI bridge) and a nested TVD/decision
 * invocation attempts to acquire the same saturated carrier synchronously.
 *
 * When nested re-entry exceeds `capacity` (default: 1 for bounded local/CLI
 * carriers, or caller-provided pool limit), fails fast with a structured
 * `NativeEnhancedCarrierDeadlockError` so the goal pauses cleanly instead of
 * hanging indefinitely.
 */
export async function withNativeEnhancedCarrierLease<T>(
  input: {
    readonly carrierKey: string;
    readonly capacity?: number;
    readonly label?: string;
  },
  run: () => Promise<T>,
): Promise<T> {
  const { carrierKey } = input;
  const capacity =
    input.capacity !== undefined && Number.isSafeInteger(input.capacity) && input.capacity >= 1
      ? input.capacity
      : 1;
  const parentFrame = carrierStack.getStore();
  const heldByAncestor = parentFrame?.activeCarriers.get(carrierKey) ?? 0;
  const currentTotal = activeCarrierLeases.get(carrierKey) ?? 0;

  // Same async call chain re-entering an already saturated carrier would deadlock
  // waiting for its own ancestor lease to release. Fail fast instead of hanging.
  if (heldByAncestor > 0 && currentTotal >= capacity) {
    throw new NativeEnhancedCarrierDeadlockError(carrierKey, input.label);
  }

  activeCarrierLeases.set(carrierKey, currentTotal + 1);
  const nextCarriers = new Map(parentFrame?.activeCarriers ?? []);
  nextCarriers.set(carrierKey, heldByAncestor + 1);
  try {
    return await carrierStack.run({ activeCarriers: nextCarriers }, run);
  } finally {
    const remaining = (activeCarrierLeases.get(carrierKey) ?? 1) - 1;
    if (remaining <= 0) activeCarrierLeases.delete(carrierKey);
    else activeCarrierLeases.set(carrierKey, remaining);
  }
}
