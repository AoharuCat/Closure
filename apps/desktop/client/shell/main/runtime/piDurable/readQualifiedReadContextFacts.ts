import { resolve } from 'node:path';
import { getProject } from '@closure/storage-engine/db/projectRepository';
import { resolveReadCharacterSubject } from '@closure/storage-engine/db/retrievalIdentity';
import { readReadContextProjectFacts } from '@closure/storage-engine/fs/readContextProjectFacts';

/** Stable card-to-world identities form part of the frozen native source witness. */
export function readQualifiedReadContextFacts(projectPath: string) {
  const facts = readReadContextProjectFacts(projectPath);
  if (!facts) return undefined;
  if (!facts.characterCardIds.length) return facts;
  const project = getProject(resolve(projectPath));
  const characterSubjects = project
    ? facts.characterCardIds.flatMap((cardId) => {
        const subjectId = resolveReadCharacterSubject(project.projectId, cardId);
        return subjectId ? [{ cardId, subjectId }] : [];
      })
    : [];
  return { ...facts, characterSubjects };
}
