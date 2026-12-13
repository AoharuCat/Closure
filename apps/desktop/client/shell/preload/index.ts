import { contextBridge, ipcRenderer } from 'electron';
import type { ClosureDesktopApi } from '@closure/shared-contracts';
import {
  IPC_CHANNEL_REGISTRY,
  PRELOAD_MAX_TOP_LEVEL_KEYS,
  PRELOAD_NAMESPACE_MEMBERS,
  PRELOAD_TOP_LEVEL_KEYS,
  assertChannelRegistered,
  type IpcRegistryEntry,
} from '@closure/shared-contracts/ipc/channelRegistry';
import { PRELOAD_CUSTOM_BINDINGS } from './customBindings';

export type {
  RunAuditRescueBridgeFn,
  RunAuditRescueOutcome,
  RunAuditRescueSinglePayload,
  RunAuditRescueTwoArgPayload,
} from './customBindings';

type EventCallback = (...args: unknown[]) => void;
type IpcEventWrapper = (_event: Electron.IpcRendererEvent, ...args: unknown[]) => void;

const deduplicatedListenerMaps = new Map<string, Map<EventCallback, IpcEventWrapper>>();

function getDeduplicatedMap(channel: string): Map<EventCallback, IpcEventWrapper> {
  let map = deduplicatedListenerMaps.get(channel);
  if (!map) {
    map = new Map<EventCallback, IpcEventWrapper>();
    deduplicatedListenerMaps.set(channel, map);
  }
  return map;
}

function bindInvoke(
  channel: string,
  omitUndefinedSingleArg?: true,
): (...args: unknown[]) => Promise<unknown> {
  assertChannelRegistered(channel);
  if (omitUndefinedSingleArg) {
    return (...args: unknown[]) =>
      args.length === 1 && args[0] === undefined
        ? ipcRenderer.invoke(channel)
        : ipcRenderer.invoke(channel, ...args);
  }
  return (...args: unknown[]) => ipcRenderer.invoke(channel, ...args);
}

function bindSend(channel: string): (...args: unknown[]) => void {
  assertChannelRegistered(channel);
  return (...args: unknown[]) => {
    ipcRenderer.send(channel, ...args);
  };
}

function bindEvent(channel: string, deduplicate?: true): (callback: EventCallback) => () => void {
  assertChannelRegistered(channel);
  if (deduplicate) {
    const map = getDeduplicatedMap(channel);
    return (callback: EventCallback) => {
      const stale = map.get(callback);
      if (stale) {
        ipcRenderer.removeListener(channel, stale);
      }
      const wrapper: IpcEventWrapper = (_event, ...args) => callback(...args);
      map.set(callback, wrapper);
      ipcRenderer.on(channel, wrapper);
      return () => {
        if (map.get(callback) === wrapper) {
          ipcRenderer.removeListener(channel, wrapper);
          map.delete(callback);
        }
      };
    };
  }
  return (callback: EventCallback) => {
    const wrapper: IpcEventWrapper = (_event, ...args) => callback(...args);
    ipcRenderer.on(channel, wrapper);
    return () => {
      ipcRenderer.removeListener(channel, wrapper);
    };
  };
}

function bindEventUnsubscribe(channel: string): (callback: EventCallback) => void {
  assertChannelRegistered(channel);
  const map = getDeduplicatedMap(channel);
  return (callback: EventCallback) => {
    const wrapper = map.get(callback);
    if (wrapper) {
      ipcRenderer.removeListener(channel, wrapper);
      map.delete(callback);
    }
  };
}

function resolveEntryBinding(entry: IpcRegistryEntry): unknown {
  if (entry.customBinding) {
    for (const channel of entry.channels) {
      assertChannelRegistered(channel);
    }
    return PRELOAD_CUSTOM_BINDINGS[entry.customBinding];
  }
  const channel = entry.channels[0];
  if (!channel) {
    throw new Error(`Registry entry "${entry.preloadPath}" requires a channel or customBinding.`);
  }
  switch (entry.transport) {
    case 'invoke':
      return bindInvoke(channel, entry.omitUndefinedSingleArg);
    case 'send':
      return bindSend(channel);
    case 'event':
      return bindEvent(channel, entry.deduplicateEvent);
    case 'event-unsubscribe':
      return bindEventUnsubscribe(channel);
    case 'local':
      throw new Error(`Local preload entry "${entry.preloadPath}" must declare a customBinding.`);
  }
}

function buildDesktopApiFromRegistry(): ClosureDesktopApi {
  const api: Record<string, Record<string, unknown>> = {};
  for (const entry of IPC_CHANNEL_REGISTRY) {
    const dot = entry.preloadPath.indexOf('.');
    if (dot === -1) {
      throw new Error(
        `Preload entry "${entry.preloadPath}" must belong to a domain namespace (<namespace>.<method>).`,
      );
    }
    const namespace = entry.preloadPath.slice(0, dot);
    const member = entry.preloadPath.slice(dot + 1);
    if (namespace !== entry.topLevelKey) {
      throw new Error(
        `Namespace mismatch on "${entry.preloadPath}": topLevelKey="${entry.topLevelKey}".`,
      );
    }
    const bucket = (api[namespace] ??= {});
    if (member in bucket) {
      throw new Error(`Duplicate preload member "${entry.preloadPath}" in channelRegistry.ts.`);
    }
    bucket[member] = resolveEntryBinding(entry);
  }
  return api as unknown as ClosureDesktopApi;
}

/**
 * Fail-closed runtime guard backed by single-source `channelRegistry.ts`:
 * refuses to expose any top-level namespace (> 25) or leaf member not explicitly
 * declared in `IPC_CHANNEL_REGISTRY`.
 */
function assertExposedSurfaceMatchesRegistry(api: Record<string, unknown>): void {
  const topKeys = Object.keys(api);
  if (topKeys.length > PRELOAD_MAX_TOP_LEVEL_KEYS) {
    throw new Error(
      `Preload top-level key budget exceeded: ${topKeys.length} > ${PRELOAD_MAX_TOP_LEVEL_KEYS}.`,
    );
  }
  const allowedTop = new Set(PRELOAD_TOP_LEVEL_KEYS);
  for (const key of topKeys) {
    if (!allowedTop.has(key)) {
      throw new Error(
        `Unregistered preload API namespace: "${key}". Register it in channelRegistry.ts first.`,
      );
    }
    const value = api[key];
    if (value === null || typeof value !== 'object') {
      throw new Error(
        `Flat top-level preload key "${key}" is forbidden; group under a domain namespace.`,
      );
    }
    const allowedMembers = PRELOAD_NAMESPACE_MEMBERS[key];
    if (!allowedMembers) {
      throw new Error(
        `Unregistered preload API namespace: "${key}". Register its members in channelRegistry.ts first.`,
      );
    }
    const memberSet = new Set(allowedMembers);
    for (const member of Object.keys(value as Record<string, unknown>)) {
      if (!memberSet.has(member)) {
        throw new Error(
          `Unregistered preload API member: "${key}.${member}". Register it in channelRegistry.ts first.`,
        );
      }
    }
  }
}

export const exposedDesktopApi: ClosureDesktopApi = buildDesktopApiFromRegistry();

assertExposedSurfaceMatchesRegistry(exposedDesktopApi as unknown as Record<string, unknown>);
contextBridge.exposeInMainWorld('closureDesktop', exposedDesktopApi);
