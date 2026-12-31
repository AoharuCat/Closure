/**
 * Lightweight main-process active-work probe registry.
 *
 * Allows lazy feature modules (e.g. `decon`, `deep-inquiry`) to register live
 * in-flight work predicates on activation without forcing `main/index.ts` to
 * statically import those domains during cold boot.
 */

export type ActiveWorkProbe = () => boolean;

const probes = new Map<string, ActiveWorkProbe>();

/** Register (or replace) a named active-work probe. Returns an idempotent disposer. */
export function registerActiveWorkProbe(id: string, probe: ActiveWorkProbe): () => void {
  probes.set(id, probe);
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    if (probes.get(id) === probe) {
      probes.delete(id);
    }
  };
}

/** Return true if any registered main-process feature currently reports active work. */
export function hasAnyMainProcessActiveWork(): boolean {
  for (const probe of probes.values()) {
    try {
      if (probe()) return true;
    } catch {
      /* fail-open per probe so one broken check cannot block others */
    }
  }
  return false;
}

/** Return true if the lazy `decon` module is active and reports inflight pipelines. */
export function hasActiveDeconWork(): boolean {
  const probe = probes.get('decon');
  if (!probe) return false;
  try {
    return probe();
  } catch {
    return false;
  }
}
