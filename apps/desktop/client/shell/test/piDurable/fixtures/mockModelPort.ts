import { registerL3RuntimePorts } from '@closure/shell-core/core/l3RuntimePorts';
import { registerL5CreativePorts } from '@closure/shell-core/core/l5CreativePorts';
import { registerModelResolutionPorts } from '@closure/shell-core/core/modelResolutionPort';

/**
 * Shared test helper: merges a mocked `modelResolution` / `modelGatewayIpc`
 * module with actual exports (preserving `ModelResolutionError` identity) and
 * registers any mocked resolver/gateway handlers into `core/modelResolutionPort`,
 * `core/l3RuntimePorts`, and `core/l5CreativePorts`.
 */
export async function mirrorModelMock(
  importOriginal: <M = unknown>() => Promise<M>,
  factory: (orig: <M = unknown>() => Promise<M>) => unknown,
): Promise<Record<string, unknown>> {
  const actual = (await importOriginal()) as Record<string, unknown>;
  const mocked = (await factory(importOriginal)) as Record<string, unknown>;
  const hasGenerateText = typeof mocked.handleGenerateText === 'function';
  const hasGenerateTextStream = typeof mocked.handleGenerateTextStream === 'function';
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
    ...(hasGenerateText ? { handleGenerateText: mocked.handleGenerateText as never } : {}),
    ...(hasGenerateTextStream
      ? { handleGenerateTextStream: mocked.handleGenerateTextStream as never }
      : {}),
  });
  if (hasGenerateText) {
    registerL3RuntimePorts({
      handleGenerateText: mocked.handleGenerateText as never,
    });
  }
  if (hasGenerateText || hasGenerateTextStream) {
    registerL5CreativePorts({
      ...(hasGenerateText ? { generateText: mocked.handleGenerateText as never } : {}),
      ...(hasGenerateTextStream
        ? { generateTextStream: mocked.handleGenerateTextStream as never }
        : {}),
    });
  }
  return { ...actual, ...mocked };
}
