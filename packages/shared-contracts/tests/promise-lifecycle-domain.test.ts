import { describe, expect, it } from 'vitest';
import {
  promiseEntrySchema,
  promiseRegistrySchema,
  promiseOccurrenceSchema,
  episodeOutlineSchema,
  sceneGraphSchema,
  applyPromiseActions,
  promiseActionSchema,
} from '../src/contracts/creative-fields';
import {
  normalizePromiseProjectInput,
  normalizePromiseRegistryInput,
  PromiseMigrationError,
} from '../src/contracts/foreshadow-migration';
import {
  applyPromiseLifecycleActions,
  promiseLifecycleActionSchema,
  projectPromises,
  projectAcceptedPromiseOccurrences,
  changePromiseArrangement,
  changePromiseAuthorControl,
  restorePromiseAuthorControl,
  promiseAuthorControl,
} from '../src/contracts/promise-projection';
import type {
  PromiseProjectionInput,
  PromiseOccurrenceFact,
  PromiseCoverage,
} from '../src/contracts/promise-projection';
import { nativeReadContextSchema } from '../src/contracts/read-context';
import type {
  SourceRef,
  SourceQualification,
  DerivedQualification,
} from '../src/contracts/source-lifecycle';
import {
  canonicalSourceRefJson,
  derivedQualificationSchema,
} from '../src/contracts/source-lifecycle';

// Explicit domain fixtures only. These are not native acceptance, publication or author grants.
const hash = 'a'.repeat(64);
const work = { namespace: 'project' as const, workId: 'work-a', registryId: '10000' };
const ref = (sourceId: string, domain: SourceRef['domain'] = 'chapter-file'): SourceRef => ({
  work,
  domain,
  sourceId,
  clock:
    domain === 'project-document'
      ? 'project-document-version'
      : domain === 'world-generation'
        ? 'source-generation'
        : 'chapter-file-sha',
  revision: domain === 'project-document' ? '7' : hash,
  contentHash: hash,
});
const current = (source: SourceRef): SourceQualification => ({
  status: 'current',
  expected: source,
  observed: source,
  checkedAtMs: 1,
});
const derived = (source: SourceRef): DerivedQualification => ({
  ...current(ref('accepted-fixture', 'world-generation')),
  product: ref('accepted-fixture', 'world-generation'),
  dependencies: [{ ref: source, qualification: current(source) }],
});
const subject = (id = 'p') =>
  promiseEntrySchema.parse({
    id,
    title: id,
    summary: 'Reader expectation',
    payoffExpectation: 'Whole-line effect',
  });
const plan = (id: string, episodeId = 'e120') => ({
  id,
  promiseId: 'p',
  episodeId,
  kind: 'payoff' as const,
  note: 'Local direction',
});
function fixture(): PromiseProjectionInput {
  const episodes = ['e20', 'e100', 'e120'].map((id, index) =>
    episodeOutlineSchema.parse({ id, index, title: id }),
  );
  const documentRef = ref('project.yaml', 'project-document');
  const scope = nativeReadContextSchema.parse({
    version: 1,
    projectPath: 'fixture-only',
    sessionId: 'session',
    workId: work.workId,
    originalRequestId: 'operation-fixture',
    target: { episodeId: 'e100', targetOrdinal: 1 },
    presentationOrder: { orderedEpisodeIds: episodes.map((row) => row.id), witnessSha256: hash },
    h: { kind: 'whole-book-author-plan' },
    t: { kind: 'unknown', reason: 'No actual T producer in fixture' },
    pov: { kind: 'author' },
    provenance: { source: 'manual-chapter', manualActionId: 'fixture-only' },
    contextSha256: hash,
  });
  return {
    captureId: 'capture-fixture',
    contextSha256: hash,
    scope: { status: 'qualified', context: scope },
    temporalMode: 'textual',
    registry: {
      status: 'available',
      value: promiseRegistrySchema.parse({
        promises: [subject()],
        beats: [{ id: 'legacy-payoff', promiseId: 'p', sceneRef: 's', kind: 'payoff' }],
        arrangements: [plan('a'), plan('b')],
      }),
      source: { ref: documentRef, qualification: current(documentRef) },
    },
    structure: {
      episodes,
      graph: sceneGraphSchema.parse({
        nodes: [
          {
            id: 's',
            storyTime: 9,
            presentationOrder: { chapter: 0, pos: 0 },
            presentationSpans: [
              { episodeId: 'e20', pos: 0 },
              { episodeId: 'e120', pos: 0 },
            ],
          },
        ],
        edges: [],
        lines: [],
      }),
      source: { ref: documentRef, qualification: current(documentRef) },
    },
    selection: {
      captureId: 'capture-fixture',
      contextSha256: hash,
      promiseIds: ['p'],
      qualification: derived(documentRef),
      unresolved: [{ promiseId: 'p', reason: 'related-plot' }],
      omittedEligible: 0,
    },
    occurrences: [],
    semantics: [],
    coverage: [],
    latestAttempt: { status: 'unrun' },
  };
}
function registry(input: PromiseProjectionInput) {
  if (input.registry.status !== 'available') throw new Error('fixture registry absent');
  return input.registry.value;
}
function occurrence(
  input: PromiseProjectionInput,
  id: string,
  kind: 'plant' | 'advance' | 'setback' | 'payoff',
  episodeId = 'e20',
  offset = 1,
) {
  const source = ref(episodeId);
  const row = promiseOccurrenceSchema.parse({
    id,
    promiseId: 'p',
    kind,
    episodeId,
    sceneRef: 's',
    publicationSetId: 'set-fixture',
    groundingRef: {
      version: 1,
      sourceRef: source,
      episodeId,
      candidate: { runId: 'native-run-fixture', chapterId: episodeId, candidateSha256: hash },
      author: {
        kind: 'manual-chapter',
        operation: {
          projectPath: 'fixture-only',
          sessionId: 'session',
          originalRequestId: 'native-operation-fixture',
        },
        inputEntryId: 'input',
        packetSha256: hash,
      },
      landing: { occurrenceKey: 'landing-key-fixture', paramsHash: hash },
      span: {
        coordinateSpace: 'chapter-body-bom-stripped-crlf-lf',
        bodyStart: offset,
        bodyEnd: offset + 3,
        fullStart: offset,
        fullEnd: offset + 3,
        spanSha256: hash,
      },
    },
    semanticClaim: {
      conclusion: kind === 'payoff' ? 'fulfills' : 'no-fulfillment',
      basisRefs: [source],
    },
  });
  registry(input).occurrences!.push(row);
  const fact: PromiseOccurrenceFact = {
    captureId: input.captureId,
    contextSha256: input.contextSha256,
    occurrenceId: id,
    source: current(source),
    publication: derived(source),
    locator: 'exact',
    disclosure: 'included',
    eventTime: { status: 'not-requested' },
    accepted: {
      kind,
      semanticClaim: structuredClone(row.semanticClaim),
      qualification: derived(source),
    },
  };
  input.occurrences.push(fact);
  return row;
}
function coverage(
  input: PromiseProjectionInput,
  completeness: 'complete' | 'partial' = 'complete',
): PromiseCoverage {
  const rows = registry(input).occurrences ?? [];
  const set: PromiseCoverage = {
    captureId: input.captureId,
    contextSha256: input.contextSha256,
    publicationSetId: 'set-fixture',
    operationId: 'publish-operation-fixture',
    recipeRevision: 'recipe-1',
    qualification: derived(ref('e20')),
    completeness,
    promiseIds: ['p'],
    memberIds: rows.map((row) => row.id),
    ranges: [...new Set(rows.map((row) => row.episodeId).concat('e20'))].map((episodeId) => ({
      sourceRef: ref(episodeId),
      episodeId,
      bodyStart: 0,
      bodyEnd: 100,
    })),
  };
  set.qualification.dependencies = set.ranges.map((range) => ({
    ref: range.sourceRef,
    qualification: current(range.sourceRef),
  }));
  input.coverage = [set];
  return set;
}
function fulfilled(input: PromiseProjectionInput) {
  input.semantics = [
    {
      captureId: input.captureId,
      contextSha256: input.contextSha256,
      promiseId: 'p',
      qualification: derived(ref('e20')),
      conclusion: 'fulfills',
      completeness: 'complete',
      supportOccurrenceIds: registry(input).occurrences!.map((row) => row.id),
      unresolvedContradictionIds: [],
    },
  ];
  const definition = ref('project.yaml', 'project-document');
  input.semantics[0].qualification.dependencies = [
    definition,
    ...registry(input).occurrences!.map((row) => row.groundingRef.sourceRef),
  ].map((source) => ({ ref: source, qualification: current(source) }));
}
const entry = (input: PromiseProjectionInput) => projectPromises(input).entries[0];

function publishedFixture() {
  const input = fixture();
  const original = occurrence(input, 'native:publication-occurrence', 'plant');
  coverage(input, 'partial');
  const grounding = original.groundingRef;
  const row = promiseOccurrenceSchema.parse({
    ...original,
    groundingRef: {
      kind: 'published-source-span',
      version: 1,
      sourceRef: grounding.sourceRef,
      episodeId: grounding.episodeId,
      span: grounding.span,
    },
  });
  registry(input).occurrences = [];
  const fact = input.occurrences[0];
  fact.publishedOccurrence = row;
  for (const qualification of [fact.publication, fact.accepted.qualification])
    qualification.dependencies.push({
      ref: input.structure.source.ref,
      qualification: current(input.structure.source.ref),
    });
  return { input, row, fact };
}

function actualPublishedFixture() {
  const result = publishedFixture(),
    { input, row, fact } = result;
  if (
    input.scope.status !== 'qualified' ||
    !('kind' in row.groundingRef) ||
    row.groundingRef.kind !== 'published-source-span'
  )
    throw new Error('fixture');
  const bound = {
    kind: 'actual-ordinal-bound' as const,
    point: '9007199254740993',
    ordinalDomainRef: {
      workId: work.workId,
      domainId: 'accepted-sequence',
      revision: '2',
      registrationSource: input.structure.source.ref,
    },
  };
  input.scope.context.t = bound;
  input.temporalMode = 'as-of-t';
  fact.eventTime = {
    status: 'included',
    qualification: structuredClone(fact.publication),
    bound,
    source: row.groundingRef,
  };
  input.coverage[0].qualification.dependencies.push({
    ref: input.structure.source.ref,
    qualification: current(input.structure.source.ref),
  });
  return { ...result, bound };
}

it('projects bounded accepted history without fabricating a definition, disposition, plan or semantic verdict', () => {
  const { input, row, fact } = actualPublishedFixture();
  if (input.scope.status !== 'qualified') throw new Error('fixture');
  input.scope.context.h = { kind: 'chapter-bounded', targetOrdinal: 1, includeTargetPreEdit: true };
  const setback = structuredClone(fact);
  setback.occurrenceId = 'native:zz-accepted-setback';
  setback.publishedOccurrence = promiseOccurrenceSchema.parse({
    ...row,
    id: setback.occurrenceId,
    kind: 'setback',
    semanticClaim: { ...row.semanticClaim, conclusion: 'conflicted' },
  });
  setback.accepted.kind = 'setback';
  setback.accepted.semanticClaim = setback.publishedOccurrence.semanticClaim;
  const source = input.structure.source,
    scope = input.scope.context;
  const run = () =>
    projectAcceptedPromiseOccurrences({
      captureId: input.captureId,
      contextSha256: input.contextSha256,
      scope,
      documentSource: source,
      occurrences: [fact, setback],
    });
  const output = run();
  expect(output).toMatchObject({
    availability: 'available',
    entries: [
      {
        subject: { id: 'p' },
        occurrences: [
          { id: row.id, kind: 'plant' },
          { id: setback.occurrenceId, kind: 'setback' },
        ],
        progress: {
          stage: 'echoed',
          fulfillment: 'unknown',
          coverage: 'unknown',
          extent: 'lower-bound',
        },
      },
    ],
  });
  expect(output.entries[0].subject).toEqual({ id: 'p' });
  expect(output.entries[0]).not.toHaveProperty('disposition');
  expect(output.entries[0]).not.toHaveProperty('arrangements');
  expect(output.gaps).toEqual(
    expect.arrayContaining([
      'promise-author-definitions-unavailable',
      'actual-coverage-incomplete',
      'semantic-unverified',
    ]),
  );
  fact.eventTime.bound = { ...fact.eventTime.bound!, point: '9007199254740992' };
  expect(run().entries[0].occurrences.map((value) => value.id)).toEqual([setback.occurrenceId]);
  setback.disclosure = 'unknown';
  expect(run().entries).toEqual([]);
});

it('actual as-of admits accepted occurrences under the exact registered domain/revision/string point', () => {
  const { input, row, bound } = actualPublishedFixture();
  const result = projectPromises(input);
  expect(result.scope?.t).toEqual(bound);
  expect(result.entries[0]).toMatchObject({
    occurrences: [row],
    progress: { stage: 'planted', fulfillment: 'unknown', coverage: 'incomplete' },
  });
  expect(result.basisRefs).toContainEqual(bound.ordinalDomainRef.registrationSource);
  expect(result.basisRefs).toContainEqual(row.groundingRef.sourceRef);
});

it.each([
  'point',
  'domain',
  'revision',
  'registration',
  'missing-bound',
  'missing-source',
  'publication',
  'source-revision',
] as const)('actual as-of withholds an unbound or mismatched event-time proof: %s', (change) => {
  const { input, fact } = actualPublishedFixture();
  fact.eventTime = structuredClone(fact.eventTime);
  const time = fact.eventTime;
  if (change === 'point') time.bound!.point = '9007199254740992';
  if (change === 'domain') time.bound!.ordinalDomainRef.domainId = 'other-sequence';
  if (change === 'revision') time.bound!.ordinalDomainRef.revision = '3';
  if (change === 'registration') time.bound!.ordinalDomainRef.registrationSource.revision = '8';
  if (change === 'missing-bound') delete time.bound;
  if (change === 'missing-source') delete time.source;
  if (change === 'publication') {
    const product = { ...time.qualification!.product, sourceId: 'unrelated-publication' };
    time.qualification = { ...time.qualification!, product, expected: product, observed: product };
  }
  if (change === 'source-revision') time.source!.sourceRef.revision = 'b'.repeat(64);
  expect(entry(input)).toMatchObject({
    occurrences: [],
    progress: { stage: 'unknown', fulfillment: 'unknown' },
  });
  expect(projectPromises(input).gaps).toContain('occurrence-ineligible');
});

it('actual as-of preserves the accepted history and contradiction instead of retaining only the last role', () => {
  const { input, row, fact } = actualPublishedFixture();
  const setback = promiseOccurrenceSchema.parse({
    ...row,
    id: 'native:counterevidence',
    kind: 'setback',
    groundingRef: {
      ...row.groundingRef,
      span: { ...row.groundingRef.span, bodyStart: 10, bodyEnd: 13, fullStart: 10, fullEnd: 13 },
    },
    semanticClaim: { conclusion: 'conflicted', basisRefs: [row.groundingRef.sourceRef] },
  });
  const second = structuredClone(fact);
  second.occurrenceId = setback.id;
  second.publishedOccurrence = setback;
  second.accepted = {
    kind: setback.kind,
    semanticClaim: setback.semanticClaim,
    qualification: second.publication,
  };
  input.occurrences.push(second);
  input.coverage[0].memberIds.push(setback.id);
  input.semantics = [
    {
      captureId: input.captureId,
      contextSha256: input.contextSha256,
      promiseId: 'p',
      qualification: structuredClone(fact.publication),
      conclusion: 'fulfills',
      completeness: 'partial',
      supportOccurrenceIds: [row.id],
      unresolvedContradictionIds: [setback.id],
    },
  ];
  expect(entry(input)).toMatchObject({
    occurrences: [row, setback],
    progress: { stage: 'echoed', fulfillment: 'conflicted' },
  });
});

it('Package B consumes one qualified native payload without modifying its exact author registry source', () => {
  const { input, row } = publishedFixture();
  const before = structuredClone(input.registry);
  expect(entry(input)).toMatchObject({
    occurrences: [row],
    progress: { stage: 'planted', coverage: 'incomplete', fulfillment: 'unknown' },
  });
  expect(input.registry).toEqual(before);
});
it('Package B refuses native payload and author row identity collisions without overwriting either', () => {
  const { input, row } = publishedFixture();
  registry(input).occurrences!.push({ ...row, kind: 'payoff' });
  const before = structuredClone(input);
  expect(projectPromises(input)).toMatchObject({
    availability: 'unavailable',
    entries: [],
    gaps: ['occurrence-ineligible'],
  });
  expect(input).toEqual(before);
});
it('Package B requires accepted payload source definition and publication identity independently', () => {
  const { input, fact } = publishedFixture();
  fact.accepted.qualification = { ...fact.accepted.qualification, status: 'unavailable' };
  expect(projectPromises(input).availability).toBe('unavailable');
  const wrong = publishedFixture();
  wrong.fact.publishedOccurrence!.id = 'lookalike-other-id';
  expect(projectPromises(wrong.input).availability).toBe('unavailable');
  const missingDefinition = publishedFixture();
  missingDefinition.fact.publication.dependencies = [];
  expect(projectPromises(missingDefinition.input).availability).toBe('unavailable');
});
it('Package B cannot treat a published-span source row alone as accepted role knowledge or actual time', () => {
  const { input, row } = publishedFixture();
  registry(input).occurrences!.push(row);
  input.occurrences = [];
  input.coverage = [];
  expect(entry(input)).toMatchObject({
    occurrences: [],
    progress: { stage: 'unknown', fulfillment: 'unknown', coverage: 'unknown' },
  });
});
it('Package B rejects foreign-product coverage and does not turn an unrelated complete empty batch into true zero', () => {
  const { input } = publishedFixture();
  const empty = structuredClone(input.coverage[0]);
  empty.memberIds = [];
  empty.completeness = 'complete';
  empty.publicationSetId = 'unrelated';
  input.coverage.push(empty);
  expect(entry(input).progress).toMatchObject({ stage: 'planted', coverage: 'incomplete' });
  const wrong = publishedFixture();
  wrong.input.coverage[0].qualification.product.revision = 'b'.repeat(64);
  wrong.input.coverage[0].qualification.expected = wrong.input.coverage[0].qualification.product;
  wrong.input.coverage[0].qualification.observed = wrong.input.coverage[0].qualification.product;
  expect(entry(wrong.input).progress).toMatchObject({ stage: 'unknown', coverage: 'unknown' });
});

describe('corresponding backend review repairs (source-defined, awaiting released runtime)', () => {
  it('CR1 refuses ambiguous forward and inverse controls without losing either legacy subject', () => {
    const value = registry(fixture());
    value.promises.push({ ...subject(), title: 'Distinct legacy row' });
    const before = structuredClone(value);
    const control = promiseAuthorControl(value.promises[0]);
    expect(() => changePromiseAuthorControl(value, 'p', control, 'close')).toThrow(
      'promise-control/ambiguous',
    );
    expect(() => restorePromiseAuthorControl(value, 'p', control, control)).toThrow(
      'promise-control/ambiguous',
    );
    expect(value).toEqual(before);
  });
  it('CR2 requires the current definition dependency after expectation/source revision changes', () => {
    const input = fixture();
    occurrence(input, 'o', 'payoff');
    coverage(input);
    fulfilled(input);
    expect(entry(input).progress.fulfillment).toBe('fulfills');
    if (input.registry.status !== 'available') throw new Error('missing fixture');
    const next = { ...input.registry.source.ref, revision: '8', contentHash: 'b'.repeat(64) };
    input.registry.value.promises[0].payoffExpectation = 'New whole-line effect';
    input.registry.source = { ref: next, qualification: current(next) };
    input.structure.source = input.registry.source;
    input.selection.qualification = derived(next);
    expect(entry(input).progress.fulfillment).toBe('unknown');
    expect(projectPromises(input).gaps).toContain('semantic-unverified');
    input.semantics[0].qualification.dependencies.push({ ref: next, qualification: current(next) });
    expect(entry(input).progress.fulfillment).toBe('fulfills');
  });
  it('CR3 does not upgrade partial payoff support through an unrelated complete empty set', () => {
    const input = fixture();
    occurrence(input, 'o', 'payoff');
    const partial = coverage(input, 'partial');
    fulfilled(input);
    input.coverage.push({
      ...structuredClone(partial),
      publicationSetId: 'unrelated-empty',
      completeness: 'complete',
      memberIds: [],
    });
    expect(entry(input)).toMatchObject({
      disposition: 'active',
      progress: { coverage: 'incomplete', fulfillment: 'unknown' },
    });
    partial.completeness = 'complete';
    expect(entry(input).disposition).toBe('automatic-fulfilled');
  });
  it('CR3 residual requires the complete publication itself to ground every actual occurrence', () => {
    const valid = fixture();
    occurrence(valid, 'o', 'payoff', 'e20', 1);
    coverage(valid);
    fulfilled(valid);
    expect(entry(valid)).toMatchObject({
      disposition: 'automatic-fulfilled',
      progress: { coverage: 'complete' },
    });

    const input = fixture();
    occurrence(input, 'o', 'payoff', 'e20', 1);
    const partial = coverage(input, 'partial');
    fulfilled(input);
    const noncovering = structuredClone(partial);
    noncovering.completeness = 'complete';
    noncovering.ranges[0] = { ...noncovering.ranges[0], bodyEnd: 0 };
    input.coverage.push(noncovering);
    expect(entry(input)).toMatchObject({
      disposition: 'active',
      progress: { coverage: 'incomplete', fulfillment: 'unknown' },
    });

    const differentProduct = structuredClone(noncovering);
    differentProduct.ranges[0].bodyEnd = 100;
    const product = structuredClone(differentProduct.qualification.product);
    product.revision = 'b'.repeat(64);
    product.contentHash = 'c'.repeat(64);
    differentProduct.qualification.product = product;
    differentProduct.qualification.expected = product;
    differentProduct.qualification.observed = product;
    input.coverage[1] = differentProduct;
    expect(entry(input)).toMatchObject({
      disposition: 'active',
      progress: { coverage: 'incomplete', fulfillment: 'unknown' },
    });
  });
  it.each(['revision', 'foreign-work', 'absent-dependency'] as const)(
    'CR4 rejects an unsupported complete-zero range: %s',
    (change) => {
      const input = fixture();
      const set = coverage(input);
      const unsupported = structuredClone(set.ranges[0].sourceRef);
      if (change === 'revision') unsupported.revision = 'b'.repeat(64);
      else if (change === 'foreign-work') unsupported.work = { ...work, workId: 'foreign' };
      else set.qualification.dependencies = [];
      set.ranges[0].sourceRef = unsupported;
      const output = projectPromises(input);
      expect(output.coverage).toEqual([]);
      expect(output.entries[0].progress.stage).toBe('unknown');
      if (change !== 'absent-dependency') expect(output.basisRefs).not.toContainEqual(unsupported);
    },
  );
  it.each(['constructor', '__proto__', 'toString'])(
    'CR5 excludes foreign member ownership, including imported ID %s',
    (id) => {
      const input = fixture();
      const row = occurrence(input, id, 'plant');
      coverage(input);
      registry(input).promises.push(subject('excluded'));
      row.promiseId = 'excluded';
      const output = projectPromises(input);
      expect(output.coverage).toEqual([]);
      expect(output.entries).toHaveLength(1);
      expect(output.entries[0].occurrences).toEqual([]);
      expect(output.gaps).not.toContain('occurrence-ineligible');
    },
  );
  it.each([Infinity, -Infinity, NaN, -1, 0.5, Number.MAX_SAFE_INTEGER + 1])(
    'CR10 rejects malformed range coordinates %s',
    (coordinate) => {
      const input = fixture();
      coverage(input).ranges[0].bodyEnd = coordinate;
      expect(projectPromises(input).coverage).toEqual([]);
      expect(entry(input).progress.stage).toBe('unknown');
    },
  );
  it('CR11 reports rejected occurrence and present-but-unsupported semantic joins', () => {
    const input = fixture();
    occurrence(input, 'o', 'payoff');
    coverage(input);
    fulfilled(input);
    input.occurrences[0].locator = 'ambiguous';
    expect(projectPromises(input).gaps).toEqual(
      expect.arrayContaining(['occurrence-ineligible', 'semantic-unverified']),
    );
    input.occurrences[0].locator = 'exact';
    input.semantics[0].qualification.dependencies = [];
    expect(projectPromises(input).gaps).toContain('semantic-unverified');
    input.selection.promiseIds = [];
    expect(projectPromises(input).gaps).toEqual([]);
  });
  it('CR12 keeps unknown T complete-zero unavailable while textual zero remains valid', () => {
    const input = fixture();
    coverage(input);
    input.temporalMode = 'as-of-t';
    expect(entry(input).progress).toMatchObject({ stage: 'unknown', coverage: 'unknown' });
    input.temporalMode = 'textual';
    expect(entry(input).progress.stage).toBe('unplanted');
  });
  it('CR13 requires actual grounding dependency even when the accepted claim basis is empty', () => {
    const input = fixture();
    const row = occurrence(input, 'o', 'plant');
    coverage(input);
    row.semanticClaim.basisRefs = [];
    input.occurrences[0].accepted.semanticClaim.basisRefs = [];
    input.occurrences[0].accepted.qualification = derived(ref('unrelated'));
    expect(entry(input).occurrences).toEqual([]);
    expect(projectPromises(input).gaps).toContain('occurrence-ineligible');
    input.occurrences[0].accepted.qualification = derived(row.groundingRef.sourceRef);
    expect(entry(input).occurrences).toHaveLength(1);
  });
  it('CR14 refuses unsupported partial semantics and accepts qualified partial support', () => {
    const input = fixture();
    occurrence(input, 'o', 'plant');
    coverage(input);
    fulfilled(input);
    input.semantics[0].conclusion = 'partial';
    input.semantics[0].supportOccurrenceIds = [];
    expect(entry(input).progress.fulfillment).toBe('unknown');
    input.semantics[0].supportOccurrenceIds = ['o'];
    expect(entry(input).progress.fulfillment).toBe('partial');
  });
  it('CR15 compares distinct cyclic YAML object/array aliases and refuses real unequal collisions', () => {
    const left: Record<string, unknown> = { label: 'kept' };
    left.self = left;
    left.rows = [left];
    const right: Record<string, unknown> = { label: 'kept' };
    right.self = right;
    right.rows = [right];
    const input = {
      promise_registry: { ...registry(fixture()), legacyForeshadowRegistry: left },
      foreshadow_registry: right,
    };
    const output = normalizePromiseProjectInput(input);
    const raw = (output.promise_registry as { legacyForeshadowRegistry: typeof right })
      .legacyForeshadowRegistry;
    expect(raw.self).toBe(raw);
    expect(raw.label).toBe('kept');
    expect(input.foreshadow_registry).toBe(right);
    right.label = 'different';
    expect(() => normalizePromiseProjectInput(input)).toThrow(PromiseMigrationError);
    try {
      normalizePromiseProjectInput(input);
    } catch (error) {
      expect((error as PromiseMigrationError).diagnostics[0].message).toContain('collision');
    }
  });
  it('CR17 strips future author instructions at the backend boundary without mutating the registry', () => {
    const input = fixture();
    registry(input).promises[0].notes = 'Future author-only note';
    if (input.scope.status !== 'qualified') throw new Error('missing fixture scope');
    input.scope.context.h = {
      kind: 'chapter-bounded',
      targetOrdinal: 1,
      includeTargetPreEdit: false,
    };
    expect(entry(input).subject).not.toHaveProperty('payoffExpectation');
    expect(entry(input).subject).not.toHaveProperty('notes');
    expect(registry(input).promises[0].notes).toBe('Future author-only note');
    input.scope.context.h = { kind: 'whole-book-author-plan' };
    expect(entry(input).subject.notes).toBe('Future author-only note');
  });
});

describe('derived product revision joins', () => {
  it.each(['selection', 'accepted-role', 'semantic', 'publication-set', 'event-time'] as const)(
    'rejects product revisions detached from current qualification: %s',
    (lane) => {
      const input = fixture();
      occurrence(input, 'o', 'payoff');
      coverage(input);
      fulfilled(input);
      const detach = (qualification: DerivedQualification) => {
        qualification.product.revision = 'b'.repeat(64);
        // Existing shared schema validates expected/observed currentness and product identity,
        // leaving the consuming join responsible for binding the actual product revision.
        expect(derivedQualificationSchema.safeParse(qualification).success).toBe(true);
      };
      if (lane === 'selection') detach(input.selection.qualification);
      else if (lane === 'accepted-role') detach(input.occurrences[0].accepted.qualification);
      else if (lane === 'semantic') detach(input.semantics[0].qualification);
      else if (lane === 'publication-set') {
        // Matching the two stale product refs must not defeat their currentness join.
        detach(input.coverage[0].qualification);
        detach(input.occurrences[0].publication);
      } else {
        input.temporalMode = 'as-of-t';
        if (input.scope.status === 'qualified')
          input.scope.context.t = { kind: 'ordinal-bound', ceiling: 10 };
        input.occurrences[0].eventTime = { status: 'included', qualification: derived(ref('e20')) };
        detach(input.occurrences[0].eventTime.qualification!);
      }
      const output = projectPromises(input);
      if (lane === 'selection') expect(output.entries).toEqual([]);
      else {
        expect(output.entries[0].progress.fulfillment).toBe('unknown');
        expect(output.entries[0].disposition).toBe('active');
        if (lane !== 'semantic') expect(output.entries[0].occurrences).toEqual([]);
      }
    },
  );
});

describe('projection provenance', () => {
  it('records the consumed qualified basis without excluded Promise dependencies', () => {
    const input = fixture();
    occurrence(input, 'o', 'payoff');
    coverage(input);
    fulfilled(input);
    input.semantics[0].qualification.dependencies.push({
      ref: ref('e100'),
      qualification: current(ref('e100')),
    });
    registry(input).promises.push(subject('excluded'));
    input.semantics.push({
      captureId: input.captureId,
      contextSha256: input.contextSha256,
      promiseId: 'excluded',
      qualification: derived(ref('excluded-source')),
      conclusion: 'fulfills',
      completeness: 'complete',
      supportOccurrenceIds: [],
      unresolvedContradictionIds: [],
    });
    const output = projectPromises(input);
    expect(output.entries).toHaveLength(1);
    expect(output.entries[0].progress.fulfillment).toBe('fulfills');
    expect(output.basisRefs).toEqual(
      expect.arrayContaining([
        ref('project.yaml', 'project-document'),
        ref('e20'),
        ref('e100'),
        input.selection.qualification.product,
      ]),
    );
    expect(new Set(output.basisRefs.map(canonicalSourceRefJson)).size).toBe(
      output.basisRefs.length,
    );
    expect(output.basisRefs.some((row) => row.sourceId === 'excluded-source')).toBe(false);
  });
});

describe('lossless Promise migration boundary', () => {
  it('retains legacy fields, row order, duplicate natural keys and origin uncertainty without fabricating evidence', () => {
    const old = {
      promises: [
        subject('open'),
        { ...subject('closed'), status: 'fulfilled' },
        { ...subject('gone'), status: 'abandoned' },
      ],
      beats: [
        { id: 'one', promiseId: 'open', sceneRef: 's', kind: 'plant', grounding: 'original' },
        { id: 'two', promiseId: 'open', sceneRef: 's', kind: 'payoff' },
      ],
      version: 9,
      updatedBy: 'user',
    };
    const original = structuredClone(old);
    const normalized = normalizePromiseRegistryInput(old);
    expect(old).toEqual(original);
    expect(normalized.beats).toEqual(old.beats);
    expect(
      normalized.promises.map((row) => [row.id, row.status, row.statusOrigin, row.paused]),
    ).toEqual([
      ['open', 'open', 'legacy-unknown', false],
      ['closed', 'fulfilled', 'legacy-unknown', false],
      ['gone', 'abandoned', 'legacy-unknown', false],
    ]);
    expect(normalized).toMatchObject({
      version: 9,
      updatedBy: 'user',
      arrangements: [],
      occurrences: [],
    });
    expect(normalizePromiseRegistryInput(normalized)).toEqual(normalized);
  });
  it('preserves retired raw fields and invalid rows with the established target-only mapping', () => {
    const raw = {
      items: [
        {
          id: 'p',
          title: 'Old',
          content: 'Expected',
          status: 'partially_resolved',
          plant_ref: 's',
          target_resolve_ref: 's',
          strength: 7,
          source_memory_id: 'memory',
          notes: 'Original',
        },
        { broken: true },
      ],
      version: 5,
      updatedBy: 'sync',
      extra: { intact: true },
    };
    const normalized = normalizePromiseProjectInput({ foreshadow_registry: raw });
    const value = normalized.promise_registry as ReturnType<typeof promiseRegistrySchema.parse>;
    expect(value.legacyForeshadowRegistry).toEqual(raw);
    expect(value.promises[0]).toMatchObject({
      id: 'p',
      status: 'fulfilled',
      statusOrigin: 'legacy-unknown',
    });
    expect(value.beats).toHaveLength(1);
    expect(value.beats[0]).toMatchObject({ id: 'p::s', kind: 'payoff' });
    expect(value.occurrences).toEqual([]);
    expect(value.arrangements).toEqual([]);
    expect(normalized).not.toHaveProperty('foreshadow_registry');
    expect(normalizePromiseProjectInput(normalized)).toEqual(normalized);
  });
  it.each([null, 42, 'retired scalar', { invalid: ['row'] }])(
    'preserves a retired malformed payload %j',
    (raw) => {
      const normalized = normalizePromiseProjectInput({ foreshadow_registry: raw });
      expect(
        (normalized.promise_registry as Record<string, unknown>).legacyForeshadowRegistry,
      ).toEqual(raw);
    },
  );
  it('preserves Promise precedence and refuses a raw payload collision with the original input attached', () => {
    const value = registry(fixture());
    const input = { promise_registry: value, foreshadow_registry: { items: [{ invalid: true }] } };
    const normalized = normalizePromiseProjectInput(input);
    expect((normalized.promise_registry as typeof value).promises).toEqual(value.promises);
    const collision = { ...input, promise_registry: { ...value, legacyForeshadowRegistry: null } };
    try {
      normalizePromiseProjectInput(collision);
      throw new Error('Expected refusal');
    } catch (error) {
      expect(error).toBeInstanceOf(PromiseMigrationError);
      expect((error as PromiseMigrationError).original).toEqual(collision);
      expect((error as Error).message).toContain('collision');
    }
  });
  it.each([
    { paused: true },
    { statusOrigin: 'author', paused: true },
    { statusOrigin: 'bogus' },
    { paused: null },
    { paused: undefined },
  ])('validates supplied controls without replacing %j', (controls) => {
    const input = { promises: [{ ...subject(), status: 'fulfilled', ...controls }] };
    expect(() => normalizePromiseRegistryInput(input)).toThrow(PromiseMigrationError);
  });
  it.each([
    { arrangements: null },
    { arrangements: undefined },
    { occurrences: 'bad' },
    { arrangements: [plan('a'), plan('a')] },
    { arrangements: [{ ...plan('a'), promiseId: 'missing' }] },
  ])('refuses supplied corrupt separated data %j', (supplied) => {
    expect(() => normalizePromiseRegistryInput({ promises: [subject()], ...supplied })).toThrow(
      PromiseMigrationError,
    );
  });
  it('validates occurrence identity, owner, presentation and optional arrangement linkage', () => {
    const input = fixture();
    const row = occurrence(input, 'o', 'plant');
    const value = registry(input);
    expect(promiseRegistrySchema.safeParse({ ...value, occurrences: [row, row] }).success).toBe(
      false,
    );
    expect(
      promiseRegistrySchema.safeParse({ ...value, occurrences: [{ ...row, promiseId: 'missing' }] })
        .success,
    ).toBe(false);
    expect(
      promiseRegistrySchema.parse({ ...value, occurrences: [{ ...row, arrangementId: 'missing' }] })
        .occurrences[0].arrangementId,
    ).toBe('missing');
    expect(promiseRegistrySchema.parse(value).occurrences[0]).not.toHaveProperty('arrangementId');
    expect(
      promiseRegistrySchema.safeParse({
        ...value,
        promises: [...value.promises, subject('other')],
        arrangements: [{ ...plan('foreign'), promiseId: 'other' }],
        occurrences: [{ ...row, arrangementId: 'foreign' }],
      }).success,
    ).toBe(false);
    expect(promiseOccurrenceSchema.safeParse({ ...row, episodeId: 'e120' }).success).toBe(false);
  });
});

describe('stable arrangements and explicit author controls', () => {
  it('removes one arrangement while retaining occurrence history and never rebinding a missing reference', () => {
    const input = fixture();
    const row = occurrence(input, 'o', 'plant');
    row.arrangementId = 'a';
    coverage(input);
    const value = registry(input);
    const a = value.arrangements![0];
    expect(entry(input).arrangementLinks).toEqual([
      { occurrenceId: 'o', arrangementId: 'a', status: 'present' },
    ]);
    const removed = changePromiseArrangement(value, 'a', a, undefined);
    expect(removed.occurrences).toEqual(value.occurrences);
    expect(removed.arrangements).toEqual([value.arrangements![1]]);
    input.registry = {
      ...(input.registry as Extract<PromiseProjectionInput['registry'], { status: 'available' }>),
      value: removed,
    };
    expect(entry(input).arrangementLinks).toEqual([
      { occurrenceId: 'o', arrangementId: 'a', status: 'unresolved' },
    ]);
    expect(entry(input).occurrences[0].arrangementId).toBe('a');
    expect(entry(input).progress.stage).toBe('planted');
    const other = { ...removed, promises: [...removed.promises, subject('other')] };
    expect(() =>
      changePromiseArrangement(other, 'a', undefined, { ...a, promiseId: 'other' }),
    ).toThrow('Conflicting arrangement owner');
    const restored = changePromiseArrangement(removed, 'a', undefined, a);
    expect(restored.occurrences).toEqual(value.occurrences);
    expect(restored.arrangements!.find((plan) => plan.id === 'a')).toEqual(a);
    expect(registry(input).occurrences![0].arrangementId).toBe('a');
  });
  it('binds/unbinds/moves one id without replacing other arrangements or actuals', () => {
    const input = fixture();
    const before = registry(input);
    const a = before.arrangements![0];
    const bound = changePromiseArrangement(before, 'a', a, { ...a, sceneRef: 's' });
    input.registry = {
      ...(input.registry as Extract<PromiseProjectionInput['registry'], { status: 'available' }>),
      value: bound,
    };
    expect(entry(input).arrangements.map((row) => row.binding)).toEqual(['bound', 'chapter-only']);
    const unbound = changePromiseArrangement(bound, 'a', bound.arrangements![0], a);
    const moved = changePromiseArrangement(unbound, 'a', a, {
      ...a,
      episodeId: 'e100',
      sceneRef: 's',
    });
    input.registry = { ...input.registry, value: moved } as typeof input.registry;
    expect(entry(input).arrangements[0]).toMatchObject({
      arrangement: { id: 'a', note: a.note, episodeId: 'e100' },
      binding: 'unresolved',
    });
    expect(moved.arrangements![1]).toEqual(before.arrangements![1]);
    expect(moved.occurrences).toEqual(before.occurrences);
    expect(() => changePromiseArrangement(moved, 'a', a, a)).toThrow('conflict');
  });
  it('retains deleted target references and follows the selected M:N episode after reorder', () => {
    const input = fixture();
    registry(input).arrangements![0].sceneRef = 's';
    expect(entry(input).arrangements[0].binding).toBe('bound');
    input.structure.graph.nodes = [];
    expect(entry(input).arrangements[0].binding).toBe('unresolved');
    expect(registry(input).arrangements![0].id).toBe('a');
    const reordered = fixture();
    reordered.structure.episodes.reverse().forEach((row, index) => {
      row.index = index;
    });
    if (reordered.scope.status === 'qualified')
      reordered.scope.context.presentationOrder.orderedEpisodeIds =
        reordered.structure.episodes.map((row) => row.id);
    expect(entry(reordered).arrangements[0].arrangement.episodeId).toBe('e120');
  });
  it('preserves manual state and supports exact inverse/conflict without touching evidence', () => {
    const input = fixture();
    const value = registry(input);
    const initial = promiseAuthorControl(value.promises[0]);
    const paused = changePromiseAuthorControl(value, 'p', initial, 'pause');
    expect(paused.registry.promises[0]).toMatchObject({
      status: 'open',
      statusOrigin: 'author',
      paused: true,
    });
    const closed = changePromiseAuthorControl(
      paused.registry,
      'p',
      promiseAuthorControl(paused.registry.promises[0]),
      'close',
    );
    expect(() =>
      changePromiseAuthorControl(
        closed.registry,
        'p',
        promiseAuthorControl(closed.registry.promises[0]),
        'resume',
      ),
    ).toThrow('reopen-required');
    const restored = restorePromiseAuthorControl(
      paused.registry,
      'p',
      promiseAuthorControl(paused.registry.promises[0]),
      paused.inverse,
    );
    expect(promiseAuthorControl(restored.promises[0])).toEqual(initial);
    expect(restored.occurrences).toEqual(value.occurrences);
    expect(() => restorePromiseAuthorControl(closed.registry, 'p', initial, initial)).toThrow(
      'conflict',
    );
  });
  it('rejects model close/pause controls and never auto-synchronizes author status from legacy payoff', () => {
    expect(
      promiseActionSchema.safeParse({
        type: 'add_promise',
        promise: { id: 'p', title: 'x', summary: 'x', status: 'fulfilled' },
      }).success,
    ).toBe(false);
    expect(
      promiseActionSchema.safeParse({
        type: 'add_promise',
        promise: { id: 'p', title: 'x', summary: 'x', paused: true },
      }).success,
    ).toBe(false);
    const value = applyPromiseActions(promiseRegistrySchema.parse({}), [
      {
        type: 'add_promise',
        promise: { id: 'p', title: 'x', summary: 'x' },
        firstBeat: { sceneRef: 's', kind: 'payoff' },
      },
    ]);
    expect(value.promises[0]).toMatchObject({
      status: 'open',
      statusOrigin: 'initial',
      paused: false,
    });
    expect(applyPromiseActions(value, []).promises).toEqual(value.promises);
  });
});

describe('qualified-input projection (fixtures, not native acceptance)', () => {
  it('never promotes planned/legacy payoff or legacy fulfilled into actual progress', () => {
    const input = fixture();
    expect(entry(input).progress).toMatchObject({
      stage: 'unknown',
      fulfillment: 'unknown',
      coverage: 'unknown',
    });
    registry(input).promises[0].status = 'fulfilled';
    expect(entry(input)).toMatchObject({
      disposition: 'legacy-closure-unverified',
      progress: { fulfillment: 'unknown' },
    });
  });
  it.each(['missing', 'unrun', 'failed', 'partial', 'cancelled', 'complete'] as const)(
    'keeps latest %s distinct from successful coverage',
    (status) => {
      const input = fixture();
      input.latestAttempt = { status };
      const output = projectPromises(input);
      expect(output.latestAttempt.status).toBe(status);
      expect(output.entries[0].progress.stage).toBe('unknown');
    },
  );
  it('only asserts known zero for current complete range; partial positives remain a lower bound', () => {
    const input = fixture();
    coverage(input);
    expect(entry(input).progress).toMatchObject({ stage: 'unplanted', extent: 'complete' });
    occurrence(input, 'plant', 'plant');
    coverage(input, 'partial');
    expect(entry(input).progress).toMatchObject({
      stage: 'planted',
      extent: 'lower-bound',
      fulfillment: 'unknown',
    });
  });
  it('preserves same-scene multi-role, repeated-locator, distinct-offset and separate-Promise identities', () => {
    const input = fixture();
    occurrence(input, 'o1', 'plant');
    occurrence(input, 'o2', 'payoff', 'e20', 10);
    occurrence(input, 'o3', 'advance');
    occurrence(input, 'o4', 'setback');
    coverage(input);
    const output = entry(input);
    expect(output.occurrences.map((row) => row.id)).toEqual(['o1', 'o3', 'o4', 'o2']);
    expect(output.progress.stage).toBe('echoed');
    expect(output.progress.fulfillment).toBe('unknown');
    registry(input).promises.push(subject('p2'));
    const other = structuredClone(registry(input).occurrences![0]);
    other.id = 'p2-occurrence';
    other.promiseId = 'p2';
    registry(input).occurrences!.push(other);
    expect(promiseRegistrySchema.parse(registry(input)).occurrences).toHaveLength(5);
  });
  it('needs accepted whole-line semantics and complete scope before automatic disposition', () => {
    const input = fixture();
    occurrence(input, 'o', 'payoff');
    coverage(input);
    fulfilled(input);
    expect(entry(input)).toMatchObject({
      disposition: 'automatic-fulfilled',
      progress: { stage: 'paid_off', fulfillment: 'fulfills' },
    });
    registry(input).promises[0].autoFulfill = false;
    expect(entry(input)).toMatchObject({ disposition: 'active', progress: { stage: 'paid_off' } });
    input.semantics[0].unresolvedContradictionIds = ['competing-claim'];
    expect(entry(input).progress.fulfillment).toBe('conflicted');
    input.semantics[0].unresolvedContradictionIds = [];
    input.semantics[0].conclusion = 'undetermined';
    expect(entry(input).progress.stage).not.toBe('paid_off');
  });
  it.each(['pause', 'close', 'abandon'] as const)(
    'never overrides author %s with fresh actual fulfillment',
    (operation) => {
      const input = fixture();
      occurrence(input, 'o', 'payoff');
      coverage(input);
      fulfilled(input);
      input.registry = {
        ...(input.registry as Extract<PromiseProjectionInput['registry'], { status: 'available' }>),
        value: changePromiseAuthorControl(
          registry(input),
          'p',
          promiseAuthorControl(registry(input).promises[0]),
          operation,
        ).registry,
      };
      expect(entry(input).disposition).toBe(
        operation === 'pause' ? 'paused' : operation === 'close' ? 'manual-closed' : 'abandoned',
      );
      expect(entry(input).progress.stage).toBe('paid_off');
    },
  );
  it('H100 excludes H120 actual and plans while author full view retains separate future arrangements', () => {
    const input = fixture();
    occurrence(input, 'plant', 'plant');
    occurrence(input, 'future-payoff', 'payoff', 'e120');
    coverage(input);
    fulfilled(input);
    expect(entry(input).progress.stage).toBe('paid_off');
    if (input.scope.status === 'qualified')
      input.scope.context.h = {
        kind: 'chapter-bounded',
        targetOrdinal: 1,
        includeTargetPreEdit: false,
      };
    expect(entry(input).progress.stage).not.toBe('paid_off');
    expect(entry(input).arrangements).toEqual([]);
    expect(entry(input).occurrences).toEqual([]);
    // A native scoped range can retain the H20 observation without certifying H120.
    input.coverage[0].ranges = input.coverage[0].ranges.filter((row) => row.episodeId === 'e20');
    input.coverage[0].memberIds = ['plant'];
    expect(entry(input).occurrences.map((row) => row.id)).toEqual(['plant']);
    expect(entry(input).progress.stage).toBe('planted');
  });
  it('withdraws stale support and keeps failed-attempt diagnostics with usable prior publication', () => {
    const input = fixture();
    occurrence(input, 'o', 'plant');
    coverage(input);
    input.latestAttempt.status = 'failed';
    expect(entry(input).progress.stage).toBe('planted');
    input.occurrences[0].source = {
      status: 'unverified',
      reason: 'no-qualified-observation',
      checkedAtMs: 2,
    };
    expect(entry(input).progress).toMatchObject({
      stage: 'unknown',
      coverage: 'incomplete',
      fulfillment: 'unknown',
    });
    expect(registry(input).arrangements!.map((row) => row.id)).toEqual(['a', 'b']);
  });
  it('requires actual T qualification and character disclosure instead of authored storyTime', () => {
    const input = fixture();
    occurrence(input, 'o', 'plant');
    coverage(input);
    input.temporalMode = 'as-of-t';
    expect(entry(input).occurrences).toEqual([]);
    if (input.scope.status === 'qualified')
      input.scope.context.t = { kind: 'ordinal-bound', ceiling: 10 };
    input.occurrences[0].eventTime = { status: 'included', qualification: derived(ref('e20')) };
    expect(entry(input).occurrences).toHaveLength(1);
    input.occurrences[0].disclosure = 'excluded';
    expect(entry(input).occurrences).toEqual([]);
  });
  it('refuses mixed captures, foreign work, unknown sources and unqualified semantic claims', () => {
    const input = fixture();
    occurrence(input, 'o', 'payoff');
    coverage(input);
    fulfilled(input);
    input.occurrences[0].contextSha256 = 'foreign';
    expect(entry(input).progress.fulfillment).toBe('unknown');
    input.occurrences[0].contextSha256 = hash;
    input.semantics[0].qualification.status = 'unverified';
    input.semantics[0].qualification.reason = 'no-qualified-observation';
    expect(entry(input).progress.fulfillment).toBe('unknown');
    input.selection.qualification.product.work = { ...work, workId: 'other' };
    expect(projectPromises(input).entries).toEqual([]);
  });
  it('returns eligible unresolved relevance without a target plan and leaves the immutable input untouched', () => {
    const input = fixture();
    const before = structuredClone(input);
    const result = projectPromises(input);
    expect(result.entries[0].unresolvedCandidate).toEqual({ reason: 'related-plot' });
    expect(input).toEqual(before);
    const hidden = fixture();
    hidden.selection.promiseIds = [];
    expect(projectPromises(hidden).entries).toEqual([]);
    hidden.registry = { status: 'corrupt' };
    expect(projectPromises(hidden)).toMatchObject({ availability: 'corrupt', entries: [] });
  });
  it('does not call a payoff-only observation unplanted or accept missing semantic dependency closure', () => {
    const input = fixture();
    occurrence(input, 'o', 'payoff');
    coverage(input);
    expect(entry(input).progress.stage).toBe('unknown');
    fulfilled(input);
    input.semantics[0].qualification.dependencies = [];
    expect(entry(input).progress.fulfillment).toBe('unknown');
    fulfilled(input);
    input.occurrences[0].accepted.qualification.dependencies = [];
    expect(entry(input).occurrences).toEqual([]);
    expect(entry(input).progress.stage).toBe('unknown');
  });
  it('rejects an otherwise current cross-registry publication for the same portable work id', () => {
    const input = fixture();
    occurrence(input, 'o', 'plant');
    coverage(input);
    const fact = input.occurrences[0];
    for (const source of [
      fact.publication.product,
      fact.publication.expected!,
      fact.publication.observed!,
    ]) {
      source.work = { ...work, registryId: '20000' };
    }
    expect(entry(input).occurrences).toEqual([]);
    expect(entry(input).progress.coverage).toBe('incomplete');
  });
  it('keeps missing membership/locator/role and out-of-scope set details from producing known zero or disclosure', () => {
    const input = fixture();
    occurrence(input, 'o', 'plant');
    coverage(input);
    input.coverage[0].memberIds.push('missing-member');
    expect(entry(input).progress.coverage).toBe('unknown');
    input.coverage[0].memberIds = ['o'];
    input.occurrences[0].locator = 'ambiguous';
    expect(entry(input).progress.stage).toBe('unknown');
    input.occurrences[0].locator = 'exact';
    input.occurrences[0].accepted.kind = 'payoff';
    expect(entry(input).occurrences).toEqual([]);
    input.coverage[0].promiseIds.push('excluded-promise');
    const output = projectPromises(input);
    expect(output.coverage).toEqual([]);
    expect(JSON.stringify(output)).not.toContain('excluded-promise');
  });
  it('applies resume, abandon and explicit reopen without reviving withdrawn actual evidence', () => {
    const input = fixture();
    const before = registry(input);
    const pause = changePromiseAuthorControl(
      before,
      'p',
      promiseAuthorControl(before.promises[0]),
      'pause',
    ).registry;
    const resume = changePromiseAuthorControl(
      pause,
      'p',
      promiseAuthorControl(pause.promises[0]),
      'resume',
    ).registry;
    expect(resume.promises[0]).toMatchObject({
      status: 'open',
      statusOrigin: 'author',
      paused: false,
    });
    const abandoned = changePromiseAuthorControl(
      resume,
      'p',
      promiseAuthorControl(resume.promises[0]),
      'abandon',
    ).registry;
    const reopened = changePromiseAuthorControl(
      abandoned,
      'p',
      promiseAuthorControl(abandoned.promises[0]),
      'reopen',
    ).registry;
    expect(reopened.occurrences).toEqual(before.occurrences);
    expect(() =>
      changePromiseAuthorControl(resume, 'p', promiseAuthorControl(resume.promises[0]), 'resume'),
    ).toThrow('not-paused');
  });
});

it('native lifecycle operands bind a stable scene plan and preserve unrelated author intent', () => {
  const input = fixture(),
    before = registry(input),
    next = { ...plan('new', 'e20'), sceneRef: 's', kind: 'plant' as const };
  const action = promiseLifecycleActionSchema.parse({
    type: 'set_arrangement',
    arrangementId: 'new',
    expected: null,
    next,
  });
  if (action.type !== 'set_arrangement') throw new Error('fixture action');
  const planned = applyPromiseLifecycleActions(before, [action], input.structure);
  expect(planned.arrangements).toEqual([...before.arrangements!, next]);
  expect(planned.occurrences).toEqual(before.occurrences);
  expect(() => applyPromiseLifecycleActions(planned, [action], input.structure)).toThrow(
    'promise-arrangement/conflict',
  );
  const moved = { ...next, episodeId: 'e100' };
  expect(() =>
    applyPromiseLifecycleActions(
      planned,
      [{ ...action, expected: next, next: moved }],
      input.structure,
    ),
  ).toThrow('unresolved-target');
  const withdrawn = applyPromiseLifecycleActions(
    planned,
    [{ ...action, expected: next, next: null }],
    input.structure,
  );
  expect(withdrawn).toEqual(before);
});
it('native lifecycle control requires explicit CAS and never invents actual fulfillment', () => {
  const input = fixture(),
    before = registry(input),
    expected = promiseAuthorControl(before.promises[0]);
  expect(
    promiseLifecycleActionSchema.safeParse({
      type: 'author_control',
      promiseId: 'p',
      expected: {},
      operation: 'pause',
    }).success,
  ).toBe(false);
  const action = promiseLifecycleActionSchema.parse({
    type: 'author_control',
    promiseId: 'p',
    expected,
    operation: 'pause',
  });
  if (action.type !== 'author_control') throw new Error('fixture action');
  const paused = applyPromiseLifecycleActions(before, [action], input.structure);
  expect(paused.promises[0]).toMatchObject({
    status: 'open',
    statusOrigin: 'author',
    paused: true,
  });
  expect(() => applyPromiseLifecycleActions(paused, [action], input.structure)).toThrow(
    'promise-control/conflict',
  );
  const closed = applyPromiseLifecycleActions(
    paused,
    [{ ...action, expected: promiseAuthorControl(paused.promises[0]), operation: 'close' }],
    input.structure,
  );
  input.registry = {
    ...(input.registry as Extract<typeof input.registry, { status: 'available' }>),
    value: closed,
  };
  expect(entry(input)).toMatchObject({
    disposition: 'manual-closed',
    occurrences: [],
    progress: { fulfillment: 'unknown' },
  });
});
