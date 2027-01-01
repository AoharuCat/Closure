/**
 * Supplementary Layer-6 domain-port registrations for Vitest `integration` / `heavy` suites.
 * Split out of `registerShellDomainPorts.ts` to keep both helper modules compact (`<= 500L`).
 * Zero top-level `'electron'` or `main/*` imports; guards partial mocks & Vitest 5 proxy reads.
 */

import { createHash } from 'node:crypto';
import {
  getResearchSessionViaPort,
  type HostElectronSessionProxyLike,
} from '@closure/shell-core/core/hostNetPort';
import type { L3TavernCompatPort } from '@closure/shell-core/core/l3RuntimePorts';
import {
  getL4MediaPorts,
  registerL4MediaPorts,
  type L4MediaPorts,
} from '@closure/shell-core/core/l4MediaPorts';
import {
  getL5CreativePorts,
  registerL5CreativePorts,
  type L5CreativePorts,
} from '@closure/shell-core/core/l5CreativePorts';

export type AnyMod = Record<string, unknown>;
export type Loader = () => Promise<unknown>;

export async function safeImport(loader: Loader): Promise<AnyMod | null> {
  try {
    const mod = await loader();
    return mod && typeof mod === 'object' ? (mod as AnyMod) : null;
  } catch {
    return null;
  }
}

export function safeExport<T = unknown>(
  mod: AnyMod | null | undefined,
  key: string,
): T | undefined {
  if (!mod) return undefined;
  try {
    return Object.prototype.hasOwnProperty.call(mod, key) ? (mod[key] as T) : undefined;
  } catch {
    return undefined;
  }
}

export function safeFn<T extends (...args: never[]) => unknown>(
  mod: AnyMod | null | undefined,
  key: string,
): T | undefined {
  const val = safeExport(mod, key);
  return typeof val === 'function' ? (val as T) : undefined;
}

const sessionIdentityLabels = new WeakMap<object, string>();
let nextSessionIdentitySeq = 0;

function fallbackSessionIdentityLabel(sessionObj: object): string {
  let label = sessionIdentityLabels.get(sessionObj);
  if (label === undefined) {
    nextSessionIdentitySeq += 1;
    label = `session-${nextSessionIdentitySeq}`;
    sessionIdentityLabels.set(sessionObj, label);
  }
  return label;
}

function readElectronExport(mod: AnyMod | null, key: string): unknown {
  const direct = safeExport(mod, key);
  if (direct !== undefined) return direct;
  const def = safeExport<AnyMod>(mod, 'default');
  return def && typeof def === 'object' ? safeExport(def, key) : undefined;
}

/**
 * Builds the lazy `L3TavernCompatPort` bridge with safe pass-through fallbacks when
 * partial module mocks (e.g. `@closure/storage-engine/db`) prevent loading the carrier.
 */
export function createTavernCompatPortBridge(): L3TavernCompatPort {
  return {
    executeWithTavernCompatIfArmed: async (input) => {
      const fn = safeFn<NonNullable<L3TavernCompatPort['executeWithTavernCompatIfArmed']>>(
        await safeImport(
          () => import('@closure/creative-domains/runtime/tavernCompat/carrier/index'),
        ),
        'executeWithTavernCompatIfArmed',
      );
      return fn ? fn(input) : input.runDirect(input.request);
    },
    executeManagedCliTurnWithTavern: async (params) => {
      const fn = safeFn<NonNullable<L3TavernCompatPort['executeManagedCliTurnWithTavern']>>(
        await safeImport(
          () =>
            import('@closure/creative-domains/runtime/tavernCompat/carrier/cliTavernL1L2Bridge'),
        ),
        'executeManagedCliTurnWithTavern',
      );
      return fn ? fn(params) : params.adapter.runTurn(params.baseInput, params.buildCallbacks());
    },
    createRefusalInterceptedError: (message, decision, cause) =>
      Object.assign(new Error(message, cause !== undefined ? { cause } : undefined), {
        name: 'TavernRefusalInterceptedError',
        decision,
      }),
  };
}

let cachedDepictionExposurePort: unknown = null;

/**
 * Wires missing L4 research session ports, L5 `createTavernSandboxView`, and the
 * `depictionExposurePort` implementation without overwriting test-installed mocks.
 */
export function wireExtraShellDomainPorts(
  syms: { readonly l4: symbol; readonly l5: symbol },
  trackTop: (sym: symbol, key: string) => void,
  tasks: Array<Promise<void>>,
): void {
  const l4 = getL4MediaPorts();
  if (!l4.resolveResearchSessionContextToken) {
    registerL4MediaPorts({
      resolveResearchSessionContextToken: async (url) => {
        try {
          const session = getResearchSessionViaPort() as
            | (HostElectronSessionProxyLike & { resolveProxy?: (u: string) => Promise<string> })
            | null;
          if (!session || typeof session.resolveProxy !== 'function') return null;
          const route = await session.resolveProxy(url);
          if (typeof route !== 'string' || !route) return null;
          return createHash('sha256')
            .update(`research|${fallbackSessionIdentityLabel(session)}|${route}`)
            .digest('hex')
            .slice(0, 24);
        } catch {
          return null;
        }
      },
    });
    trackTop(syms.l4, 'resolveResearchSessionContextToken');
  }

  if (!l4.researchSessionHasCookies) {
    registerL4MediaPorts({
      researchSessionHasCookies: async (url) => {
        try {
          const session = getResearchSessionViaPort() as
            | (HostElectronSessionProxyLike & {
                cookies?: { get?: (filter: { url: string }) => Promise<unknown[]> };
              })
            | null;
          if (!session?.cookies || typeof session.cookies.get !== 'function') return true;
          const cookies = await session.cookies.get({ url });
          return Array.isArray(cookies) && cookies.length > 0;
        } catch {
          return true;
        }
      },
    });
    trackTop(syms.l4, 'researchSessionHasCookies');
  }

  if (!l4.createResearchRenderWindow) {
    tasks.push(
      Promise.all([
        safeImport(() => import('electron')),
        safeImport(() => import('../../main/bootstrap/domainPortAdapters')),
      ]).then(([electronMod, adaptersMod]) => {
        const adapt = safeFn<
          (win: unknown) => ReturnType<NonNullable<L4MediaPorts['createResearchRenderWindow']>>
        >(adaptersMod, 'adaptElectronRenderWindow');
        if (!adapt || getL4MediaPorts().createResearchRenderWindow) return;
        registerL4MediaPorts({
          createResearchRenderWindow: (options) => {
            const BW = readElectronExport(electronMod, 'BrowserWindow') as
              | (new (
                  opts: unknown,
                ) => unknown)
              | undefined;
            if (typeof BW !== 'function') {
              throw new Error('electron.BrowserWindow unavailable');
            }
            try {
              getResearchSessionViaPort();
            } catch {
              // Partial Electron stub in tests.
            }
            return adapt(new BW(options));
          },
        });
        trackTop(syms.l4, 'createResearchRenderWindow');
      }),
    );
  }

  const l5 = getL5CreativePorts() ?? {};
  if (!l5.createTavernSandboxView) {
    registerL5CreativePorts({
      createTavernSandboxView: async (options) => {
        const fn = safeFn<NonNullable<L5CreativePorts['createTavernSandboxView']>>(
          await safeImport(() => import('../../main/bootstrap/domainPortAdapters')),
          'createTavernSandboxViewAdapter',
        );
        if (!fn) throw new Error('l5-port-unregistered:createTavernSandboxView');
        return fn(options);
      },
    });
    trackTop(syms.l5, 'createTavernSandboxView');
  }

  tasks.push(
    safeImport(() => import('@closure/desktop-agent')).then(async (agentMod) => {
      const getDepiction = safeFn<() => unknown>(agentMod, 'getDepictionExposurePort');
      const regDepiction = safeFn<(p: unknown) => void>(agentMod, 'registerDepictionExposurePort');
      if (!getDepiction || !regDepiction || getDepiction()) return;
      if (cachedDepictionExposurePort) {
        regDepiction(cachedDepictionExposurePort);
        return;
      }
      const implMod = await safeImport(
        () => import('../../main/runtime/depictionExposurePortImpl'),
      );
      safeFn<() => void>(implMod, 'installDepictionExposurePort')?.();
      cachedDepictionExposurePort = getDepiction();
    }),
  );
}
