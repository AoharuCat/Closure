/**
 * Tier-0 Cross-Host UI Notification Port (`NotifyUiPort`) — ZERO Electron imports.
 *
 * Unifies renderer broadcast delivery for `tool:event`, `material:changed`, `world:changed`,
 * and domain push events without importing Electron `BrowserWindow`:
 * - Desktop Electron registers a `BrowserWindow.getAllWindows()` broadcaster (with optional
 *   per-window active-project scope filtering).
 * - BS Mode 2 headless server registers a WebSocket / SSE push hub.
 *
 * Best-effort contract: emission NEVER throws even when transport delivery fails or no
 * interactive UI client is attached.
 */

export interface NotifyUiScopeFilter {
  readonly scope?: 'global' | 'project';
  readonly projectId?: string;
  readonly projectPath?: string;
}

export interface NotifyUiDeliveryResult {
  readonly sent: number;
  readonly failed: number;
}

export interface NotifyUiEnvelope {
  readonly channel: string;
  readonly payload: unknown;
  readonly filter?: NotifyUiScopeFilter;
}

export interface NotifyUiPort {
  /** Broadcasts an event payload on `channel` to all matching UI targets. */
  broadcast(
    channel: string,
    payload: unknown,
    filter?: NotifyUiScopeFilter,
  ): NotifyUiDeliveryResult;
}

export type NotifyUiEventListener = (envelope: NotifyUiEnvelope) => void;

interface NotifyUiStore {
  port?: NotifyUiPort;
  readonly listeners: Set<NotifyUiEventListener>;
}

const SYM = Symbol.for('closure.notifyUiPort');

function getStore(): NotifyUiStore {
  const g = globalThis as Record<symbol, unknown>;
  let store = g[SYM] as NotifyUiStore | undefined;
  if (!store) {
    store = { listeners: new Set<NotifyUiEventListener>() };
    g[SYM] = store;
  }
  return store;
}

/** Registers the active host transport (Electron BrowserWindow broadcaster or BS Mode 2 WS/SSE hub). */
export function registerNotifyUiPort(port: NotifyUiPort | null): void {
  const store = getStore();
  if (port === null) {
    delete store.port;
  } else {
    store.port = port;
  }
}

export function getNotifyUiPort(): NotifyUiPort | undefined {
  return getStore().port;
}

/**
 * Subscribes an in-process listener (e.g. SSE stream bridge, telemetry observer, or unit test)
 * to every emitted UI notification regardless of whether a desktop window is attached.
 */
export function subscribeNotifyUiEvents(listener: NotifyUiEventListener): () => void {
  const store = getStore();
  store.listeners.add(listener);
  return () => {
    store.listeners.delete(listener);
  };
}

/**
 * Emits a notification on `channel` to all in-process subscribers and the registered `NotifyUiPort`.
 * Best-effort: swallows individual subscriber/transport errors so business writes never abort.
 */
export function emitUiNotification(
  channel: string,
  payload: unknown,
  filter?: NotifyUiScopeFilter,
): NotifyUiDeliveryResult {
  const store = getStore();
  let sent = 0;
  let failed = 0;

  const envelope: NotifyUiEnvelope = {
    channel,
    payload,
    ...(filter ? { filter } : {}),
  };

  for (const listener of [...store.listeners]) {
    try {
      listener(envelope);
      sent += 1;
    } catch {
      failed += 1;
    }
  }

  if (store.port) {
    try {
      const transportRes = store.port.broadcast(channel, payload, filter);
      sent += Math.max(0, transportRes.sent);
      failed += Math.max(0, transportRes.failed);
    } catch {
      failed += 1;
    }
  }

  return { sent, failed };
}

/** Convenience helper creating a headless SSE/WebSocket fan-out `NotifyUiPort`. */
export function createHeadlessNotifyUiPort(
  publish: (envelope: NotifyUiEnvelope) => number | void,
): NotifyUiPort {
  return {
    broadcast(channel, payload, filter): NotifyUiDeliveryResult {
      try {
        const count = publish({ channel, payload, ...(filter ? { filter } : {}) });
        return { sent: typeof count === 'number' && count >= 0 ? count : 1, failed: 0 };
      } catch {
        return { sent: 0, failed: 1 };
      }
    },
  };
}

export function resetNotifyUiPortForTest(): void {
  delete (globalThis as Record<symbol, unknown>)[SYM];
}
