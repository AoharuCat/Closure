import type { EnhancedStopReason } from './types';

/** Adapter translates native budget/cancellation/technical stops without losing their meaning. */
export class EnhancedHostStopError extends Error {
  readonly reason: EnhancedStopReason;
  constructor(reason: EnhancedStopReason) {
    super(`Enhanced host stopped: ${reason.kind}`);
    this.name = 'EnhancedHostStopError';
    this.reason = Object.freeze({ ...reason });
  }
}
