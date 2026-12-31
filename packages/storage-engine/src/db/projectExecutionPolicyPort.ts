import path from 'node:path';
import { foldPathForDenyOrKey } from '@closure/shared-contracts';
import { registerExecutionPolicyPorts } from '@closure/shell-core/core/executionPolicyPorts';

interface ProjectRepoEntry {
  projectId?: string;
  path?: string;
  localFingerprint?: string;
  deletedAt?: string;
}

export interface ProjectRepositoryExecutionPolicyDeps {
  showcaseProjectId: string;
  isDbOpen: () => boolean;
  getEphemeralShowcasePath: () => string | undefined;
  getProject: (key: string) => ProjectRepoEntry | undefined;
  listProjects: () => ProjectRepoEntry[];
}

export function bindProjectExecutionPolicyPorts(deps: ProjectRepositoryExecutionPolicyDeps): void {
  const lookupProjectIdByPath = (projectDir: string): string | null => {
    for (const candidate of [projectDir, path.resolve(projectDir)]) {
      try {
        const rec = deps.getProject(candidate);
        if (rec && !rec.deletedAt && typeof rec.projectId === 'string' && rec.projectId.trim()) {
          return rec.projectId.trim();
        }
      } catch {
        /* ignore */
      }
    }
    try {
      const targetKey = foldPathForDenyOrKey(path.resolve(projectDir));
      for (const item of deps.listProjects()) {
        const itemPath = item.path ?? item.localFingerprint;
        if (
          !item.deletedAt &&
          typeof item.projectId === 'string' &&
          item.projectId.trim() &&
          itemPath &&
          foldPathForDenyOrKey(path.resolve(itemPath)) === targetKey
        ) {
          return item.projectId.trim();
        }
      }
    } catch {
      /* ignore */
    }
    return null;
  };

  registerExecutionPolicyPorts({
    showcaseProjectId: deps.showcaseProjectId,
    isDbOpen: () => {
      try {
        return typeof deps.isDbOpen === 'function' && deps.isDbOpen();
      } catch {
        return false;
      }
    },
    getEphemeralShowcasePath: () => {
      try {
        const p = deps.getEphemeralShowcasePath();
        return typeof p === 'string' && p.trim().length > 0 ? p : null;
      } catch {
        return null;
      }
    },
    lookupProjectIdByPath,
  });
}
