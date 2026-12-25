/**
 * Tier-0 hook registry inverting `fs/projectWriteLock.ts` →
 * `runtime/piDurable/{nativeRestoreReceipt,storage}.ts`.
 * Security-critical `assertNoPendingNativeRestore` is Fail-Closed if called
 * after activation without a registered handler.
 */
export interface WriteLockNativeHooks {
  assertNoPendingNativeRestore?: (projectPath: string) => void;
  pendingClosurePiStorageOpen?: (projectPath: string) => boolean;
}

const SYM = Symbol.for('closure.writeLockNativeHooks');

function getHooks(): WriteLockNativeHooks {
  const g = globalThis as Record<symbol, unknown>;
  let hooks = g[SYM] as WriteLockNativeHooks | undefined;
  if (!hooks) {
    hooks = {};
    g[SYM] = hooks;
  }
  return hooks;
}

export function registerWriteLockNativeHooks(partial: Partial<WriteLockNativeHooks>): void {
  const hooks = getHooks();
  if (partial.assertNoPendingNativeRestore !== undefined)
    hooks.assertNoPendingNativeRestore = partial.assertNoPendingNativeRestore;
  if (partial.pendingClosurePiStorageOpen !== undefined)
    hooks.pendingClosurePiStorageOpen = partial.pendingClosurePiStorageOpen;
}

/** Fail-Closed check: throws if native restore guard is required but unregistered when strict mode is enabled. */
export function assertNoPendingNativeRestoreViaHook(
  projectPath: string,
  options?: { readonly requireRegistered?: boolean },
): void {
  const fn = getHooks().assertNoPendingNativeRestore;
  if (typeof fn !== 'function') {
    if (options?.requireRegistered) {
      throw new Error('core-port-unregistered:writeLockHooks.assertNoPendingNativeRestore');
    }
    return;
  }
  fn(projectPath);
}

export function pendingClosurePiStorageOpenViaHook(projectPath: string): boolean {
  const fn = getHooks().pendingClosurePiStorageOpen;
  if (typeof fn !== 'function') return false;
  return fn(projectPath);
}

export function resetWriteLockNativeHooksForTest(): void {
  delete (globalThis as Record<symbol, unknown>)[SYM];
}
