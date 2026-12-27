import { expect, it } from 'vitest';
import { publishWorldGenerationRequestSchema } from '@closure/shared-contracts';
import {
  sourceAnnotationCandidateSchema,
  sourceBoundAnnotationSchema,
  sourceBoundAnnotationsSchema,
} from '@closure/shared-contracts/server';
import {
  groundedBeatReferenceSchema,
  publishedSourceSpanSchema,
  queryPromiseRequestSchema,
  beatOccurrenceQueryFields,
} from '../../../../../../packages/shared-contracts/src/contracts/grounded-beat';
import { parseAxisExtraction } from '@closure/desktop-agent';

const workId = '00000000-0000-4000-8000-000000000001';
const sourceRef = {
  work: { namespace: 'project', workId, registryId: '00123' },
  domain: 'chapter-file',
  sourceId: 'chapter-1',
  clock: 'chapter-file-sha',
  revision: '1'.repeat(64),
} as const;
const source = {
  kind: 'published-source-span',
  version: 1,
  sourceRef,
  episodeId: 'episode-1',
  span: {
    coordinateSpace: 'chapter-body-bom-stripped-crlf-lf',
    bodyStart: 0,
    bodyEnd: 4,
    fullStart: 0,
    fullEnd: 4,
    spanSha256: '2'.repeat(64),
  },
} as const;
const candidate = {
  id: 'local',
  source: { quote: 'A 🦋', bodyStart: 0, bodyEnd: 4 },
  promise: {
    occurrenceId: 'local-occurrence',
    promiseId: 'promise-1',
    kind: 'plant',
    semanticClaim: { conclusion: 'undetermined', basisRefs: [] },
  },
};

it('initializes the public annotation and world publication schemas without a runtime import cycle', () => {
  expect(sourceAnnotationCandidateSchema.parse(candidate)).toEqual(candidate);
  expect(sourceBoundAnnotationSchema.parse({ ...candidate, source })).toMatchObject({
    id: 'local',
    source,
  });
  expect(publishWorldGenerationRequestSchema).toBeDefined();
  expect(
    sourceBoundAnnotationsSchema.safeParse([
      { ...candidate, source },
      { ...candidate, source },
    ]).success,
  ).toBe(false);
});

it('retains explicit extraction annotations and distinguishes old absent output from an explicit empty batch', () => {
  const root = { storyTime: 0, title: 'TEST extraction', patches: [], subjects: [] };
  expect(parseAxisExtraction(JSON.stringify(root), 'physical').sourceAnnotations).toBeUndefined();
  expect(
    parseAxisExtraction(JSON.stringify({ ...root, sourceAnnotations: [] }), 'physical')
      .sourceAnnotations,
  ).toEqual([]);
  expect(
    parseAxisExtraction(JSON.stringify({ ...root, sourceAnnotations: [candidate] }), 'physical')
      .sourceAnnotations,
  ).toEqual([candidate]);
  const badCandidate = { ...candidate, source: { ...candidate.source, bodyEnd: 3 } };
  expect(sourceAnnotationCandidateSchema.safeParse(badCandidate).success).toBe(false);
  expect(
    parseAxisExtraction(JSON.stringify({ ...root, sourceAnnotations: [badCandidate] }), 'physical')
      .sourceAnnotations,
  ).toEqual([]);
  expect(
    parseAxisExtraction(
      JSON.stringify({ ...root, sourceAnnotations: [badCandidate] }),
      'physical',
      'A 🦋!',
    ).sourceAnnotations,
  ).toEqual([candidate]);
});

it('preserves exact large time values and independent event acquisition and disclosure dimensions', () => {
  const eventTime = {
    domain: { workId, domainId: 'actual', revision: '1' },
    original: { text: 'declared tick', unit: 'tick', precision: 'tick' },
    value: { kind: 'exact', tick: '9007199254740993', quantum: '1' },
    source,
    basisRefs: [sourceRef],
  };
  const parsed = sourceBoundAnnotationSchema.parse({
    ...candidate,
    source,
    promise: { ...candidate.promise, eventTime },
    cognition: {
      characterSubjectId: 'character-1',
      claim: { subjectId: 'character-1', path: '/knows/claim', value: true },
      acquisition: { source },
    },
  });
  expect(parsed.promise?.eventTime?.value).toEqual(eventTime.value);
  expect(parsed.cognition?.acquisition?.time).toBeUndefined();
  expect(parsed.cognition?.disclosure).toBeUndefined();
});

it('never accepts a schema-valid published span as a manual original grounding reference', () => {
  expect(publishedSourceSpanSchema.safeParse(source).success).toBe(true);
  expect(groundedBeatReferenceSchema.safeParse(source).success).toBe(false);
});

it('exposes actual progress only on the existing Promise query without changing shared beat or legacy modes', () => {
  expect(queryPromiseRequestSchema.parse({ projection: 'actual-progress' })).toEqual({
    projection: 'actual-progress',
  });
  expect(queryPromiseRequestSchema.parse({})).toEqual({});
  expect(beatOccurrenceQueryFields.projection.safeParse('actual-progress').success).toBe(false);
});

it('requires a concrete JSON proposition for cognition while preserving null as an actual claim value', () => {
  const cognition = {
    characterSubjectId: 'character-1',
    claim: { subjectId: 'item-1', path: '/hidden' },
    acquisition: { source },
  };
  expect(sourceBoundAnnotationSchema.safeParse({ id: 'claim', source, cognition }).success).toBe(
    false,
  );
  expect(
    sourceBoundAnnotationSchema.safeParse({
      id: 'claim',
      source,
      cognition: { ...cognition, claim: { ...cognition.claim, value: undefined } },
    }).success,
  ).toBe(false);
  expect(
    sourceBoundAnnotationSchema.parse({
      id: 'claim',
      source,
      cognition: { ...cognition, claim: { ...cognition.claim, value: null } },
    }).cognition?.claim.value,
  ).toBeNull();
  const locator = candidate.source;
  expect(
    sourceAnnotationCandidateSchema.safeParse({
      id: 'claim',
      source: locator,
      cognition: { ...cognition, acquisition: { source: locator } },
    }).success,
  ).toBe(false);
  expect(
    sourceBoundAnnotationSchema.safeParse({
      id: 'claim',
      source,
      cognition: { ...cognition, claim: { ...cognition.claim, value: { invalid: undefined } } },
    }).success,
  ).toBe(false);
});
