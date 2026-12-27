import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import {
  buildNativeReadContext,
  chapterReadEligibility,
  nativeReadContextSchema,
  narrowReadContext,
  readContextSelectionSchema,
  type BuildNativeReadContextInput,
  type ReadContextSelection,
} from '../src';

const graph = { source: 'character-graph', conversationId: '11', actionEntryId: '22' } as const;
function build(selection: ReadContextSelection, extra: Partial<BuildNativeReadContextInput> = {}) {
  return buildNativeReadContext({
    selection,
    projectPath: '/work',
    sessionId: 'graph:11',
    workId: 'book',
    originalRequestId: 'graph-selection:choice',
    targetEpisodeId: 'ep-b',
    episodeOutlines: [
      { id: 'ep-a', index: 0 },
      { id: 'ep-b', index: 8 },
    ],
    novelChapters: [
      { id: 'ch-a', sort_order: 0 },
      { id: 'ch-b', sort_order: 1 },
    ],
    characterCardIds: ['card'],
    characterSubjects: [{ cardId: 'card', subjectId: 'subject' }],
    storyTimeEndByEpisode: [],
    provenance: graph,
    hash: (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex'),
    ...extra,
  });
}
const reader = {
  version: 1,
  hBoundary: 'target-chapter',
  pov: 'reader',
  includeTargetPublished: true,
} as const;

it.each(['reader', 'character'] as const)(
  'admits only the exact published Graph target for %s',
  (pov) => {
    const built = build({
      ...reader,
      pov,
      ...(pov === 'character' ? { characterSubjectId: 'card' } : {}),
    });
    if (!built.ok) throw new Error(built.reason);
    expect(built.context.target).toEqual({
      episodeId: 'ep-b',
      chapterId: 'ch-b',
      targetOrdinal: 1,
    });
    expect(built.context.h).toEqual({
      kind: 'chapter-bounded',
      targetOrdinal: 1,
      includeTargetPreEdit: false,
      includeTargetPublished: true,
    });
    expect(chapterReadEligibility(built.context.h, 1)).toEqual({ eligible: true });
    expect(chapterReadEligibility(built.context.h, 2).eligible).toBe(false);
    expect(
      nativeReadContextSchema.safeParse({
        ...built.context,
        target: { ...built.context.target, chapterId: undefined },
      }).success,
    ).toBe(false);
    expect(
      nativeReadContextSchema.safeParse({
        ...built.context,
        h: { ...built.context.h, targetOrdinal: 0 },
      }).success,
    ).toBe(false);
    expect(
      nativeReadContextSchema.safeParse({
        ...built.context,
        h: { ...built.context.h, includeTargetPreEdit: true },
      }).success,
    ).toBe(false);
  },
);

it.each([
  { source: 'manual-chapter', manualActionId: 'manual' },
  { source: 'native-question', questionEntryId: '11', answerEntryId: '22' },
  { source: 'workbench-answer', questionEntryId: 'q', answerEntryId: 'a', grantedAtMs: 1 },
] as const)('does not grant published-target coverage to $source', (provenance) => {
  expect(build(reader, { provenance })).toEqual({ ok: false, reason: 'invalid-selection' });
});

it('refuses author/pre-edit and whole-work widening while preserving the default target exclusion', () => {
  expect(readContextSelectionSchema.safeParse({ ...reader, pov: 'author' }).success).toBe(false);
  expect(
    readContextSelectionSchema.safeParse({ ...reader, hBoundary: 'whole-book-author-plan' })
      .success,
  ).toBe(false);
  expect(build(reader, { targetEpisodeId: undefined }).ok).toBe(false);
  const parent = build({ version: 1, hBoundary: 'target-chapter', pov: 'reader' }),
    child = build(reader);
  if (!parent.ok || !child.ok) throw new Error('fixture-build-failed');
  expect(chapterReadEligibility(parent.context.h, 1).eligible).toBe(false);
  expect(narrowReadContext(parent.context, child.context)).toEqual({
    ok: false,
    reason: 'h-widened',
  });
  expect(narrowReadContext(child.context, parent.context).ok).toBe(true);
});

it('BUG-P2-16: accepts includeTargetPublished=false and normalizes it identically to omitted', () => {
  for (const selection of [
    { version: 1, hBoundary: 'target-chapter', pov: 'author', includeTargetPublished: false },
    {
      version: 1,
      hBoundary: 'whole-book-author-plan',
      pov: 'author',
      includeTargetPublished: false,
    },
    { version: 1, hBoundary: 'target-chapter', pov: 'reader', includeTargetPublished: false },
    {
      version: 1,
      hBoundary: 'target-chapter',
      pov: 'character',
      characterSubjectId: 'card',
      includeTargetPublished: false,
    },
  ] as const) {
    expect(readContextSelectionSchema.safeParse(selection).success).toBe(true);
  }
  const omitted = build({ version: 1, hBoundary: 'target-chapter', pov: 'reader' });
  const explicitFalse = build({
    version: 1,
    hBoundary: 'target-chapter',
    pov: 'reader',
    includeTargetPublished: false,
  });
  if (!omitted.ok || !explicitFalse.ok) throw new Error('fixture-build-failed');
  expect(explicitFalse.context.h).toEqual(omitted.context.h);
  expect('includeTargetPublished' in explicitFalse.context.h).toBe(false);
  expect(explicitFalse.context.contextSha256).toBe(omitted.context.contextSha256);
  expect(chapterReadEligibility(explicitFalse.context.h, 1).eligible).toBe(false);
  // True still enforces strict author / whole-book rejection.
  expect(readContextSelectionSchema.safeParse({ ...reader, pov: 'author' }).success).toBe(false);
  expect(
    readContextSelectionSchema.safeParse({ ...reader, hBoundary: 'whole-book-author-plan' })
      .success,
  ).toBe(false);
});
