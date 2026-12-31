import type { ChainStreamEvent } from '@closure/desktop-agent';
import { isPlainObject } from './runBudget';

const CHAIN_RUN_SENTINEL_ID = '__chain_run__';

export interface ChainErrorSentinelSnapshotLike {
  readonly status?: string;
  readonly resumable?: boolean;
  readonly failedNodeId?: string | null;
  readonly currentNodeId?: string | null;
  readonly completedNodes?: unknown;
  readonly artifacts?: unknown;
  readonly errors?: unknown;
}

export interface ChainErrorSentinelMetadata {
  readonly resumable: boolean;
  readonly failedNodeId: string | null;
  readonly completedNodes: string[];
}

export function resolveChainErrorSentinelMetadata(
  snap: ChainErrorSentinelSnapshotLike | undefined,
  isTerminalUnrecoverable: (snapshot: unknown) => boolean,
  options?: { readonly forceUnresumable?: boolean; readonly extraError?: string },
): ChainErrorSentinelMetadata {
  const completedNodes = Array.isArray(snap?.completedNodes)
    ? snap.completedNodes.filter((id): id is string => typeof id === 'string')
    : [];
  const failedNodeId =
    typeof snap?.failedNodeId === 'string'
      ? snap.failedNodeId
      : typeof snap?.currentNodeId === 'string'
        ? snap.currentNodeId
        : null;
  const extraFatal =
    typeof options?.extraError === 'string' &&
    isTerminalUnrecoverable({
      status: 'error',
      resumable: true,
      errors: [options.extraError],
    });
  const resumable =
    options?.forceUnresumable !== true &&
    !extraFatal &&
    !isTerminalUnrecoverable(snap) &&
    (snap?.status === 'error' || snap?.status === 'aborted') &&
    snap.resumable === true &&
    Array.isArray(snap.completedNodes) &&
    isPlainObject(snap.artifacts);
  return { resumable, failedNodeId, completedNodes };
}

export function enrichChainErrorSentinelEvent<T extends { type: string; data: unknown }>(
  event: T,
  getSnapshot: () => ChainErrorSentinelSnapshotLike | undefined,
  isTerminalUnrecoverable: (snapshot: unknown) => boolean,
): T {
  if (event.type !== 'chain-node-done' || !isPlainObject(event.data)) return event;
  if (event.data.nodeId !== CHAIN_RUN_SENTINEL_ID || event.data.status !== 'error') return event;
  const existingMeta = event.data.metadata;
  if (isPlainObject(existingMeta) && typeof existingMeta.resumable === 'boolean') return event;
  const extraError = typeof event.data.error === 'string' ? event.data.error : undefined;
  const metadata = resolveChainErrorSentinelMetadata(
    getSnapshot(),
    isTerminalUnrecoverable,
    extraError ? { extraError } : undefined,
  );
  return {
    ...event,
    data: {
      ...event.data,
      metadata: isPlainObject(existingMeta) ? { ...existingMeta, ...metadata } : metadata,
    },
  };
}

export function wrapChainErrorSentinelSender(
  rawEmit: ((event: ChainStreamEvent) => void) | undefined,
  getSnapshot: () => ChainErrorSentinelSnapshotLike | undefined,
  isTerminalUnrecoverable: (snapshot: unknown) => boolean,
): ((event: ChainStreamEvent) => void) | undefined {
  if (!rawEmit) return undefined;
  return (event) => {
    rawEmit(enrichChainErrorSentinelEvent(event, getSnapshot, isTerminalUnrecoverable));
  };
}
