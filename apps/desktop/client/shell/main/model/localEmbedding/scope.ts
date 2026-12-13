import { nativeGlobalMaterialScopeSchema } from '@closure/shared-contracts';
import {
  LocalEmbeddingError,
  type EmbeddingScope,
  type ScopedEmbeddingRequestContext,
} from './types';

/** Physical/request identity only; the live Main witness supplies authority. */
export function embeddingScope(
  context: EmbeddingScope | ScopedEmbeddingRequestContext,
): EmbeddingScope {
  if ('namespace' in context && context.namespace !== undefined) {
    const parsed = nativeGlobalMaterialScopeSchema.safeParse(context.namespace);
    if (!parsed.success || context.projectId !== undefined)
      throw new LocalEmbeddingError('invalid-input', 'Invalid global embedding scope');
    return { namespace: Object.freeze(parsed.data) };
  }
  if (typeof context.projectId !== 'string' || !context.projectId)
    throw new LocalEmbeddingError('invalid-input', 'Missing project embedding scope');
  return { projectId: context.projectId };
}
export function embeddingScopeKey(context: EmbeddingScope | ScopedEmbeddingRequestContext): string {
  const scope = embeddingScope(context);
  if (scope.namespace) {
    const s = scope.namespace;
    return JSON.stringify([
      'global-materials',
      s.storeId,
      s.libraryId,
      s.libraryGeneration,
      s.rootBindingRevision,
    ]);
  }
  return JSON.stringify(['project', scope.projectId]);
}
export function sameEmbeddingScope(a: EmbeddingScope, b: EmbeddingScope): boolean {
  return embeddingScopeKey(a) === embeddingScopeKey(b);
}
export function assertEmbeddingContextCurrent(context: ScopedEmbeddingRequestContext): void {
  context.signal?.throwIfAborted();
  if (
    'namespace' in context &&
    context.namespace !== undefined &&
    typeof context.assertCurrent !== 'function'
  ) {
    throw new LocalEmbeddingError(
      'invalid-input',
      'Global numeric admission requires the live native owner witness',
    );
  }
  context.assertCurrent?.();
}
