import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import {
  buildNativeReadContext,
  chapterReadEligibility,
  narrowReadContext,
  nativeReadContextSchema,
  type NativeReadContext,
  type ReadContextSelection,
} from '../src/contracts/read-context';
import { readContextQuestionRefSchema } from '../src/contracts/read-context-question';
import { groundedBeatOccurrenceProjectionSchema } from '../src/contracts/grounded-beat';

function context(
  selection: ReadContextSelection = { version: 1, hBoundary: 'target-chapter', pov: 'author' },
): NativeReadContext {
  const result = buildNativeReadContext({
    selection,
    projectPath: '/owned/project',
    sessionId: 'native',
    workId: 'work',
    originalRequestId: 'original',
    targetEpisodeId: 'c',
    episodeOutlines: [
      { id: 'a', index: 0 },
      { id: 'b', index: 7 },
      { id: 'c', index: 20 },
    ],
    novelChapters: [
      { id: 'chapter-a', sort_order: 0 },
      { id: 'chapter-b', sort_order: 1 },
      { id: 'chapter-c', sort_order: 2 },
    ],
    characterCardIds: ['card'],
    characterSubjects: [{ cardId: 'card', subjectId: 'world-subject' }],
    storyTimeEndByEpisode: [],
    provenance: { source: 'native-question', questionEntryId: '1', answerEntryId: '2' },
    hash: (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex'),
  });
  if (!result.ok) throw new Error(result.reason);
  return structuredClone(result.context);
}

it.each([
  'reader-preedit',
  'character-preedit',
  'reader-whole-book',
  'wrong-actual',
  'cutoff-after-actual',
  'preedit-earlier-cutoff',
  'preedit-no-actual',
  'cutoff-outside-order',
  'duplicate-episode',
] as const)('rejects contradictory transported reading facts: %s', (scenario) => {
  const value = context();
  if (scenario === 'reader-preedit') value.pov = { kind: 'reader' };
  if (scenario === 'character-preedit')
    value.pov = { kind: 'character', subjectId: 'world-subject' };
  if (scenario === 'reader-whole-book') {
    value.h = { kind: 'whole-book-author-plan' };
    value.pov = { kind: 'reader' };
  }
  if (scenario === 'wrong-actual') value.target.targetOrdinal = 1;
  if (scenario === 'cutoff-after-actual') {
    value.target = { episodeId: 'b', chapterId: 'chapter-b', targetOrdinal: 1 };
    value.h = { kind: 'chapter-bounded', targetOrdinal: 2, includeTargetPreEdit: false };
  }
  if (scenario === 'preedit-earlier-cutoff')
    value.h = { kind: 'chapter-bounded', targetOrdinal: 1, includeTargetPreEdit: true };
  if (scenario === 'preedit-no-actual') delete value.target.targetOrdinal;
  if (scenario === 'cutoff-outside-order')
    value.h = { kind: 'chapter-bounded', targetOrdinal: 3, includeTargetPreEdit: false };
  if (scenario === 'duplicate-episode') value.presentationOrder.orderedEpisodeIds[0] = 'c';
  expect(nativeReadContextSchema.safeParse(value).success).toBe(false);
});

it('preserves real builder shapes and the recall consumer lower-H viewport with unchanged target', () => {
  for (const selection of [
    { version: 1, hBoundary: 'target-chapter', pov: 'author' },
    { version: 1, hBoundary: 'target-chapter', pov: 'reader' },
    { version: 1, hBoundary: 'target-chapter', pov: 'character', characterSubjectId: 'card' },
    { version: 1, hBoundary: 'whole-book-author-plan', pov: 'author' },
  ] as const) {
    const parent = context(selection);
    expect(nativeReadContextSchema.parse(parent)).toEqual(parent);
    const child = structuredClone(parent);
    child.h = { kind: 'chapter-bounded', targetOrdinal: 0, includeTargetPreEdit: false };
    expect(child.target).toEqual(parent.target);
    expect(narrowReadContext(parent, child)).toEqual({ ok: true });
    expect(nativeReadContextSchema.parse(child)).toEqual(child);
  }
});

it('an unavailable child H is an empty readable subset, not a usable grant', () => {
  const parent = context();
  const child = structuredClone(parent);
  child.h = { kind: 'unavailable', reason: 'source-unavailable' };
  expect(narrowReadContext(parent, child)).toEqual({ ok: true });
  for (const ordinal of [0, 1, 2])
    expect(chapterReadEligibility(child.h, ordinal).eligible).toBe(false);
});

it('retains the grounded-beat display projection after full-context cross-field refinements', () => {
  const value = context();
  const scope = {
    version: value.version,
    workId: value.workId,
    contextSha256: value.contextSha256,
    h: value.h,
    t: value.t,
    pov: value.pov,
    target: value.target,
  };
  // Its display projection intentionally lacks native identity/order/source fields;
  // constructing it from the full refined schema with .pick would fail at import.
  expect(groundedBeatOccurrenceProjectionSchema.shape.scope.parse(scope)).toEqual(scope);
  expect(nativeReadContextSchema.safeParse(scope).success).toBe(false);
});

const reference = {
  projectPath: '/owned/project',
  sessionId: 'native',
  conversationId: '1',
  entryId: '2',
  questionId: 'read-context:q',
  sha256: 'a'.repeat(64),
};
it.each([
  '0',
  '000',
  '-1',
  '1.0',
  '1e3',
  '9007199254740992',
  '9007199254740993',
  '999999999999999999999999',
])('rejects unsafe positive-number locators before Number: %s', (value) => {
  expect(
    readContextQuestionRefSchema.safeParse({ ...reference, conversationId: value }).success,
  ).toBe(false);
  expect(readContextQuestionRefSchema.safeParse({ ...reference, entryId: value }).success).toBe(
    false,
  );
});
it.each(['1', '42', '00042', '9007199254740991'])(
  'preserves safely representable genuine locator values: %s',
  (value) => {
    expect(
      readContextQuestionRefSchema.parse({ ...reference, conversationId: value, entryId: value }),
    ).toEqual({ ...reference, conversationId: value, entryId: value });
  },
);
