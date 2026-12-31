import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import type { BetterSqliteAdapter, BetterSqliteTransactionContext } from './sqliteAdapter';

/**
 * Single-instance desktop ownership default TTL (24h).
 * Eliminates fragile 60s dynamic heartbeat polling & mid-turn spurious expiry kills
 * while preserving DB CAS multi-instance conflict detection (`OwnerRejectedError`)
 * and commit-time epoch fencing (`FenceViolationError`).
 */
export const DEFAULT_SINGLE_INSTANCE_LEASE_MS = 24 * 60 * 60 * 1000;

export class OwnerRejectedError extends Error {
  constructor(
    readonly reason: 'owner-conflict',
    readonly detail: { currentOwnerId: string; leaseExpiresAtMs: number },
  ) {
    super(
      `pi-durable store owned by another live owner (${detail.currentOwnerId}) until ${detail.leaseExpiresAtMs}`,
    );
    this.name = 'OwnerRejectedError';
  }
}

export class FenceViolationError extends Error {
  constructor(
    readonly detail: {
      expectedOwnerId: string;
      expectedEpoch: number;
      actualOwnerId: string;
      actualEpoch: number;
    },
  ) {
    super(
      `pi-durable fence violated: store owner is (${detail.actualOwnerId}#${detail.actualEpoch}), expected (${detail.expectedOwnerId}#${detail.expectedEpoch})`,
    );
    this.name = 'FenceViolationError';
  }
}

export interface OwnerLease {
  readonly ownerId: string;
  readonly epoch: number;
  readonly leaseExpiresAtMs: number;
}

export interface OwnerFenceOptions {
  readonly ownerId: string;
  readonly leaseDurationMs: number;
  readonly now: () => number;
  readonly recordLateObservation?: (
    tx: BetterSqliteTransactionContext,
    fromOwnerId: string,
    note: string,
  ) => void;
  /** Optional PID liveness probe for testing; defaults to fail-closed `process.kill(pid, 0)`. */
  readonly isProcessAlive?: (pid: number) => boolean;
}

interface OwnerRow {
  owner_id: string;
  owner_epoch: number;
  lease_expires_at_ms: number;
}

const SELECT_OWNER =
  'SELECT owner_id, owner_epoch, lease_expires_at_ms FROM closure_pi_owner WHERE singleton = 1';
const OWNER_PID_UUID_RE = /:(\d+):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Extracts an embedded OS PID from process-scoped owner IDs (`<prefix>:<pid>:<uuid>`). */
export function parseOwnerPid(ownerId: string): number | undefined {
  const match = OWNER_PID_UUID_RE.exec(ownerId);
  if (!match) return undefined;
  const pid = Number.parseInt(match[1]!, 10);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
}

/** Fail-closed OS PID probe: returns `false` ONLY when `ESRCH` proves the process is dead. */
export function isOwnerProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code !== 'ESRCH';
  }
}

function isStaleDeadProcessOwner(ownerId: string, probe: (pid: number) => boolean): boolean {
  const pid = parseOwnerPid(ownerId);
  if (pid === undefined) return false;
  return !probe(pid);
}

/** Lightweight in-process registry of currently held single-instance owners. */
const inProcessOwners = new Map<string, number>();

export function hasInProcessOwner(ownerId: string): boolean {
  return inProcessOwners.has(ownerId);
}

/** Lightweight project-scoped single-instance ownership serializer backed by `withProjectLock`. */
export function withSingleInstanceOwnerLock<T>(
  projectPath: string,
  fn: () => Promise<T> | T,
): Promise<T> {
  return withProjectLock(projectPath, async () => await fn());
}

export class OwnerFence {
  private constructor(
    readonly lease: OwnerLease,
    private readonly options: OwnerFenceOptions,
  ) {}

  get leaseDurationMs(): number {
    return this.options.leaseDurationMs;
  }

  /** DB CAS acquire: first claim -> epoch 1; same owner -> extend; expired foreign -> epoch+1 takeover; active foreign -> OwnerRejectedError. */
  static acquire(adapter: BetterSqliteAdapter, options: OwnerFenceOptions): OwnerFence {
    return adapter.transactionSync((tx) => {
      const now = options.now();
      const existing = tx.getSync<OwnerRow>(SELECT_OWNER);
      let lease: OwnerLease;
      if (existing === undefined) {
        lease = {
          ownerId: options.ownerId,
          epoch: 1,
          leaseExpiresAtMs: now + options.leaseDurationMs,
        };
        tx.runSync(
          'INSERT INTO closure_pi_owner (singleton, owner_id, owner_epoch, acquired_at_ms, lease_expires_at_ms) VALUES (1, ?, ?, ?, ?)',
          lease.ownerId,
          lease.epoch,
          now,
          lease.leaseExpiresAtMs,
        );
      } else if (existing.owner_id === options.ownerId) {
        lease = {
          ownerId: options.ownerId,
          epoch: Number(existing.owner_epoch),
          leaseExpiresAtMs: now + options.leaseDurationMs,
        };
        tx.runSync(
          'UPDATE closure_pi_owner SET lease_expires_at_ms = ? WHERE singleton = 1',
          lease.leaseExpiresAtMs,
        );
      } else if (
        Number(existing.lease_expires_at_ms) <= now ||
        isStaleDeadProcessOwner(existing.owner_id, options.isProcessAlive ?? isOwnerProcessAlive)
      ) {
        lease = {
          ownerId: options.ownerId,
          epoch: Number(existing.owner_epoch) + 1,
          leaseExpiresAtMs: now + options.leaseDurationMs,
        };
        tx.runSync(
          'UPDATE closure_pi_owner SET owner_id = ?, owner_epoch = ?, acquired_at_ms = ?, lease_expires_at_ms = ? WHERE singleton = 1',
          lease.ownerId,
          lease.epoch,
          now,
          lease.leaseExpiresAtMs,
        );
      } else {
        throw new OwnerRejectedError('owner-conflict', {
          currentOwnerId: existing.owner_id,
          leaseExpiresAtMs: Number(existing.lease_expires_at_ms),
        });
      }
      inProcessOwners.set(lease.ownerId, lease.epoch);
      return new OwnerFence(lease, options);
    });
  }

  /** Commit-time fence guard: verifies owner/epoch before COMMIT; rolls back atomically on mismatch. */
  guard(tx: BetterSqliteTransactionContext): void {
    const row = tx.getSync<OwnerRow>(SELECT_OWNER);
    if (
      row === undefined ||
      row.owner_id !== this.lease.ownerId ||
      Number(row.owner_epoch) !== this.lease.epoch
    ) {
      throw new FenceViolationError({
        expectedOwnerId: this.lease.ownerId,
        expectedEpoch: this.lease.epoch,
        actualOwnerId: row?.owner_id ?? '(none)',
        actualEpoch: row === undefined ? -1 : Number(row.owner_epoch),
      });
    }
  }

  /** Records late observation from a superseded owner with provenance (grants no lease). */
  registerLateObservation(
    adapter: BetterSqliteAdapter,
    fromOwnerId: string,
    note: string,
  ): boolean {
    try {
      adapter.transactionSync((tx) => {
        const row = tx.getSync<OwnerRow>(SELECT_OWNER);
        if (
          row !== undefined &&
          row.owner_id === fromOwnerId &&
          fromOwnerId !== this.lease.ownerId
        ) {
          this.options.recordLateObservation?.(tx, fromOwnerId, note);
          return;
        }
        if (row !== undefined && row.owner_id !== this.lease.ownerId) return;
        this.options.recordLateObservation?.(tx, fromOwnerId, note);
      });
      return true;
    } catch {
      return false;
    }
  }

  /** Clean-close CAS: retires epoch & expires lease so another instance can acquire immediately. */
  relinquish(tx: BetterSqliteTransactionContext): boolean {
    const changed =
      tx.runSync(
        'UPDATE closure_pi_owner SET owner_epoch = owner_epoch + 1, lease_expires_at_ms = 0 WHERE singleton = 1 AND owner_id = ? AND owner_epoch = ?',
        this.lease.ownerId,
        this.lease.epoch,
      ).changes === 1;
    if (changed && inProcessOwners.get(this.lease.ownerId) === this.lease.epoch) {
      inProcessOwners.delete(this.lease.ownerId);
    }
    return changed;
  }

  /** On-demand ownership extension (no background polling loop needed). */
  renew(adapter: BetterSqliteAdapter): void {
    adapter.transactionSync((tx) => {
      tx.runSync(
        'UPDATE closure_pi_owner SET lease_expires_at_ms = ? WHERE singleton = 1 AND owner_id = ? AND owner_epoch = ?',
        this.options.now() + this.options.leaseDurationMs,
        this.lease.ownerId,
        this.lease.epoch,
      );
    });
  }

  /** Queued on-demand ownership extension safe under concurrent async SQLite transactions. */
  async renewQueued(adapter: BetterSqliteAdapter): Promise<void> {
    await adapter.transactionSyncQueued((tx) => {
      tx.runSync(
        'UPDATE closure_pi_owner SET lease_expires_at_ms = ? WHERE singleton = 1 AND owner_id = ? AND owner_epoch = ?',
        this.options.now() + this.options.leaseDurationMs,
        this.lease.ownerId,
        this.lease.epoch,
      );
    });
  }
}
