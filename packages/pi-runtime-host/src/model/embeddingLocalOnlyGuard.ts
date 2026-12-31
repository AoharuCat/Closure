import {
  isLocalProviderKey,
  type ModelConfig,
  type ResolvedModel,
} from '@closure/shared-contracts';
import { readModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import { getL3RuntimePorts } from '@closure/shell-core/core/l3RuntimePorts';
import {
  isProjectIdLocalOnly,
  isProjectLocalOnly,
} from '@closure/storage-engine/sync/projectLocalOnlyPolicy';

export { isProjectIdLocalOnly, isProjectLocalOnly };

type EmbeddingDescriptorLike = {
  readonly mode?: string;
  readonly modelRef?: { readonly keyId: string };
};

function localOnlyBlocked(): Error {
  return Object.assign(
    new Error('[local-only-model-blocked] remote embedding is disabled for this project'),
    { code: 'local-only-model-blocked' },
  );
}

/** An HTTP embedding key is local when it is a non-decision loopback or `localService` key. */
export function isLocalEmbeddingKey(
  keyId: string | undefined,
  config?: Pick<ModelConfig, 'keys'>,
): boolean {
  if (!keyId) return false;
  let keys: ModelConfig['keys'];
  try {
    keys = (config ?? readModelConfigFromDisk()).keys;
  } catch {
    return false;
  }
  const key = keys.find((candidate) => candidate.id === keyId);
  return key !== undefined && !key.decision && isLocalProviderKey(key);
}

/** Under local-only a published vector provider may embed only when it is local or a local HTTP key. */
export function embeddingDescriptorAllowedLocalOnly(
  descriptor: EmbeddingDescriptorLike | undefined,
): boolean {
  return descriptor?.mode !== 'remote' || isLocalEmbeddingKey(descriptor.modelRef?.keyId);
}

/** Local-only queries must not reach a published cloud embedding provider. */
async function cloudEmbeddingBlocked(localOnly: boolean): Promise<boolean> {
  if (!localOnly) return false;
  const descriptor = getL3RuntimePorts().publishedVectorIntegrationDescriptor?.();
  return !embeddingDescriptorAllowedLocalOnly(descriptor);
}

/** Ids for the vector arm: empty (FTS-only, recorded in `fallbacks`) when cloud embedding is blocked. */
export async function localOnlyVectorIds(
  localOnly: boolean,
  ids: readonly string[],
  fallbacks: string[],
): Promise<readonly string[]> {
  if (!(await cloudEmbeddingBlocked(localOnly))) return ids;
  fallbacks.push('local-only-cloud-embedding:fts-only');
  return [];
}

/** Project-id form of the descriptor gate for callers holding a published vector owner. */
export function embeddingAllowedForProject(
  projectId: string | undefined,
  descriptor: EmbeddingDescriptorLike | undefined,
): boolean {
  return !isProjectIdLocalOnly(projectId) || embeddingDescriptorAllowedLocalOnly(descriptor);
}

export function assertEmbeddingProjectLocalOnly(
  project: string | undefined,
  model?: Pick<ResolvedModel, 'keyId'>,
): void {
  if (!isProjectLocalOnly(project) || isLocalEmbeddingKey(model?.keyId)) return;
  throw localOnlyBlocked();
}

export function assertEmbeddingLoadAllowed<T extends Pick<ResolvedModel, 'keyId'>>(
  model: T | null | undefined,
  project: string | undefined,
): asserts model is T {
  if (!model) {
    throw Object.assign(new Error('No remote embedding model'), { code: 'no-embedding-model' });
  }
  assertEmbeddingProjectLocalOnly(project, model);
}

/** An already-active provider still passes the local-only gate before a load short-circuits. */
export function activeEmbeddingAllowed(
  owner: { readonly provider: { readonly descriptor: EmbeddingDescriptorLike } } | undefined,
  project: string | undefined,
): true {
  if (
    isProjectLocalOnly(project) &&
    !embeddingDescriptorAllowedLocalOnly(owner?.provider.descriptor)
  )
    throw localOnlyBlocked();
  return true;
}
