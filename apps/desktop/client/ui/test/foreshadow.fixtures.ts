// Explicit renderer/projector fixtures only. No native source, semantic, publication or grant claim.
import {
  promiseEntrySchema,
  promiseRegistrySchema,
  promiseOccurrenceSchema,
  episodeOutlineSchema,
  sceneGraphSchema,
} from '@closure/shared-contracts';
import { nativeReadContextSchema } from '@closure/shared-contracts';
import { projectPromises } from '@closure/shared-contracts';
import type { PromiseProjectionInput } from '@closure/shared-contracts';
import type {
  SourceRef,
  SourceQualification,
  DerivedQualification,
} from '@closure/shared-contracts';
import type { PromiseRead } from '../src/features/foreshadow/promiseUiModel';
const hash = 'a'.repeat(64);
const work = { namespace: 'project' as const, workId: 'fixture-work', registryId: '10000' };
const ref = (id: string, domain: SourceRef['domain'] = 'chapter-file'): SourceRef => ({
  work,
  domain,
  sourceId: id,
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
  ...current(ref('fixture-product', 'world-generation')),
  product: ref('fixture-product', 'world-generation'),
  dependencies: [{ ref: source, qualification: current(source) }],
});
export function inputFixture(): PromiseProjectionInput {
  const episodes = ['e20', 'e100', 'e120'].map((id, index) =>
    episodeOutlineSchema.parse({ id, index, title: id }),
  );
  const document = ref('project.yaml', 'project-document');
  const context = nativeReadContextSchema.parse({
    version: 1,
    projectPath: 'fixture-only',
    sessionId: 's',
    workId: work.workId,
    originalRequestId: 'fixture-op',
    target: { episodeId: 'e100', targetOrdinal: 1 },
    presentationOrder: { orderedEpisodeIds: episodes.map((row) => row.id), witnessSha256: hash },
    h: { kind: 'whole-book-author-plan' },
    t: { kind: 'unknown', reason: 'fixture has no T producer' },
    pov: { kind: 'author' },
    provenance: { source: 'manual-chapter', manualActionId: 'fixture' },
    contextSha256: hash,
  });
  return {
    captureId: 'fixture-capture',
    contextSha256: hash,
    temporalMode: 'textual',
    scope: { status: 'qualified', context },
    registry: {
      status: 'available',
      source: { ref: document, qualification: current(document) },
      value: promiseRegistrySchema.parse({
        promises: [
          promiseEntrySchema.parse({
            id: 'p',
            title: '旧钥匙',
            summary: '谁能打开旧门',
            payoffExpectation: '重逢改变钥匙的意义',
          }),
          promiseEntrySchema.parse({
            id: 'q',
            title: '口头约定',
            summary: '会不会履约',
            status: 'fulfilled',
          }),
        ],
        beats: [{ id: 'legacy', promiseId: 'q', sceneRef: 'shared', kind: 'payoff' }],
        arrangements: [
          {
            id: 'plan-a',
            promiseId: 'p',
            episodeId: 'e120',
            sceneRef: 'shared',
            kind: 'payoff',
            note: '保留文字指示',
          },
          { id: 'plan-b', promiseId: 'p', episodeId: 'e100', kind: 'advance', note: '另一个安排' },
        ],
      }),
    },
    structure: {
      source: { ref: document, qualification: current(document) },
      episodes,
      graph: sceneGraphSchema.parse({
        nodes: [
          {
            id: 'shared',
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
    },
    selection: {
      captureId: 'fixture-capture',
      contextSha256: hash,
      promiseIds: ['p', 'q'],
      qualification: derived(document),
      unresolved: [],
      omittedEligible: 0,
    },
    occurrences: [],
    semantics: [],
    coverage: [],
    latestAttempt: { status: 'unrun' },
  };
}
export function occurrence(
  input: PromiseProjectionInput,
  id: string,
  kind: 'plant' | 'advance' | 'setback' | 'payoff',
  offset: number,
) {
  const source = ref('e20');
  const row = promiseOccurrenceSchema.parse({
    id,
    promiseId: 'p',
    arrangementId: 'plan-a',
    kind,
    episodeId: 'e20',
    sceneRef: 'shared',
    publicationSetId: 'fixture-set',
    note: id,
    groundingRef: {
      version: 1,
      sourceRef: source,
      episodeId: 'e20',
      candidate: { runId: 'fixture-run', chapterId: 'e20', candidateSha256: hash },
      author: {
        kind: 'manual-chapter',
        operation: { projectPath: 'fixture-only', sessionId: 's', originalRequestId: 'fixture-op' },
        inputEntryId: 'input',
        packetSha256: hash,
      },
      landing: { occurrenceKey: 'fixture-landing', paramsHash: hash },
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
  if (input.registry.status !== 'available') throw new Error('fixture missing registry');
  input.registry.value.occurrences!.push(row);
  input.occurrences.push({
    captureId: input.captureId,
    contextSha256: hash,
    occurrenceId: id,
    source: current(source),
    publication: derived(source),
    locator: 'exact',
    disclosure: 'included',
    eventTime: { status: 'not-requested' },
    accepted: { kind, semanticClaim: row.semanticClaim, qualification: derived(source) },
  });
  return row;
}
export function coverage(
  input: PromiseProjectionInput,
  completeness: 'complete' | 'partial' = 'complete',
) {
  if (input.registry.status !== 'available') throw new Error('fixture missing registry');
  input.coverage = [
    {
      captureId: input.captureId,
      contextSha256: hash,
      publicationSetId: 'fixture-set',
      operationId: 'fixture-publish',
      recipeRevision: 'fixture-recipe',
      qualification: derived(ref('e20')),
      completeness,
      promiseIds: ['p'],
      memberIds: input.registry.value.occurrences!.map((row) => row.id),
      ranges: [{ sourceRef: ref('e20'), episodeId: 'e20', bodyStart: 0, bodyEnd: 100 }],
    },
  ];
}
export function authorRead(
  input = inputFixture(),
  projected = false,
): Extract<PromiseRead, { status: 'available' }> {
  if (input.registry.status !== 'available') throw new Error('fixture missing registry');
  return {
    status: 'available',
    registry: input.registry.value,
    sourceLabel: 'fixture project.yaml v7',
    scopeLabel: '作者全览（fixture）',
    authorPlans: true,
    chapters: input.structure.episodes.map((row) => ({
      id: row.id,
      title: row.id,
      index: row.index,
    })),
    scenes: [{ id: 'shared', title: '共用场景', episodeIds: ['e20', 'e120'] }],
    ...(projected ? { projection: projectPromises(input) } : {}),
  };
}
