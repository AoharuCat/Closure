/**
 * Tier-0 DI port inverting `db/*` and `runtime/piDurable/modelsGateway.ts` →
 * `ipc/modelGatewayIpc.ts` / `runtime/modelGateway/modelResolution.ts`.
 */
export class ModelResolutionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ModelResolutionError';
  }
}

export interface ModelResolutionPorts {
  resolveModel?: (ref: unknown, config?: unknown) => unknown;
  resolveSummaryModel?: (config?: unknown, opts?: { readonly localOnly?: boolean }) => unknown;
  resolveRerankModel?: (config?: unknown, opts?: { readonly localOnly?: boolean }) => unknown;
  resolveEmbeddingModel?: (config?: unknown, opts?: { readonly localOnly?: boolean }) => unknown;
  handleGenerateText?: (
    payload: unknown,
    signal?: AbortSignal,
    onFallback?: (event: unknown) => void,
  ) => Promise<unknown>;
  handleGenerateTextStream?: (
    payload: unknown,
    signal: AbortSignal | undefined,
    onDelta: (delta: unknown) => void,
    onFallback?: (event: unknown) => void,
  ) => Promise<unknown>;
}

const SYM = Symbol.for('closure.modelResolutionPorts');

function getStore(): ModelResolutionPorts {
  const g = globalThis as Record<symbol, unknown>;
  let store = g[SYM] as ModelResolutionPorts | undefined;
  if (!store) {
    store = {};
    g[SYM] = store;
  }
  return store;
}

export function registerModelResolutionPorts(partial: Partial<ModelResolutionPorts>): void {
  const store = getStore();
  if (partial.resolveModel !== undefined) store.resolveModel = partial.resolveModel;
  if (partial.resolveSummaryModel !== undefined)
    store.resolveSummaryModel = partial.resolveSummaryModel;
  if (partial.resolveRerankModel !== undefined)
    store.resolveRerankModel = partial.resolveRerankModel;
  if (partial.resolveEmbeddingModel !== undefined)
    store.resolveEmbeddingModel = partial.resolveEmbeddingModel;
  if (partial.handleGenerateText !== undefined)
    store.handleGenerateText = partial.handleGenerateText;
  if (partial.handleGenerateTextStream !== undefined)
    store.handleGenerateTextStream = partial.handleGenerateTextStream;
}

export function getModelResolutionPorts(): Readonly<ModelResolutionPorts> {
  return getStore();
}

export function requireModelResolutionPort<K extends keyof ModelResolutionPorts>(
  name: K,
): NonNullable<ModelResolutionPorts[K]> {
  const fn = getStore()[name];
  if (typeof fn !== 'function') {
    throw new Error(`core-port-unregistered:modelResolutionPort.${String(name)}`);
  }
  return fn as NonNullable<ModelResolutionPorts[K]>;
}
