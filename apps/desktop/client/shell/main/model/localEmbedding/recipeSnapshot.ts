import {
  LocalEmbeddingError,
  type EmbeddingRequestContext,
  type ScopedEmbeddingRequestContext,
} from './types';
import { assertEmbeddingContextCurrent, embeddingScope } from './scope';

/**
 * Pure request-context snapshot & scope validation helper.
 * Extracted from `model/localEmbedding/recipe.ts` to break the
 * `documentParseRegion <-> recipe` import cycle.
 */
export function snapshotContext(context: EmbeddingRequestContext): EmbeddingRequestContext;
export function snapshotContext(
  context: ScopedEmbeddingRequestContext,
): ScopedEmbeddingRequestContext;
export function snapshotContext(
  context: ScopedEmbeddingRequestContext,
): ScopedEmbeddingRequestContext {
  const captured = {
    ...context,
    ...embeddingScope(context),
    ...(context.assertCurrent ? { assertCurrent: context.assertCurrent.bind(context) } : {}),
  };
  if (
    ![
      captured.requestId,
      captured.logicalQueryId,
      captured.indexGeneration,
      captured.selectionRevision,
    ].every((value) => typeof value === 'string' && value.length > 0) ||
    !['foreground', 'background'].includes(captured.priority)
  ) {
    throw new LocalEmbeddingError(
      'invalid-input',
      'Missing or invalid embedding request/scope identity',
    );
  }
  assertEmbeddingContextCurrent(captured);
  return captured;
}
