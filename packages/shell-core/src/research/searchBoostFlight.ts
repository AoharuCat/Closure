/**
 * Waiter-isolated shared flight + run-identity primitives (10-11 pools child).
 *
 * In-flight coalescing for same-key concurrent runs, with per-caller
 * cancellation isolation — the fix for the baseline gap where "the first
 * caller's signal owns the shared promise" (searchChain.ts runChainOnce
 * consumed caller #1's signal; caller #2 aborting did nothing, caller #1
 * aborting killed #2's result). Rules:
 *
 *   - every waiter races the SHARED run against its OWN abort signal only;
 *     a waiter aborting resolves THAT waiter as cancelled and detaches;
 *   - the shared run's controller aborts only when ZERO waiters remain;
 *   - cancelled runs are never cached (a late success after full cancel is
 *     observed but not published; cache write is the leader's job on settle).
 *
 * Also home of `credentialFingerprint` — the secret-free credential-generation
 * token that cache AND flight identities must carry (approved design: rotate
 * a key ⇒ new generation ⇒ no reuse of the previous account's cached results
 * or shared run, with no plaintext secrets in keys or logs).
 *
 * Pure state + crypto hash, no network.
 */
import { createHash } from 'node:crypto';
import { SEARCH_API_ENGINE_IDS, type SearchConfig } from '@closure/shared-contracts';

/** Which keyed engine a config key field gates (compile-time-tied to the opt-in id set). */
const KEY_FIELDS: Record<(typeof SEARCH_API_ENGINE_IDS)[number], keyof SearchConfig> = {
  tavily: 'tavilyApiKey',
  brave: 'braveApiKey',
  exa: 'exaApiKey',
  anysearch: 'anysearchApiKey',
  bocha: 'bochaApiKey',
};

/**
 * The keyed engines whose stored key could actually be SENT under this config:
 * key present AND (explicitly enabled OR deliberately listed in the explicit
 * engineOrder). Mirrors the registry's keyed-ready gating without importing it
 * (both the runner and the sequential chain consume this — keep in sync with
 * `buildSearchBoostEngineRegistry`'s gating, which the registry tests pin).
 */
export function keyedSearchEnginesFor(config: SearchConfig): ReadonlySet<string> {
  const explicit = new Set(config.engineOrder ?? []);
  const enabled = new Set(config.enabledApiEngines ?? []);
  const keyed = new Set<string>();
  for (const id of SEARCH_API_ENGINE_IDS) {
    const key = config[KEY_FIELDS[id]];
    if (typeof key === 'string' && key && (enabled.has(id) || explicit.has(id))) keyed.add(id);
  }
  return keyed;
}

export interface CredentialScope {
  /** Resolved engine names for THIS run — keys of engines outside it cannot influence the answer. */
  engines: readonly string[];
  /** Engines whose stored key is actually sent in this run (anysearch is anonymous in free pools). */
  keyedEngines: ReadonlySet<string>;
}

/**
 * Secret-free credential-generation token: sha256 over the sorted
 * (provider, key-hash) pairs of every credential that can influence the
 * scoped run — a stored-but-inert key (engine not in the run, or anysearch's
 * unused key in a free run) does NOT rotate the identity, so strictly-keyless
 * runs keep coalescing and cache-hitting. Key MATERIAL never appears in any
 * output — the full (untruncated) digest is safe in cache keys and logs.
 */
export function credentialFingerprint(config: SearchConfig, scope?: CredentialScope): string {
  const keyed = keyedSearchEnginesFor(config);
  const pairs: string[] = [];
  for (const id of SEARCH_API_ENGINE_IDS) {
    if (scope && !scope.keyedEngines.has(id)) continue; // key never sent in this run
    if (scope && !scope.engines.includes(id)) continue; // engine not in this run
    const key = config[KEY_FIELDS[id]];
    if (typeof key === 'string' && key && keyed.has(id)) {
      pairs.push(`${id}:${createHash('sha256').update(key, 'utf8').digest('hex')}`);
    }
  }
  if (pairs.length === 0) return 'none';
  return createHash('sha256').update(pairs.sort().join('|'), 'utf8').digest('hex');
}

export interface FlightTicket<T> {
  /** Shared outcome view (fresh copy per waiter — no cross-waiter mutation). */
  promise: Promise<T>;
  /** Detach this waiter (abort-observer cleanup); returns whether the shared run died with it. */
  release: () => boolean;
}

export interface SharedFlight<T> {
  join(): FlightTicket<T>;
}

/**
 * Create a shared flight around a producer that accepts an AbortController
 * owned by the flight. Exactly one producer run executes per key; joiners
 * share it.
 */
export function createSharedFlight<T>(
  produce: (controller: AbortController) => Promise<T>,
  opts: { onCancelWaiter?: (waiterCount: number) => void } = {},
): SharedFlight<T> {
  const controller = new AbortController();
  let waiterCount = 0;
  let settled = false;

  const run = (async () => {
    try {
      return await produce(controller);
    } finally {
      settled = true;
    }
  })();

  return {
    join() {
      waiterCount += 1;
      let released = false;
      const release = (): boolean => {
        if (released) return false;
        released = true;
        waiterCount -= 1;
        if (waiterCount <= 0 && !settled) {
          // Last waiter left — kill the shared run (its settle is observed,
          // never published to cache by the leader once cancelled).
          controller.abort();
          opts.onCancelWaiter?.(0);
          return true;
        }
        opts.onCancelWaiter?.(waiterCount);
        return false;
      };
      // Auto-detach when the shared run settles normally (release() after
      // settle is a no-op for the controller but keeps the count honest).
      void run.then(
        () => release(),
        () => release(),
      );
      return { promise: run, release };
    },
  };
}

/** Race a ticket against a caller's abort signal; resolves `null` when THIS caller cancelled. */
export async function awaitFlight<T>(
  ticket: FlightTicket<T>,
  signal?: AbortSignal,
): Promise<T | null> {
  if (!signal) return ticket.promise;
  if (signal.aborted) {
    ticket.release();
    return null;
  }
  const cancelled = new Promise<null>((resolve) => {
    const onAbort = () => resolve(null);
    signal.addEventListener('abort', onAbort, { once: true });
    // Detach the listener when either side wins so a long-lived signal does
    // not pin the closure.
    void ticket.promise.then(
      () => signal.removeEventListener('abort', onAbort),
      () => signal.removeEventListener('abort', onAbort),
    );
  });
  const outcome = await Promise.race([ticket.promise, cancelled]);
  if (outcome === null) ticket.release();
  return outcome;
}
