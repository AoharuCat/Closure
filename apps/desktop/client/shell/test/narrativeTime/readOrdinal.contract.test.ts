import { expect, it } from 'vitest';
import {
  buildNativeReadContext,
  narrowReadContext,
  readContextSelectionSchema,
  readOrdinalPointFromNumber,
  storyTimeCeiling,
  sameReadOrdinalDomain,
  type BuildNativeReadContextInput,
  type ReadContextSelection,
  type ReadOrdinalDomainRef,
} from '@closure/shared-contracts';
import { nativeSourceHash } from '../../main/runtime/piDurable/nativeOperationTool';

const ref: ReadOrdinalDomainRef = {
  workId: 'work-one',
  domainId: 'actual-ordinal',
  revision: 'r1',
  registrationSource: {
    work: { namespace: 'project', registryId: '10001', workId: 'work-one' },
    domain: 'project-document',
    sourceId: 'project.yaml',
    clock: 'project-document-version',
    revision: '7',
    contentHash: 'a'.repeat(64),
  },
};
const selection: ReadContextSelection = {
  version: 1,
  hBoundary: 'target-chapter',
  pov: 'character',
  characterSubjectId: 'card-mira',
  ordinalDomainRef: ref,
  ordinalPoint: '9007199254740993',
};
const build = (
  choice: ReadContextSelection,
  overrides: Partial<BuildNativeReadContextInput> = {},
) => {
  const result = buildNativeReadContext({
    selection: choice,
    projectPath: '/project',
    sessionId: 'read',
    workId: ref.workId,
    originalRequestId: 'original',
    targetEpisodeId: 'episode-2',
    episodeOutlines: [
      { id: 'episode-1', index: 0 },
      { id: 'episode-2', index: 5 },
    ],
    novelChapters: [
      { id: 'chapter-1', sort_order: 0 },
      { id: 'chapter-2', sort_order: 1 },
    ],
    characterCardIds: ['card-mira'],
    characterSubjects: [{ cardId: 'card-mira', subjectId: 'world-mira' }],
    ordinalDomainRegistrations: [ref],
    storyTimeEndByEpisode: [],
    provenance: { source: 'native-question', questionEntryId: '1', answerEntryId: '2' },
    hash: nativeSourceHash,
    ...overrides,
  });
  if (!result.ok) throw new Error(result.reason);
  return result.context;
};
it('keeps an explicit actual ordinal point out of the legacy numeric record-order ceiling', () => {
  const context = build(selection);
  expect(context.t).toEqual({
    kind: 'actual-ordinal-bound',
    ordinalDomainRef: ref,
    point: '9007199254740993',
  });
  expect(storyTimeCeiling(context.t)).toBeUndefined();
  expect(context.pov).toEqual({ kind: 'character', cardId: 'card-mira', subjectId: 'world-mira' });
  expect(Object.isFrozen(context.t)).toBe(true);
  expect(
    storyTimeCeiling(
      build({ version: 1, hBoundary: 'target-chapter', pov: 'author', storyTime: 7 }).t,
    ),
  ).toBe(7);
});
it('requires the explicit domain and point pair and refuses legacy storyTime doing double duty', () => {
  expect(
    readContextSelectionSchema.safeParse({ ...selection, ordinalPoint: undefined }).success,
  ).toBe(false);
  expect(
    readContextSelectionSchema.safeParse({ ...selection, ordinalDomainRef: undefined }).success,
  ).toBe(false);
  expect(readContextSelectionSchema.safeParse({ ...selection, storyTime: 3 }).success).toBe(false);
  expect(readContextSelectionSchema.safeParse({ ...selection, ordinalPoint: 3 }).success).toBe(
    false,
  );
});
it('requires the native registered source independently of a schema-valid echoed domain locator', () => {
  expect(() => build(selection, { ordinalDomainRegistrations: undefined })).toThrow(
    'invalid-selection',
  );
  expect(() =>
    build(selection, {
      ordinalDomainRegistrations: [
        { ...ref, registrationSource: { ...ref.registrationSource, contentHash: 'b'.repeat(64) } },
      ],
    }),
  ).toThrow('invalid-selection');
  expect(() => build(selection, { workId: 'different-work' })).toThrow('invalid-selection');
});
it('narrows actual ordinal points only in the same registered source and never gains them from unbound parents', () => {
  const parent = build(selection),
    child = build({ ...selection, ordinalPoint: '9007199254740992' });
  expect(narrowReadContext(parent, child)).toEqual({ ok: true });
  expect(narrowReadContext(child, parent)).toEqual({ ok: false, reason: 't-widened' });
  const unbound = build({
    version: 1,
    hBoundary: 'target-chapter',
    pov: 'character',
    characterSubjectId: 'card-mira',
  });
  const legacy = build({
    version: 1,
    hBoundary: 'target-chapter',
    pov: 'character',
    characterSubjectId: 'card-mira',
    storyTime: 7,
  });
  expect(narrowReadContext(unbound, child)).toEqual({ ok: false, reason: 't-widened' });
  expect(narrowReadContext(legacy, child)).toEqual({ ok: false, reason: 't-widened' });
  expect(narrowReadContext(child, legacy)).toEqual({ ok: false, reason: 't-widened' });
  const changed = structuredClone(child);
  if (changed.t.kind !== 'actual-ordinal-bound') throw new Error('TEST actual');
  changed.t.ordinalDomainRef.registrationSource.revision = '8';
  expect(narrowReadContext(parent, changed)).toEqual({ ok: false, reason: 't-widened' });
});
it('binds domain revision and exact point in the context hash and converts only safe numeric ordinals', () => {
  expect(build(selection).contextSha256).not.toBe(
    build({ ...selection, ordinalPoint: '9007199254740992' }).contextSha256,
  );
  expect(readOrdinalPointFromNumber(Number.MAX_SAFE_INTEGER)).toBe('9007199254740991');
  expect(readOrdinalPointFromNumber(Number.MAX_SAFE_INTEGER + 1)).toBeUndefined();
  expect(readOrdinalPointFromNumber(1.5)).toBeUndefined();
  expect(readOrdinalPointFromNumber(Infinity)).toBeUndefined();
});
it('NORD-V2-1 rejects a copied registration with equal work version and bytes but another native registry identity', () => {
  const copied: ReadOrdinalDomainRef = {
    ...ref,
    registrationSource: {
      ...ref.registrationSource,
      work: { namespace: 'project', workId: ref.workId, registryId: '10002' },
    },
  };
  expect(sameReadOrdinalDomain(ref, copied)).toBe(false);
  expect(() => build({ ...selection, ordinalDomainRef: copied })).toThrow('invalid-selection');
  const copiedContext = build(
    { ...selection, ordinalDomainRef: copied, ordinalPoint: '9007199254740992' },
    { ordinalDomainRegistrations: [copied] },
  );
  expect(narrowReadContext(build(selection), copiedContext)).toEqual({
    ok: false,
    reason: 't-widened',
  });
});
