/**
 * Unified project-switch & sandbox reset registry.
 *
 * When the active project switches, closes, reopens (same-path Git checkout / worktree
 * refresh), or enters/exits a `00000` showcase sandbox, every core slice and standalone
 * lazy-loaded domain store that holds project-scoped state must drop it — otherwise stale
 * state or late IPC responses bleed across projects.
 *
 * - Core slices continue to register via `registerProjectReset(fn)`.
 * - Standalone domain stores register idempotently via `registerDomainStoreReset(domainId, fn)`
 *   (Map-backed, immune to Vite HMR / StrictMode double-registration).
 * - `projectSubscription` invokes `runProjectResets(ctx)` with the exact transition reason
 *   and `openEpoch`, incrementing the monotonic `resetEpoch`.
 */
export type ProjectResetReason = 'switch' | 'close' | 'reopen' | 'sandbox-enter' | 'sandbox-exit';

export interface ProjectResetContext {
  readonly reason: ProjectResetReason;
  readonly previousProjectPath: string | null;
  readonly nextProjectPath: string | null;
  readonly previousIsSandbox: boolean;
  readonly nextIsSandbox: boolean;
  readonly openEpoch: number;
  readonly resetEpoch: number;
}

type ResetFn = () => void;
type DomainResetFn = (ctx: ProjectResetContext) => void;

const coreResetFns: ResetFn[] = [];
const domainResetFns = new Map<string, DomainResetFn>();
let resetEpoch = 0;

/** Current monotonic reset epoch (increments on every `runProjectResets` call). */
export function getProjectResetEpoch(): number {
  return resetEpoch;
}

/**
 * Idempotently register a standalone domain store's reset handler under a unique `domainId`.
 * Returns an unsubscribe function.
 */
export function registerDomainStoreReset(domainId: string, fn: DomainResetFn): () => void {
  domainResetFns.set(domainId, fn);
  return () => {
    if (domainResetFns.get(domainId) === fn) {
      domainResetFns.delete(domainId);
    }
  };
}

/** Register a core appStore slice's project-switch reset. Called once per slice at store init. */
export function registerProjectReset(fn: ResetFn): void {
  coreResetFns.push(fn);
}

/**
 * Run every registered core and domain store reset.
 * Invoked by `projectSubscription` on project switch, close, reopen, or sandbox transition.
 */
export function runProjectResets(partial?: Partial<Omit<ProjectResetContext, 'resetEpoch'>>): void {
  resetEpoch += 1;
  const ctx: ProjectResetContext = {
    reason: partial?.reason ?? 'switch',
    previousProjectPath: partial?.previousProjectPath ?? null,
    nextProjectPath: partial?.nextProjectPath ?? null,
    previousIsSandbox: partial?.previousIsSandbox ?? false,
    nextIsSandbox: partial?.nextIsSandbox ?? false,
    openEpoch: partial?.openEpoch ?? 0,
    resetEpoch,
  };
  for (const fn of coreResetFns) {
    try {
      fn();
    } catch {
      // A single slice's reset must not abort the others.
    }
  }
  for (const fn of domainResetFns.values()) {
    try {
      fn(ctx);
    } catch {
      // A single domain store's reset must not abort the others.
    }
  }
}

/** Test helper: drop all registrations and reset epoch so tests start isolated. */
export function __clearProjectResets(): void {
  coreResetFns.length = 0;
  domainResetFns.clear();
  resetEpoch = 0;
}
