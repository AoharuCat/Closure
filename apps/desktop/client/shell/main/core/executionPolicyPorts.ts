/**
 * Tier-0 DI port registry for `showcaseSandboxPolicy.ts` and `ratingTrackPolicy.ts`.
 * Concrete implementations are self-registered by `db/projectRepository.ts` and
 * `sync/projectDocumentCache.ts` so `core/` stays strictly zero-upward-dep.
 */
export interface CachedRawProjectYamlResult {
  readonly doc: Record<string, unknown>;
}

export interface ExecutionPolicyPorts {
  showcaseProjectId?: string;
  isDbOpen?: () => boolean;
  getEphemeralShowcasePath?: () => string | null;
  lookupProjectIdByPath?: (projectDir: string) => string | null;
  readCachedRawProjectYamlWithSha?: (
    projectDir: string,
    options?: { populateOnMiss?: boolean },
  ) => CachedRawProjectYamlResult | undefined;
}

const SYM = Symbol.for('closure.executionPolicyPorts');

function getStore(): ExecutionPolicyPorts {
  const g = globalThis as Record<symbol, unknown>;
  let store = g[SYM] as ExecutionPolicyPorts | undefined;
  if (!store) {
    store = {};
    g[SYM] = store;
  }
  return store;
}

/** Idempotently merges concrete port providers into the process-wide slot. */
export function registerExecutionPolicyPorts(partial: Partial<ExecutionPolicyPorts>): void {
  const store = getStore();
  if (partial.showcaseProjectId !== undefined) store.showcaseProjectId = partial.showcaseProjectId;
  if (partial.isDbOpen !== undefined) store.isDbOpen = partial.isDbOpen;
  if (partial.getEphemeralShowcasePath !== undefined)
    store.getEphemeralShowcasePath = partial.getEphemeralShowcasePath;
  if (partial.lookupProjectIdByPath !== undefined)
    store.lookupProjectIdByPath = partial.lookupProjectIdByPath;
  if (partial.readCachedRawProjectYamlWithSha !== undefined)
    store.readCachedRawProjectYamlWithSha = partial.readCachedRawProjectYamlWithSha;
}

export function getExecutionPolicyPorts(): Readonly<ExecutionPolicyPorts> {
  return getStore();
}

export function resetExecutionPolicyPortsForTest(): void {
  const g = globalThis as Record<symbol, unknown>;
  delete g[SYM];
}
