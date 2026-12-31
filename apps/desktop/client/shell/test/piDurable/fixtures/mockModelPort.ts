import { registerModelResolutionPorts } from '@closure/shell-core/core/modelResolutionPort';

/**
 * Shared test helper for `test/piDurable/**`: merges a mocked `modelResolution`
 * module with actual exports (preserving `ModelResolutionError` identity) and
 * registers any mocked resolver/gateway handlers into `core/modelResolutionPort`.
 */
export async function mirrorModelMock(
  importOriginal: <M = unknown>() => Promise<M>,
  factory: (orig: <M = unknown>() => Promise<M>) => unknown,
): Promise<Record<string, unknown>> {
  const actual = (await importOriginal()) as Record<string, unknown>;
  const mocked = (await factory(importOriginal)) as Record<string, unknown>;
  registerModelResolutionPorts({
    ...(typeof mocked.resolveModel === 'function'
      ? { resolveModel: mocked.resolveModel as never }
      : {}),
    ...(typeof mocked.resolveSummaryModel === 'function'
      ? { resolveSummaryModel: mocked.resolveSummaryModel as never }
      : {}),
    ...(typeof mocked.resolveRerankModel === 'function'
      ? { resolveRerankModel: mocked.resolveRerankModel as never }
      : {}),
    ...(typeof mocked.resolveEmbeddingModel === 'function'
      ? { resolveEmbeddingModel: mocked.resolveEmbeddingModel as never }
      : {}),
    ...(typeof mocked.handleGenerateText === 'function'
      ? { handleGenerateText: mocked.handleGenerateText as never }
      : {}),
    ...(typeof mocked.handleGenerateTextStream === 'function'
      ? { handleGenerateTextStream: mocked.handleGenerateTextStream as never }
      : {}),
  });
  return { ...actual, ...mocked };
}
