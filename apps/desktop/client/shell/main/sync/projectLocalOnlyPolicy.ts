import { loadProjectReadonly } from './localProjectRepository';
import { getProjectById } from '../db/projectRepository';

/**
 * Project-level local-model-only switch (`creative_preferences.localModelOnly`).
 * Missing, unreadable or corrupt projects fail open as off (fail-closed enforcement lives elsewhere).
 */
export function isProjectLocalOnly(projectPath: string | undefined): boolean {
  if (typeof projectPath !== 'string' || !projectPath.trim()) return false;
  try {
    return loadProjectReadonly(projectPath)?.creative_preferences?.localModelOnly === true;
  } catch {
    return false;
  }
}

/** Resolve a registered project id to its project directory before consulting the switch. */
export function isProjectIdLocalOnly(projectId: string | undefined): boolean {
  if (typeof projectId !== 'string' || !projectId.trim()) return false;
  try {
    return isProjectLocalOnly(getProjectById(projectId)?.path);
  } catch {
    return false;
  }
}
