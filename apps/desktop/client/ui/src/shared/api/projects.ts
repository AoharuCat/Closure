import type { ProjectMeta } from '../store/types';
import { bindDesktop, callDesktop } from './callDesktop';

type EnsureProjectRegistrationInput = {
  project: Pick<ProjectMeta, 'projectId' | 'name' | 'type' | 'path' | 'coverImage'>;
};

export async function ensureProjectRegistration({
  project,
}: EnsureProjectRegistrationInput): Promise<string> {
  const result = await callDesktop('project', 'ensureProjectRegistration', {
    projectId: project.projectId,
    name: project.name,
    type: project.type,
    localFingerprint: project.path,
    path: project.path,
    coverImage: project.coverImage,
  });
  return result.projectId;
}

export const duplicateProject = bindDesktop('project', 'duplicateProject');
export const renameProject = bindDesktop('project', 'renameProject');
export const deleteProject = bindDesktop('project', 'deleteProject');
export const pickProjectParent = bindDesktop('project', 'pickProjectParent');
export { readFileChunk, type ReadFileChunkInput, type ReadFileChunkResult } from './filesystem';
