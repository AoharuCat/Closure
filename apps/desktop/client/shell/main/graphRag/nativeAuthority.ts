import { getSdkNwmApplication } from './applicationProduction';
import type { SdkNwmOperationAuthority } from '@closure/storage-engine/graphRag/embeddedSqliteRuntime';
import {
  runSdkNwmIndexForProject,
  withSdkNwmQueryAuthorityForProject,
} from '../runtime/piDurable/dialogueHostRegistry';
import type { SdkNwmNativeIndexInput } from '../runtime/piDurable/sdkNwmIndexAction';
import type { SdkNwmNativeQueryInput } from '../runtime/piDurable/sdkNwmNative';
import { captureSdkNwmProjectBasis } from './nativeAuthorityBasis';

export { captureSdkNwmProjectBasis, SDK_NWM_EXTRACTION_RECIPE_ID } from './nativeAuthorityBasis';
export type SdkNwmIndexRequest = Omit<SdkNwmNativeIndexInput, 'embedding' | 'branchId' | 'recipes'>;
export type { SdkNwmNativeQueryInput } from '../runtime/piDurable/sdkNwmNative';

/** Main IPC calls this only for an explicit author index action. Configuration
 * and startup do not call it; missing read views do not call it implicitly. */
export function buildSdkNwmIndex(supplied: SdkNwmIndexRequest) {
  const input = { ...supplied, selection: structuredClone(supplied.selection) };
  input.assertCurrent?.();
  input.signal?.throwIfAborted();
  return getSdkNwmApplication().withProject(input.projectId, async (project) => {
    input.assertCurrent?.();
    project.assertCurrent();
    const basis = captureSdkNwmProjectBasis({
      projectId: input.projectId,
      projectPath: input.projectPath,
      embeddingRecipeId: project.embedding.recipeId,
    });
    const signal = AbortSignal.any([project.signal, ...(input.signal ? [input.signal] : [])]);
    const record = await runSdkNwmIndexForProject(
      {
        ...input,
        branchId: basis.branchId,
        recipes: basis.recipes,
        embedding: project.embedding,
        signal,
      },
      async (action) => {
        const record = await project.generations.build({
          operationId: action.operationId,
          scope: action.scope,
          branchId: basis.branchId,
          recipes: basis.recipes,
          operationAuthority: action.operationAuthority,
        });
        input.assertCurrent?.();
        project.assertCurrent();
        basis.assertCurrent();
        action.scope.assertSourcesCurrent();
        return record;
      },
    );
    input.assertCurrent?.();
    project.assertCurrent();
    basis.assertCurrent();
    return record;
  });
}

/** Called within application.withProject and a ready view lease. The caller
 * retains/finally releases its lease; this joins all native callback work. */
export function withSdkNwmQueryAuthority<T>(
  input: SdkNwmNativeQueryInput,
  execute: (authority: SdkNwmOperationAuthority) => Promise<T>,
): Promise<T> {
  return withSdkNwmQueryAuthorityForProject(input, execute);
}
