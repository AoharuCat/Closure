import { AsyncLocalStorage } from 'node:async_hooks';
import { getUnifiedKeepAliveDispatcher } from '@closure/model-protocols';
import { systemFetch as defaultSystemFetch } from '@closure/shell-core/net/systemFetch';
import { createSystemFetch } from '@closure/shell-core/net/llmSystemFetch';

const authProxyIdleTimeoutStore = new AsyncLocalStorage<number>();

/** Runs an async callback with an explicit `systemFetch` idle timeout (`0` disables). */
export function runWithAuthProxyIdleTimeout<T>(
  idleTimeoutMs: number,
  fn: () => Promise<T>,
): Promise<T> {
  return authProxyIdleTimeoutStore.run(idleTimeoutMs, fn);
}

export function resolveAuthProxySystemFetch(): typeof globalThis.fetch {
  const idleTimeoutMs = authProxyIdleTimeoutStore.getStore();
  return idleTimeoutMs !== undefined ? createSystemFetch({ idleTimeoutMs }) : defaultSystemFetch;
}

/**
 * Ensures direct Node `globalThis.fetch` calls scoped by `runWithAuthProxyIdleTimeout`
 * do not inherit undici's default 300s `headersTimeout` / `bodyTimeout`.
 */
export function withAuthProxyDirectInit(init: RequestInit): RequestInit {
  if (
    authProxyIdleTimeoutStore.getStore() === undefined ||
    (init as { dispatcher?: unknown }).dispatcher !== undefined
  ) {
    return init;
  }
  return {
    ...init,
    dispatcher: getUnifiedKeepAliveDispatcher(false),
  } as RequestInit;
}

export function splitNoProxy(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[\s,]+/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && !/[\0\r\n]/.test(entry));
}
