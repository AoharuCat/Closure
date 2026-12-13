import { useEffect, useMemo, useRef, useState } from 'react';
import {
  isCliProtocol,
  type ApiKeyEntry,
  type CliDiscoveryInput,
  type CliDiscoveryResult,
  type CliProtocol,
} from '@closure/shared-contracts';
import { discoverCliProvider, getCliDiscoveryBridgeRef } from '../../shared/api/cliBridge';

export type CliModelDiscoveries = Readonly<Record<string, CliDiscoveryResult | undefined>>;
type Snapshot = { signature: string; result: CliDiscoveryResult };
type CachedDiscovery = { protocol: CliProtocol; result: CliDiscoveryResult; expiresAt: number };
type InvalidationEvent = { target?: string; forceRefresh: boolean };

const CLI_DISCOVERY_CACHE_TTL_MS = 90_000;
const fallbackDiscoveryCache = new Map<string, CachedDiscovery>();
const bridgeDiscoveryCaches = new WeakMap<object, Map<string, CachedDiscovery>>();
const connectionSignaturesById = new Map<string, { protocol: CliProtocol; signature: string }>();
const invalidationListeners = new Set<(event: InvalidationEvent) => void>();

function getActiveDiscoveryCache(): Map<string, CachedDiscovery> {
  const bridgeRef = getCliDiscoveryBridgeRef();
  if (!bridgeRef) return fallbackDiscoveryCache;
  let cache = bridgeDiscoveryCaches.get(bridgeRef);
  if (!cache) {
    cache = new Map<string, CachedDiscovery>();
    bridgeDiscoveryCaches.set(bridgeRef, cache);
  }
  return cache;
}

export function invalidateCliDiscoverySnapshotCache(
  providerId?: string,
  options?: { forceRefresh?: boolean },
): void {
  const forceRefresh = options?.forceRefresh ?? true;
  const discoveryCache = getActiveDiscoveryCache();
  if (!providerId) {
    discoveryCache.clear();
  } else if (isCliProtocol(providerId)) {
    for (const [sig, entry] of discoveryCache) {
      if (entry.protocol === providerId) discoveryCache.delete(sig);
    }
  } else {
    const tracked = connectionSignaturesById.get(providerId);
    if (tracked) {
      discoveryCache.delete(tracked.signature);
    } else {
      discoveryCache.clear();
    }
  }
  const event: InvalidationEvent = { target: providerId, forceRefresh };
  for (const listener of invalidationListeners) {
    listener(event);
  }
}

export function __resetCliDiscoveryCacheForTest(): void {
  fallbackDiscoveryCache.clear();
  getActiveDiscoveryCache().clear();
  connectionSignaturesById.clear();
  invalidationListeners.clear();
}

function getFreshCachedDiscovery(inputSignature: string): CliDiscoveryResult | undefined {
  const discoveryCache = getActiveDiscoveryCache();
  const entry = discoveryCache.get(inputSignature);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    discoveryCache.delete(inputSignature);
    return undefined;
  }
  return entry.result;
}

function buildInitialSnapshots(
  connections: readonly { id: string; inputSignature: string }[],
): Record<string, Snapshot> {
  const out: Record<string, Snapshot> = {};
  for (const conn of connections) {
    const cached = getFreshCachedDiscovery(conn.inputSignature);
    if (cached) {
      out[conn.id] = { signature: conn.inputSignature, result: cached };
    }
  }
  return out;
}

/** Connection-scoped read snapshots only; capabilities never grant login or execution authority. */
export function useCliModelDiscovery(keys: readonly ApiKeyEntry[]): CliModelDiscoveries {
  const connections = useMemo(
    () =>
      keys.flatMap((key) => {
        if (!isCliProtocol(key.protocol) || key.protocol === 'codex-cli') return [];
        const input: CliDiscoveryInput = {
          protocol: key.protocol,
          executable: key.cliExecutable,
          ...(key.cliConfigRef ? { configRef: key.cliConfigRef } : {}),
        };
        return [{ id: key.id, input, inputSignature: JSON.stringify(input) }];
      }),
    [keys],
  );
  const signature = useMemo(
    () => connections.map((c) => `${c.id}:${c.inputSignature}`).join('|'),
    [connections],
  );
  const [snapshots, setSnapshots] = useState<Record<string, Snapshot>>(() =>
    buildInitialSnapshots(connections),
  );
  const [invalidationState, setInvalidationState] = useState<{
    nonce: number;
    target?: string;
    forceRefresh: boolean;
  }>({ nonce: 0, forceRefresh: false });
  const lastProcessedNonceRef = useRef(0);
  const requestVersion = useRef(0);

  useEffect(() => {
    const listener = (event: InvalidationEvent) => {
      setInvalidationState((prev) => ({
        nonce: prev.nonce + 1,
        target: event.target,
        forceRefresh: event.forceRefresh,
      }));
    };
    invalidationListeners.add(listener);
    return () => {
      invalidationListeners.delete(listener);
    };
  }, []);

  useEffect(() => {
    const version = ++requestVersion.current;
    const isInvalidation = invalidationState.nonce !== lastProcessedNonceRef.current;
    lastProcessedNonceRef.current = invalidationState.nonce;
    const forceRefreshTarget = isInvalidation && invalidationState.forceRefresh;
    const matchesInvalidation = (conn: { id: string; input: CliDiscoveryInput }) =>
      isInvalidation &&
      (!invalidationState.target ||
        invalidationState.target === conn.id ||
        invalidationState.target === conn.input.protocol);

    for (const conn of connections) {
      connectionSignaturesById.set(conn.id, {
        protocol: conn.input.protocol,
        signature: conn.inputSignature,
      });
    }

    const initial = buildInitialSnapshots(connections);
    setSnapshots((prev) => {
      const merged: Record<string, Snapshot> = { ...initial };
      for (const conn of connections) {
        if (matchesInvalidation(conn)) continue;
        if (!merged[conn.id] && prev[conn.id]?.signature === conn.inputSignature) {
          merged[conn.id] = prev[conn.id]!;
        }
      }
      return merged;
    });

    for (const conn of connections) {
      const { id, input, inputSignature } = conn;
      const shouldForce = forceRefreshTarget && matchesInvalidation(conn);
      if (!shouldForce && getFreshCachedDiscovery(inputSignature)) continue;
      void discoverCliProvider(shouldForce ? { ...input, forceRefresh: true } : input)
        .then((result) => {
          if (requestVersion.current !== version) return;
          getActiveDiscoveryCache().set(inputSignature, {
            protocol: input.protocol,
            result,
            expiresAt: Date.now() + CLI_DISCOVERY_CACHE_TTL_MS,
          });
          setSnapshots((previous) => ({
            ...previous,
            [id]: { signature: inputSignature, result },
          }));
        })
        .catch(() => {
          // Unknown capabilities keep explicit controls unavailable; host errors remain authoritative.
        });
    }
    return () => {
      requestVersion.current += 1;
    };
  }, [connections, signature, invalidationState]);

  return useMemo<CliModelDiscoveries>(
    () =>
      Object.fromEntries(
        connections.map(({ id, inputSignature }) => [
          id,
          snapshots[id]?.signature === inputSignature ? snapshots[id]?.result : undefined,
        ]),
      ),
    [connections, snapshots],
  );
}
