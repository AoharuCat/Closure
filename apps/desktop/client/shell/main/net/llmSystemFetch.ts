import {
  REQUEST_TIMEOUT_POLICY_DEFAULTS,
  resolveRequestTimeoutBudget,
  type RequestTimeoutPolicy,
} from '@closure/shared-contracts';
import { createElectronNetRequestFetch, type ElectronNetLike } from './systemFetch';

export type CreateSystemFetchOptions =
  | { readonly idleTimeoutMs?: number }
  | { readonly resolveIdleTimeoutMs?: () => number };

async function loadElectronNet(): Promise<ElectronNetLike | null> {
  try {
    const mod = (await import('electron')) as {
      net?: ElectronNetLike;
      default?: { net?: ElectronNetLike };
    };
    const candidate = mod.net ?? mod.default?.net;
    return candidate && typeof candidate === 'object' ? candidate : null;
  } catch {
    return null;
  }
}

/**
 * Creates a system fetch backed by Electron Chromium `net` whose per-request
 * idle timeout can be fixed or resolved dynamically on each call (`0` disables).
 */
export function createSystemFetch(options: CreateSystemFetchOptions = {}): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const electronNet = await loadElectronNet();
    if (electronNet && typeof electronNet.request === 'function') {
      const idleTimeoutMs =
        'resolveIdleTimeoutMs' in options && typeof options.resolveIdleTimeoutMs === 'function'
          ? options.resolveIdleTimeoutMs()
          : 'idleTimeoutMs' in options
            ? options.idleTimeoutMs
            : undefined;
      return createElectronNetRequestFetch(electronNet, { idleTimeoutMs })(input, init);
    }
    if (electronNet && typeof electronNet.fetch === 'function') {
      const normalizedInput = input instanceof URL ? input.href : input;
      return electronNet.fetch(normalizedInput, { ...init, bypassCustomProtocolHandlers: true });
    }
    return globalThis.fetch(input, init);
  }) as typeof fetch;
}

/** Builds the global protocol-layer fetch whose idle timeout follows the current disk policy. */
export function createPolicyProtocolFetch(
  readPolicy: () => RequestTimeoutPolicy | undefined,
): typeof fetch {
  return createSystemFetch({
    resolveIdleTimeoutMs: () => {
      try {
        return resolveRequestTimeoutBudget({ policy: readPolicy() }).chunkIdleMs;
      } catch {
        return REQUEST_TIMEOUT_POLICY_DEFAULTS.standard.chunkIdleMs;
      }
    },
  });
}

export const UNBOUNDED_SYSTEM_FETCH = createSystemFetch({ idleTimeoutMs: 0 });
