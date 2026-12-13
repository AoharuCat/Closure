import { expect, it } from 'vitest';
import {
  sourceAnnotationCandidateSchema,
  sourceBoundAnnotationSchema,
} from '../src/contracts/source-bound-annotations';

const locator = { quote: 'Beat 2', bodyStart: 0, bodyEnd: 6 };
const time = {
  domain: { workId: 'book', domainId: 'beats', revision: '1' },
  original: { text: 'Beat 2', unit: 'beat', precision: 'ordinal' },
  value: { kind: 'exact', tick: '2', quantum: '1' },
  source: locator,
  basisRefs: [],
};
const span = {
  kind: 'published-source-span',
  version: 1,
  sourceRef: {
    work: { namespace: 'project', registryId: '00001', workId: 'book' },
    domain: 'chapter-file',
    sourceId: 'chapter',
    clock: 'chapter-file-sha',
    revision: 'a'.repeat(64),
  },
  episodeId: 'episode',
  span: {
    coordinateSpace: 'chapter-body-bom-stripped-crlf-lf',
    bodyStart: 0,
    bodyEnd: 6,
    fullStart: 0,
    fullEnd: 6,
    spanSha256: 'b'.repeat(64),
  },
};

it('supports ordinary source-bound assertions with unknown time and independent semantic direction/domain', () => {
  const candidate = sourceAnnotationCandidateSchema.parse({
    id: 'ordinary',
    source: locator,
    worldPatch: {
      patchIndex: 0,
      domain: 'character-belief',
      direction: 'directed',
      perspectiveSubjectId: 'A',
      participants: ['B'],
      predicate: '信任',
    },
  });
  expect(candidate.worldPatch?.time).toBeUndefined();
  const bound = sourceBoundAnnotationSchema.parse({
    id: 'ordinary',
    source: span,
    worldPatch: {
      target: { sliceId: 'episode:200', patchIndex: 0, inputSha256: 'c'.repeat(64) },
      domain: 'character-belief',
      direction: 'directed',
      perspectiveSubjectId: 'A',
      participants: ['B'],
      predicate: '信任',
    },
  });
  expect(bound.worldPatch?.domain).toBe('character-belief');
  expect(bound.worldPatch?.direction).toBe('directed');
  expect(bound.worldPatchTime).toBeUndefined();
  expect(sourceBoundAnnotationSchema.safeParse({ ...bound, source: locator }).success).toBe(false);
});

it('keeps optional patch time distinct from the existing cognition assertions', () => {
  const candidate = sourceAnnotationCandidateSchema.parse({
    id: 'time',
    source: locator,
    worldPatchTime: { patchIndex: 0, time },
  });
  expect(candidate.worldPatchTime?.time.value).toEqual(time.value);
  expect(candidate.cognition).toBeUndefined();
  expect(sourceAnnotationCandidateSchema.safeParse({ id: 'empty', source: locator }).success).toBe(
    false,
  );
  expect(
    sourceAnnotationCandidateSchema.safeParse({
      id: 'old',
      source: locator,
      cognition: {
        characterSubjectId: 'card',
        claim: { subjectId: 'subject', path: '/belief', value: true },
        acquisition: { source: locator },
      },
    }).success,
  ).toBe(true);
});

it('requires an exact nonnegative original patch position and native bound target hash', () => {
  expect(
    sourceAnnotationCandidateSchema.safeParse({
      id: 'bad',
      source: locator,
      worldPatchTime: { patchIndex: -1, time },
    }).success,
  ).toBe(false);
  const bound = {
    id: 'bound',
    source: span,
    worldPatchTime: {
      target: { sliceId: 'episode:200', patchIndex: 3, inputSha256: 'c'.repeat(64) },
      time: { ...time, source: span },
    },
  };
  expect(sourceBoundAnnotationSchema.safeParse(bound).success).toBe(true);
  expect(
    sourceBoundAnnotationSchema.safeParse({
      ...bound,
      worldPatchTime: {
        ...bound.worldPatchTime,
        target: { ...bound.worldPatchTime.target, inputSha256: 'unbound' },
      },
    }).success,
  ).toBe(false);
  expect(
    sourceBoundAnnotationSchema.safeParse({
      ...bound,
      worldPatchTime: { ...bound.worldPatchTime, time },
    }).success,
  ).toBe(false);
});

it('accepts optional epistemicMeta on candidateCognition and boundCognition while preserving strictness', () => {
  const epistemicMeta = {
    acquisitionTier: 'WITNESS' as const,
    requiresAbilities: ['夜视'],
    noticedCue: '门缝里渗出的暗红水渍',
    requiresNoticedCue: true,
    basisFactIds: ['fact-1'],
    sourceSubjectId: 'char-witness',
    fabricatedBySource: false,
    targetFactKey: 'secret-murder',
  };

  const candidate = sourceAnnotationCandidateSchema.parse({
    id: 'cog-cand-epistemic',
    source: locator,
    cognition: {
      characterSubjectId: 'card-a',
      claim: { subjectId: 'subj-1', path: '/knows/secret-murder', value: true },
      acquisition: { source: locator, time },
      epistemicMeta,
    },
  });
  expect(candidate.cognition?.epistemicMeta).toEqual(epistemicMeta);

  const bound = sourceBoundAnnotationSchema.parse({
    id: 'cog-bound-epistemic',
    source: span,
    cognition: {
      characterSubjectId: 'card-a',
      claim: { subjectId: 'subj-1', path: '/knows/secret-murder', value: true },
      acquisition: { source: span, time: { ...time, source: span } },
      disclosure: { source: span, time: { ...time, source: span } },
      epistemicMeta,
    },
  });
  expect(bound.cognition?.epistemicMeta).toEqual(epistemicMeta);

  const legacyBound = sourceBoundAnnotationSchema.parse({
    id: 'cog-bound-legacy',
    source: span,
    cognition: {
      characterSubjectId: 'card-a',
      claim: { subjectId: 'subj-1', path: '/knows/secret-murder', value: true },
      acquisition: { source: span },
    },
  });
  expect(legacyBound.cognition?.epistemicMeta).toBeUndefined();

  expect(
    sourceBoundAnnotationSchema.safeParse({
      ...bound,
      cognition: {
        ...bound.cognition!,
        epistemicMeta: { acquisitionTier: 'INVALID_TIER' },
      },
    }).success,
  ).toBe(false);

  expect(
    sourceAnnotationCandidateSchema.safeParse({
      ...candidate,
      cognition: {
        ...candidate.cognition!,
        unknownExtraField: 'nope',
      },
    }).success,
  ).toBe(false);
});
