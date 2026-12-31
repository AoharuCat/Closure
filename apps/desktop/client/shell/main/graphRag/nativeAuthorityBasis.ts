import { lstatSync } from 'node:fs';
import path from 'node:path';
import { getProjectById } from '@closure/storage-engine/db/projectRepository';
import { resolveProjectWorkIdentity } from '../fs/sourceObserver';
import { assertSafePath, assertWithinProject } from '@closure/shell-core/core/pathGuard';
import { readNativeConsumedFile } from '@closure/storage-engine/fs/nativeConsumedFiles';
import { nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';

/** Version of the deterministic published-assertion/chunk projection consumed
 * by SDK HostExtraction. Bump when that projection's semantics change. */
export const SDK_NWM_EXTRACTION_RECIPE_ID = 'closure:nwm-published-assertions:host-projection:v1';

/** The project currently exposes its working manuscript and optional local Git
 * branch. A native conversation fork is not a different manuscript branch.
 * Never substitute session/request IDs or a renderer branch label in this key. */
export function captureSdkNwmProjectBasis(input: {
  projectId: string;
  projectPath: string;
  embeddingRecipeId: string;
}) {
  if (!input.embeddingRecipeId) throw new Error('sdk-nwm/embedding-recipe-required');
  const read = () => {
    assertSafePath(input.projectPath);
    const project = getProjectById(input.projectId),
      identity = resolveProjectWorkIdentity(input.projectPath);
    if (
      !project ||
      project.deletedAt ||
      project.path !== input.projectPath ||
      !identity.ok ||
      identity.identity.registryId !== input.projectId
    )
      throw new Error('sdk-nwm/branch-project-unavailable');
    const gitDirectory = path.join(input.projectPath, '.git');
    assertWithinProject(input.projectPath, gitDirectory);
    let git = false;
    try {
      const info = lstatSync(gitDirectory);
      if (!info.isDirectory() || info.isSymbolicLink())
        throw new Error('sdk-nwm/project-git-directory-unsupported');
      git = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (!git)
      return {
        work: identity.identity,
        branch: { kind: 'unversioned-working-manuscript' as const },
      };
    const headPath = path.join(gitDirectory, 'HEAD');
    assertWithinProject(input.projectPath, headPath);
    const head = readNativeConsumedFile(headPath, input.projectPath);
    if (!head.bytes) throw new Error('sdk-nwm/project-git-head-unavailable');
    const value = head.bytes.toString('utf8').trim();
    if (!/^ref: refs\/heads\/[^\r\n\0]+$/.test(value) && !/^[a-f0-9]{40,64}$/.test(value))
      throw new Error('sdk-nwm/project-git-head-invalid');
    return {
      work: identity.identity,
      branch: { kind: 'git-working-manuscript' as const, head: value },
    };
  };
  const basis = read(),
    hash = nativeSourceHash(basis);
  return Object.freeze({
    branchId: `sdk-nwm-branch:${hash}`,
    recipes: Object.freeze({
      extraction: SDK_NWM_EXTRACTION_RECIPE_ID,
      embedding: input.embeddingRecipeId,
    }),
    assertCurrent() {
      if (nativeSourceHash(read()) !== hash) throw new Error('sdk-nwm/project-branch-changed');
    },
  });
}
