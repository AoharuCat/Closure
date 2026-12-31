import type { ReadContextChoice } from '@closure/shared-contracts';
import type { ReadContextProjectFacts } from '@closure/storage-engine/fs/readContextProjectFacts';

export const failReadContext = (reason: string): never => {
  throw new Error(`read-context-${reason}`);
};

/**
 * Throws a read-context failure while preserving the exact `read-context-<reason>`
 * prefix required by UI error rules and callers, plus actionable diagnostic detail.
 */
export function throwBuildReadContextFailure(
  reason: string,
  choice: ReadContextChoice,
  facts: ReadContextProjectFacts,
  workId: string,
): never {
  if (reason === 'unknown-episode') {
    const validIds = (facts.episodeOutlines ?? [])
      .map((ep) => `${ep.id}${ep.title ? `(${ep.title})` : ''}`)
      .slice(0, 12);
    throw new Error(
      `read-context-unknown-episode: "${choice.episodeId}" not found in episode_outlines [${validIds.join(', ')}]`,
    );
  }
  if (reason === 'invalid-selection') {
    if (choice.selection.includeTargetPublished === true) {
      throw new Error(
        'read-context-invalid-selection: native-question cannot enable includeTargetPublished; omit it or set false (published target coverage is only for internal index/graph queries)',
      );
    }
    const ordinalDomain = choice.selection.ordinalDomainRef;
    if (ordinalDomain) {
      const detail =
        ordinalDomain.workId !== workId
          ? `ordinalDomainRef.workId "${ordinalDomain.workId}" does not match current work "${workId}"`
          : `ordinalDomainRef "${ordinalDomain.domainId}" (rev ${ordinalDomain.revision}) is not registered for this project`;
      throw new Error(`read-context-invalid-selection: ${detail}`);
    }
    throw new Error(
      `read-context-invalid-selection: selection for episode "${choice.episodeId}" is invalid (hBoundary=${choice.selection.hBoundary}, pov=${choice.selection.pov})`,
    );
  }
  if (reason === 'character-subject-unstable') {
    const subjectId = choice.selection.characterSubjectId ?? '';
    const detail = !facts.characterCardIds.includes(subjectId)
      ? `characterSubjectId "${subjectId}" does not match any existing character card id`
      : `characterSubjectId "${subjectId}" resolved to ${(facts.characterSubjects ?? []).filter((item) => item.cardId === subjectId).length} subject records (expected 1)`;
    throw new Error(`read-context-character-subject-unstable: ${detail}`);
  }
  if (reason === 'chapter-unresolved') {
    throw new Error(
      `read-context-chapter-unresolved: episode "${choice.episodeId}" does not resolve uniquely to a chapter file`,
    );
  }
  return failReadContext(reason);
}
