import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import type { NarrativeAssertion, SdkNwmChunk } from '@closure/shared-contracts';
import { buildNarrativeSdkProjection } from '@closure/storage-engine/graphRag/narrativeProjection';

function fixture() {
  const text = '借给乙';
  const chunk: SdkNwmChunk = {
    id: 'chunk',
    text,
    source: {
      work: { namespace: 'project', registryId: '00001', workId: 'book' },
      domain: 'chapter-file',
      sourceId: 'chapter',
      clock: 'chapter-file-sha',
      revision: 'a'.repeat(64),
    },
    span: { start: 0, end: text.length },
  };
  const assertion: NarrativeAssertion = {
    id: 'claim',
    subjectId: 'item',
    subjectType: 'prop',
    domain: 'world-fact',
    patch: {
      id: 'patch',
      sliceId: 'ep:1',
      subjectId: 'item',
      path: '/holder',
      op: 'replace',
      value: 'B',
      axis: 'physical',
      source: 'derived',
      storyTime: 1,
    },
    evidence: {
      kind: 'published-source-span',
      version: 1,
      sourceRef: chunk.source,
      episodeId: 'ep',
      span: {
        coordinateSpace: 'chapter-body-bom-stripped-crlf-lf',
        bodyStart: 0,
        bodyEnd: text.length,
        fullStart: 0,
        fullEnd: text.length,
        spanSha256: createHash('sha256').update(text).digest('hex'),
      },
    },
    predicate: 'holder',
    participants: ['B'],
    direction: 'directed',
    contradicts: [],
    generation: 1,
    recipeId: 'recipe',
  };
  return { chunk, assertion };
}

it('projects individual evidence claims with stable subject identity and no author-card description', () => {
  const { chunk, assertion } = fixture();
  const result = buildNarrativeSdkProjection({
    chunks: [chunk],
    assertions: [assertion],
    time: { kind: 'ordinal-bound', ceiling: 1 },
  });
  expect(result.projection.entities[0]).toMatchObject({
    id: 'assertion:claim',
    subjectId: 'item',
    name: 'item',
    chunkIds: ['chunk'],
  });
  expect(result.projection.relations[0]).toMatchObject({
    predicate: 'holder',
    from: 'assertion:claim',
    to: 'assertion:claim:participant:0',
  });
  expect(result.evidenceOnly).toEqual([]);
});

it('refuses missing, changed and foreign-work evidence even if revision strings coincide', () => {
  const { chunk, assertion } = fixture();
  const input = { assertions: [assertion], time: { kind: 'ordinal-bound' as const, ceiling: 1 } };
  expect(() => buildNarrativeSdkProjection({ ...input, chunks: [] })).toThrow(
    'narrative-projection-evidence-missing',
  );
  expect(() =>
    buildNarrativeSdkProjection({ ...input, chunks: [{ ...chunk, text: '归给乙' }] }),
  ).toThrow('narrative-projection-evidence-missing');
  expect(() =>
    buildNarrativeSdkProjection({
      ...input,
      chunks: [
        {
          ...chunk,
          source: {
            ...chunk.source,
            work: { namespace: 'project', registryId: '00002', workId: 'foreign' },
          },
        },
      ],
    }),
  ).toThrow('narrative-projection-evidence-missing');
});

it('unknown time yields qualified textual evidence without a latest-state claim', () => {
  const { chunk, assertion } = fixture();
  const result = buildNarrativeSdkProjection({
    chunks: [chunk],
    assertions: [assertion],
    time: { kind: 'unknown', reason: 'not-selected' },
  });
  expect(result.evidenceOnly).toEqual(['claim']);
  expect(result.projection.entities[0]?.description).toContain('evidence-only');
});
