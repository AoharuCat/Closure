/**
 * Strictly typed lazy IPC bridge helpers & namespace proxy over `window.closureDesktop`.
 * Resolves `window.closureDesktop` lazily at call time so tests swapping bridges in `beforeEach` observe every change.
 */
import type { ClosureDesktopApi } from '@closure/shared-contracts';

export type DesktopNamespace = keyof ClosureDesktopApi;

export type DesktopMethodKey<NS extends DesktopNamespace> = {
  [K in keyof ClosureDesktopApi[NS]]: NonNullable<ClosureDesktopApi[NS][K]> extends (
    ...args: never[]
  ) => unknown
    ? K
    : never;
}[keyof ClosureDesktopApi[NS]];

export type DesktopMethod<NS extends DesktopNamespace, M extends DesktopMethodKey<NS>> =
  NonNullable<ClosureDesktopApi[NS][M]> extends (...args: infer A) => infer R
    ? (...args: A) => R
    : never;

export type DesktopSafeResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly error: string; readonly unavailable?: boolean };

export const toDesktopErrorMessage = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);
export const getDesktopBridge = (): ClosureDesktopApi | undefined =>
  typeof window !== 'undefined' ? window.closureDesktop : undefined;
export const getDesktopNamespace = <NS extends DesktopNamespace>(
  ns: NS,
): Partial<ClosureDesktopApi[NS]> | undefined =>
  getDesktopBridge()?.[ns] as Partial<ClosureDesktopApi[NS]> | undefined;
export const hasDesktopMethod = <NS extends DesktopNamespace, M extends DesktopMethodKey<NS>>(
  ns: NS,
  method: M,
): boolean => typeof getDesktopNamespace(ns)?.[method] === 'function';

function getMethod<NS extends DesktopNamespace, M extends DesktopMethodKey<NS>>(
  ns: NS,
  method: M,
): { bridge: Partial<ClosureDesktopApi[NS]>; fn: DesktopMethod<NS, M> } | undefined {
  const bridge = getDesktopNamespace(ns);
  const fn = bridge?.[method];
  return bridge && typeof fn === 'function'
    ? { bridge, fn: fn as DesktopMethod<NS, M> }
    : undefined;
}

export function callDesktop<NS extends DesktopNamespace, M extends DesktopMethodKey<NS>>(
  ns: NS,
  method: M,
  ...args: Parameters<DesktopMethod<NS, M>>
): ReturnType<DesktopMethod<NS, M>> {
  const bound = getMethod(ns, method);
  if (!bound) throw new Error(`desktop ${String(ns)} bridge unavailable`);
  return bound.fn.apply(bound.bridge, args) as ReturnType<DesktopMethod<NS, M>>;
}

export function callDesktopOptional<NS extends DesktopNamespace, M extends DesktopMethodKey<NS>>(
  ns: NS,
  method: M,
  ...args: Parameters<DesktopMethod<NS, M>>
): ReturnType<DesktopMethod<NS, M>> | undefined {
  const bound = getMethod(ns, method);
  return bound
    ? (bound.fn.apply(bound.bridge, args) as ReturnType<DesktopMethod<NS, M>>)
    : undefined;
}

export async function callDesktopFallback<
  NS extends DesktopNamespace,
  M extends DesktopMethodKey<NS>,
  F = Awaited<ReturnType<DesktopMethod<NS, M>>>,
>(
  ns: NS,
  method: M,
  fallback: F | ((err: unknown, unavailable: boolean) => F),
  ...args: Parameters<DesktopMethod<NS, M>>
): Promise<Awaited<ReturnType<DesktopMethod<NS, M>>> | F> {
  const bound = getMethod(ns, method);
  const resolve = (err: unknown, unavailable: boolean): F =>
    typeof fallback === 'function'
      ? (fallback as (e: unknown, u: boolean) => F)(err, unavailable)
      : fallback;
  if (!bound) return resolve(undefined, true);
  try {
    return (await bound.fn.apply(bound.bridge, args)) as Awaited<ReturnType<DesktopMethod<NS, M>>>;
  } catch (err) {
    return resolve(err, false);
  }
}

export async function callDesktopResult<
  NS extends DesktopNamespace,
  M extends DesktopMethodKey<NS>,
>(
  ns: NS,
  method: M,
  unavailableError: string,
  ...args: Parameters<DesktopMethod<NS, M>>
): Promise<DesktopSafeResult<Awaited<ReturnType<DesktopMethod<NS, M>>>>> {
  const bound = getMethod(ns, method);
  if (!bound) return { ok: false, error: unavailableError, unavailable: true };
  try {
    return {
      ok: true,
      data: (await bound.fn.apply(bound.bridge, args)) as Awaited<ReturnType<DesktopMethod<NS, M>>>,
    };
  } catch (err) {
    return { ok: false, error: toDesktopErrorMessage(err) };
  }
}

export function subscribeDesktopEvent<NS extends DesktopNamespace, M extends DesktopMethodKey<NS>>(
  ns: NS,
  method: M,
  ...args: Parameters<DesktopMethod<NS, M>>
): () => void {
  const bound = getMethod(ns, method);
  if (!bound) return () => {};
  const unsub = bound.fn.apply(bound.bridge, args);
  return typeof unsub === 'function' ? (unsub as () => void) : () => {};
}

export function bindDesktop<NS extends DesktopNamespace, M extends DesktopMethodKey<NS>>(
  ns: NS,
  method: M,
  unavailableMessage?: string,
): DesktopMethod<NS, M> {
  return ((...args: Parameters<DesktopMethod<NS, M>>) => {
    const bound = getMethod(ns, method);
    if (!bound) throw new Error(unavailableMessage ?? `desktop ${String(ns)} bridge unavailable`);
    return bound.fn.apply(bound.bridge, args);
  }) as DesktopMethod<NS, M>;
}

export function bindDesktopOptional<NS extends DesktopNamespace, M extends DesktopMethodKey<NS>>(
  ns: NS,
  method: M,
): (...args: Parameters<DesktopMethod<NS, M>>) => ReturnType<DesktopMethod<NS, M>> | undefined {
  return (...args) => callDesktopOptional(ns, method, ...args);
}

export function createDesktopNamespaceProxy<NS extends DesktopNamespace>(
  ns: NS,
  unavailableMessage?: string,
): ClosureDesktopApi[NS] {
  return new Proxy({} as ClosureDesktopApi[NS], {
    get(_target, prop) {
      if (typeof prop !== 'string' || prop === 'then') return undefined;
      return (...args: unknown[]) => {
        const bridge = getDesktopNamespace(ns) as Record<string, unknown> | undefined;
        const fn = bridge?.[prop];
        if (typeof fn !== 'function')
          throw new Error(unavailableMessage ?? `desktop ${String(ns)}.${prop} bridge unavailable`);
        return fn.apply(bridge, args);
      };
    },
  });
}
