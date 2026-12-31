import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { readProjectDocumentReadOnly } from './localProjectRepository';
import { getProjectById } from '../db/projectRepository';

const LOCAL_ONLY_FIELD = 'localModelOnly';

const isMissing = (err: unknown): boolean => (err as NodeJS.ErrnoException)?.code === 'ENOENT';

/**
 * An unparseable project can only prove the switch is off when no project file mentions the
 * field at all; any mention or unreadable file is treated as on.
 */
function unreadableProjectMayBeLocalOnly(projectPath: string): boolean {
  const files = [path.join(projectPath, 'project.yaml')];
  const canonDir = path.join(projectPath, 'canon');
  try {
    for (const name of readdirSync(canonDir)) {
      if (name.endsWith('.yaml')) files.push(path.join(canonDir, name));
    }
  } catch (err) {
    if (!isMissing(err)) return true;
  }
  return files.some((file) => {
    try {
      return readFileSync(file, 'utf8').includes(LOCAL_ONLY_FIELD);
    } catch (err) {
      return !isMissing(err);
    }
  });
}

/**
 * Project-level local-model-only switch (`creative_preferences.localModelOnly`).
 * No project context or no `project.yaml` is off; a corrupt or unreadable project fails closed.
 */
export function isProjectLocalOnly(projectPath: string | undefined): boolean {
  if (typeof projectPath !== 'string' || !projectPath.trim()) return false;
  try {
    const result = readProjectDocumentReadOnly(projectPath, undefined, { readonly: true });
    if (result.ok) return result.document?.creative_preferences?.localModelOnly === true;
    if (result.salvagedDocument?.creative_preferences?.localModelOnly === true) return true;
    return unreadableProjectMayBeLocalOnly(projectPath);
  } catch (err) {
    return !isMissing(err);
  }
}

/** Resolve a registered project id to its project directory before consulting the switch. */
export function isProjectIdLocalOnly(projectId: string | undefined): boolean {
  if (typeof projectId !== 'string' || !projectId.trim()) return false;
  let projectPath: string | undefined;
  try {
    projectPath = getProjectById(projectId)?.path;
  } catch {
    return false;
  }
  return isProjectLocalOnly(projectPath);
}
