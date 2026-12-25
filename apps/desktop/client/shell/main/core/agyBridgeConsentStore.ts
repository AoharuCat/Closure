/**
 * Tier-0 singleton slot for the production `AgyBridgeConsentStore`.
 * Extracted from `ipc/agyBridge.ts` so `runtime/cliBridge/consent.ts` has zero
 * upward imports on `ipc/`.
 */
import type { AgyBridgeConsentValue } from '@closure/shared-contracts';

export interface AgyBridgeConsentStoreLike {
  read(): AgyBridgeConsentValue | undefined;
  set(consent: AgyBridgeConsentValue): void;
  clear(): void;
  filePath(): string;
}

const STORE_SYM = Symbol.for('closure.agyBridgeConsentStore');
const FACTORY_SYM = Symbol.for('closure.agyBridgeConsentStoreFactory');

export function setProductionAgyBridgeConsentStore(
  store: AgyBridgeConsentStoreLike | undefined,
): void {
  (globalThis as Record<symbol, unknown>)[STORE_SYM] = store;
}

export function registerAgyBridgeConsentStoreFactory(
  factory: (() => AgyBridgeConsentStoreLike) | null,
): void {
  (globalThis as Record<symbol, unknown>)[FACTORY_SYM] = factory;
}

/** Returns the production consent store, lazily initializing via registered factory if present. */
export function getProductionAgyBridgeConsentStore(): AgyBridgeConsentStoreLike {
  const g = globalThis as Record<symbol, unknown>;
  let store = g[STORE_SYM] as AgyBridgeConsentStoreLike | undefined;
  if (store === undefined) {
    const factory = g[FACTORY_SYM] as (() => AgyBridgeConsentStoreLike) | null | undefined;
    if (typeof factory !== 'function') {
      throw new Error('core-port-unregistered:agyBridgeConsentStore');
    }
    store = factory();
    g[STORE_SYM] = store;
  }
  return store;
}
