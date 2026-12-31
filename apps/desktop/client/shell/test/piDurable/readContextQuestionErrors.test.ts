import { describe, expect, it } from 'vitest';
import type { ReadContextChoice } from '@closure/shared-contracts';
import type { ReadContextProjectFacts } from '@closure/storage-engine/fs/readContextProjectFacts';
import { createReadContextQuestions } from '@closure/pi-runtime-host/runtime/piDurable/readContextQuestions';
import { throwBuildReadContextFailure } from '@closure/pi-runtime-host/runtime/piDurable/readContextQuestionErrors';

const FACTS: ReadContextProjectFacts = {
  episodeOutlines: [
    { id: 'ep-a', index: 0, title: 'Opening', chapterId: 'ch-1' },
    { id: 'ep-b', index: 1, title: 'Turning Point', chapterId: 'ch-2' },
  ],
  novelChapters: [
    { id: 'ch-1', title: 'Opening', sort_order: 0, sections: [] },
    { id: 'ch-2', title: 'Turning Point', sort_order: 1, sections: [] },
  ],
  characterCardIds: ['char-lin'],
  characterSubjects: [
    { cardId: 'char-lin', subjectId: 'subj-1' },
    { cardId: 'char-lin', subjectId: 'subj-2' },
  ],
} as unknown as ReadContextProjectFacts;

const ORDINAL_REF = {
  workId: 'work-1',
  domainId: 'actual-order',
  revision: 'domain-1',
  registrationSource: {
    work: { namespace: 'project' as const, workId: 'work-1', registryId: '1' },
    domain: 'project-document' as const,
    sourceId: 'project.yaml' as const,
    clock: 'project-document-version' as const,
    revision: '1',
    contentHash: 'a'.repeat(64),
  },
};

function makeQuestions() {
  return createReadContextQuestions({
    projectPath: '/proj',
    facts: () => FACTS,
    transaction: async (fn) => fn({} as never),
    write: async () => {
      throw new Error('should not write on invalid choice');
    },
    capture: () => ({
      conversationId: '1',
      workId: 'work-1',
      bindingHash: 'b'.repeat(64),
      input: { entryId: '1', sha256: 'c'.repeat(64) },
      originalInputEntryId: 1,
    }),
    manual: () => {
      throw new Error('unused');
    },
    current: () => {
      throw new Error('unused');
    },
    validateSource: async () => undefined,
  });
}

describe('readContextQuestionErrors — fail-closed codes with actionable diagnostics', () => {
  it('publish rejects includeTargetPublished: true with exact prefix and reason', async () => {
    const questions = makeQuestions();
    const choice: ReadContextChoice = {
      episodeId: 'ep-b',
      selection: {
        version: 1,
        hBoundary: 'target-chapter',
        pov: 'reader',
        includeTargetPublished: true,
      },
    };
    await expect(
      questions.publish({
        operation: { projectPath: '/proj', sessionId: 's1', originalRequestId: 'req-1' },
        toolOccurrence: {
          kind: 'live-tool',
          sourceMessageId: 'pi@1',
          callId: 'c1',
          callIndex: 0,
          toolName: 'ask_author',
        },
        params: { question: 'Scope', readContextChoices: [choice] },
        questionId: 'read-context:q1',
        choices: [choice],
      }),
    ).rejects.toThrow(
      'read-context-invalid-selection: native-question cannot enable includeTargetPublished',
    );
  });

  it('publish rejects missing characterSubjectId with exact prefix and reason', async () => {
    const questions = makeQuestions();
    const choice: ReadContextChoice = {
      episodeId: 'ep-b',
      selection: {
        version: 1,
        hBoundary: 'target-chapter',
        pov: 'character',
        characterSubjectId: 'missing-char-id',
      },
    };
    await expect(
      questions.publish({
        operation: { projectPath: '/proj', sessionId: 's1', originalRequestId: 'req-1' },
        toolOccurrence: {
          kind: 'live-tool',
          sourceMessageId: 'pi@1',
          callId: 'c2',
          callIndex: 0,
          toolName: 'ask_author',
        },
        params: { question: 'Scope', readContextChoices: [choice] },
        questionId: 'read-context:q2',
        choices: [choice],
      }),
    ).rejects.toThrow(
      'read-context-character-subject-unstable: characterSubjectId "missing-char-id" does not match any existing character card id',
    );
  });

  it('distinguishes ordinal mismatch, ambiguous character subjects, unknown episode, and chapter-unresolved', () => {
    expect(() =>
      throwBuildReadContextFailure(
        'invalid-selection',
        {
          episodeId: 'ep-b',
          selection: {
            version: 1,
            hBoundary: 'target-chapter',
            pov: 'reader',
            ordinalDomainRef: { ...ORDINAL_REF, workId: 'other-work' },
            ordinalPoint: '1',
          },
        },
        FACTS,
        'work-1',
      ),
    ).toThrow(
      'read-context-invalid-selection: ordinalDomainRef.workId "other-work" does not match current work "work-1"',
    );

    expect(() =>
      throwBuildReadContextFailure(
        'invalid-selection',
        {
          episodeId: 'ep-b',
          selection: {
            version: 1,
            hBoundary: 'target-chapter',
            pov: 'reader',
            ordinalDomainRef: ORDINAL_REF,
            ordinalPoint: '1',
          },
        },
        FACTS,
        'work-1',
      ),
    ).toThrow(
      'read-context-invalid-selection: ordinalDomainRef "actual-order" (rev domain-1) is not registered for this project',
    );

    expect(() =>
      throwBuildReadContextFailure(
        'character-subject-unstable',
        {
          episodeId: 'ep-b',
          selection: {
            version: 1,
            hBoundary: 'target-chapter',
            pov: 'character',
            characterSubjectId: 'char-lin',
          },
        },
        FACTS,
        'work-1',
      ),
    ).toThrow(
      'read-context-character-subject-unstable: characterSubjectId "char-lin" resolved to 2 subject records (expected 1)',
    );

    expect(() =>
      throwBuildReadContextFailure(
        'unknown-episode',
        {
          episodeId: 'ep-missing',
          selection: { version: 1, hBoundary: 'target-chapter', pov: 'author' },
        },
        FACTS,
        'work-1',
      ),
    ).toThrow('read-context-unknown-episode: "ep-missing" not found in episode_outlines');

    expect(() =>
      throwBuildReadContextFailure(
        'chapter-unresolved',
        {
          episodeId: 'ep-b',
          selection: { version: 1, hBoundary: 'target-chapter', pov: 'author' },
        },
        FACTS,
        'work-1',
      ),
    ).toThrow('read-context-chapter-unresolved: episode "ep-b" does not resolve uniquely');
  });
});
