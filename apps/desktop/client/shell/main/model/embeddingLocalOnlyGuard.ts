import { isProjectLocalOnly } from '../sync/projectLocalOnlyPolicy';

export function assertEmbeddingProjectLocalOnly(project: string | undefined): void {
  if (!isProjectLocalOnly(project)) return;
  throw Object.assign(
    new Error('[local-only-model-blocked] remote embedding is disabled for this project'),
    { code: 'local-only-model-blocked' },
  );
}

export function assertEmbeddingLoadAllowed<T>(
  model: T | null | undefined,
  project: string | undefined,
): asserts model is T {
  if (!model) {
    throw Object.assign(new Error('No remote embedding model'), { code: 'no-embedding-model' });
  }
  assertEmbeddingProjectLocalOnly(project);
}
