/**
 * Monotonic versioned idempotent handoff gate (100% clean-room TS).
 *
 * Prevents duplicate or stale stream/turn handoffs (e.g. concurrent timeout vs completion,
 * abort vs late fallback, or double-emitted terminal frames):
 * - Every `begin()` strictly increments the monotonic version, immediately superseding
 *   all earlier tickets.
 * - Each version can be committed AT MOST ONCE (`already-committed` on duplicate attempts).
 * - Stale versions are deterministically rejected (`stale-version` / `superseded`).
 */

export type HandoffRejectReason = 'stale-version' | 'already-committed' | 'superseded';

export type HandoffDecision<TValue> =
  | { readonly accepted: true; readonly version: number; readonly value: TValue }
  | {
      readonly accepted: false;
      readonly reason: HandoffRejectReason;
      readonly attemptedVersion: number;
      readonly currentVersion: number;
    };

export interface HandoffTicket<TValue> {
  readonly version: number;
  /** True only while this ticket is the active version and has not yet been committed. */
  isActive(): boolean;
  /** Attempt an idempotent commit for this ticket's version. */
  tryCommit(value: TValue): HandoffDecision<TValue>;
  /**
   * Run `effect` strictly once if and only if this ticket is still active;
   * returns the handoff decision without invoking `effect` if stale or already committed.
   */
  commitWith(effect: () => TValue): HandoffDecision<TValue>;
}

export interface HandoffGateSnapshot {
  readonly version: number;
  readonly committedVersion: number | null;
  readonly hasActivePending: boolean;
}

export interface HandoffGate<TValue = void> {
  /** Current monotonic version counter (starts at 0 before first `begin()`). */
  readonly version: number;
  /** Opens a new monotonic handoff generation, superseding all previous tickets. */
  begin(): HandoffTicket<TValue>;
  /** Directly attempts an idempotent handoff against a specific version. */
  tryHandoff(version: number, value: TValue): HandoffDecision<TValue>;
  /** Supersedes any in-flight ticket without committing a value. Returns the new version. */
  invalidate(): number;
  /** Returns an immutable point-in-time snapshot of gate state. */
  snapshot(): HandoffGateSnapshot;
}

export function createHandoffGate<TValue = void>(initialVersion = 0): HandoffGate<TValue> {
  let currentVersion =
    Number.isSafeInteger(initialVersion) && initialVersion >= 0 ? initialVersion : 0;
  let committedVersion: number | null = null;
  const committedVersions = new Set<number>();

  const tryHandoff = (version: number, value: TValue): HandoffDecision<TValue> => {
    if (!Number.isSafeInteger(version) || version <= 0) {
      return {
        accepted: false,
        reason: 'stale-version',
        attemptedVersion: version,
        currentVersion,
      };
    }
    if (committedVersions.has(version)) {
      return {
        accepted: false,
        reason: 'already-committed',
        attemptedVersion: version,
        currentVersion,
      };
    }
    if (version < currentVersion) {
      return {
        accepted: false,
        reason: 'superseded',
        attemptedVersion: version,
        currentVersion,
      };
    }
    if (version > currentVersion) {
      return {
        accepted: false,
        reason: 'stale-version',
        attemptedVersion: version,
        currentVersion,
      };
    }
    committedVersion = version;
    committedVersions.add(version);
    return {
      accepted: true,
      version,
      value,
    };
  };

  return {
    get version() {
      return currentVersion;
    },
    begin(): HandoffTicket<TValue> {
      currentVersion += 1;
      const ticketVersion = currentVersion;
      return {
        version: ticketVersion,
        isActive() {
          return ticketVersion === currentVersion && !committedVersions.has(ticketVersion);
        },
        tryCommit(value: TValue) {
          return tryHandoff(ticketVersion, value);
        },
        commitWith(effect: () => TValue) {
          if (committedVersions.has(ticketVersion)) {
            return {
              accepted: false,
              reason: 'already-committed',
              attemptedVersion: ticketVersion,
              currentVersion,
            };
          }
          if (ticketVersion !== currentVersion) {
            return {
              accepted: false,
              reason: 'superseded',
              attemptedVersion: ticketVersion,
              currentVersion,
            };
          }
          // Reserve before executing effect so re-entrant calls cannot double-commit.
          committedVersion = ticketVersion;
          committedVersions.add(ticketVersion);
          const value = effect();
          return {
            accepted: true,
            version: ticketVersion,
            value,
          };
        },
      };
    },
    tryHandoff,
    invalidate(): number {
      currentVersion += 1;
      return currentVersion;
    },
    snapshot(): HandoffGateSnapshot {
      return Object.freeze({
        version: currentVersion,
        committedVersion,
        hasActivePending: currentVersion > 0 && committedVersion !== currentVersion,
      });
    },
  };
}
