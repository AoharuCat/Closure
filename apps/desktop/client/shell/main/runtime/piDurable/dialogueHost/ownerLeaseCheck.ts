import { withNativeReadonlySnapshot } from '../nativeReadonlySnapshot';
import type { OwnerFence } from '../ownerFence';
import type { BetterSqliteAdapter } from '../sqliteAdapter';

/**
 * Verifies document owner fence & lease via readonly snapshot.
 * When `renewLease` is true, throttles synchronous `owner.renew` (which performs
 * `synchronous=FULL` fsync) to fire ONLY when remaining lease time is `< 50%` of
 * `leaseDurationMs`, while preserving immediate `FenceViolationError` rejection on
 * superseded epochs and post-renew verification.
 */
export function verifyOrRenewDocumentOwnerLease(
  projectPath: string,
  owner: OwnerFence,
  adapter: BetterSqliteAdapter,
  now: () => number,
  renewLease: boolean,
): void {
  const readRemainingMs = (): number =>
    withNativeReadonlySnapshot(projectPath, (tx) => {
      owner.guard(tx);
      const lease = tx.getSync<{ lease_expires_at_ms: number }>(
        'SELECT lease_expires_at_ms FROM closure_pi_owner WHERE singleton=1',
      );
      return lease ? lease.lease_expires_at_ms - now() : -1;
    });

  let remaining = readRemainingMs();
  if (renewLease && remaining < owner.leaseDurationMs / 2) {
    owner.renew(adapter);
    remaining = readRemainingMs();
  }
  if (remaining <= 0) {
    throw new Error('native-document-owner-lease-expired');
  }
}
