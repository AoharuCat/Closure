import { describe, expect, it } from 'vitest';
import { projectNarrativeState, type NarrativeAssertion } from '../src/contracts/narrative-state';
import type { PublishedSourceSpan } from '../src/contracts/source-bound-annotations';
import type { ReadContextT } from '../src/contracts/read-context';

const source: PublishedSourceSpan = {
  kind: 'published-source-span',
  version: 1,
  episodeId: 'ep',
  sourceRef: {
    work: { namespace: 'project', registryId: '00001', workId: 'book' },
    domain: 'chapter-file',
    sourceId: 'chapter',
    clock: 'chapter-file-sha',
    revision: 'a'.repeat(64),
  },
  span: {
    coordinateSpace: 'chapter-body-bom-stripped-crlf-lf',
    bodyStart: 0,
    bodyEnd: 4,
    fullStart: 0,
    fullEnd: 4,
    spanSha256: 'b'.repeat(64),
  },
};
function assertion(
  id: string,
  path: string,
  value: unknown,
  ordinal: number,
  actual?: string,
): NarrativeAssertion {
  return {
    id,
    subjectId: 'item',
    subjectType: 'prop',
    domain: 'world-fact',
    patch: {
      id,
      sliceId: 'ep:3',
      subjectId: 'item',
      path,
      op: 'replace',
      value,
      axis: 'physical',
      source: 'derived',
      storyTime: ordinal,
    },
    evidence: source,
    ...(actual === undefined
      ? {}
      : {
          time: {
            domain: { workId: 'book', domainId: 'beats', revision: '1' },
            original: { text: `Beat ${actual}`, unit: 'beat', precision: 'ordinal' },
            value: { kind: 'exact', tick: actual, quantum: '1' },
            source,
            basisRefs: [],
          },
        }),
    participants: [],
    direction: 'unknown',
    contradicts: [],
    generation: 1,
    recipeId: 'recipe',
  };
}
const actual: ReadContextT = {
  kind: 'actual-ordinal-bound',
  point: '100',
  ordinalDomainRef: {
    workId: 'book',
    domainId: 'beats',
    revision: '1',
    registrationSource: {
      work: { namespace: 'project', registryId: '00001', workId: 'book' },
      domain: 'project-document',
      sourceId: 'project.yaml',
      clock: 'project-document-version',
      revision: '2',
      contentHash: 'c'.repeat(64),
    },
  },
};

describe('evidence-backed temporal state projections', () => {
  it('keeps ownership, holding and location independent and retains old valid facts', () => {
    const state = projectNarrativeState(
      [
        assertion('owner', '/owner', 'A', 1),
        assertion('holder', '/holder', 'B', 2),
        assertion('old-place', '/location', 'harbor', 1),
        assertion('move', '/location', 'tower', 3),
      ],
      { kind: 'ordinal-bound', ceiling: 500 },
    );
    expect(state.fields.find((f) => f.path === '/owner')?.state).toEqual({ owner: 'A' });
    expect(state.fields.find((f) => f.path === '/holder')?.state).toEqual({ holder: 'B' });
    expect(state.fields.find((f) => f.path === '/location')?.state).toEqual({ location: 'tower' });
    expect(state.fields.find((f) => f.path === '/location')?.history).toHaveLength(2);
  });

  it('orders actual time independently of legacy storyTime and leaves missing actual time unknown', () => {
    const state = projectNarrativeState(
      [
        assertion('late-h', '/location', 'old', 999, '1'),
        assertion('early-h', '/location', 'new', 1, '2'),
        assertion('no-time', '/condition', 'unverified', 2000),
      ],
      actual,
    );
    expect(state.fields[0]?.state).toEqual({ location: 'new' });
    expect(state.evidenceOnly.map((a) => a.id)).toEqual(['no-time']);
    expect(
      projectNarrativeState([assertion('future', '/holder', 'future', 0, '101')], actual),
    ).toEqual({ fields: [], evidenceOnly: [] });
  });

  it('keeps facts, beliefs and author plans separate and preserves simultaneous conflicts', () => {
    const base = assertion('fact', '/holder', 'A', 2);
    const belief = {
      ...assertion('belief', '/holder', 'B', 2),
      domain: 'character-belief' as const,
      perspectiveSubjectId: 'C',
    };
    const plan = { ...assertion('plan', '/holder', 'D', 2), domain: 'author-plan' as const };
    const state = projectNarrativeState(
      [base, assertion('conflict', '/holder', 'E', 2), belief, plan],
      { kind: 'ordinal-bound', ceiling: 2 },
    );
    expect(state.fields).toHaveLength(3);
    expect(state.fields.find((f) => f.domain === 'world-fact')?.conflicts).toHaveLength(2);
    expect(state.fields.find((f) => f.domain === 'character-belief')?.state).toEqual({
      holder: 'B',
    });
    expect(state.fields.find((f) => f.domain === 'author-plan')?.state).toEqual({ holder: 'D' });
  });

  it('unknown T never becomes latest and incomparable domains stay evidence only', () => {
    const row = assertion('old', '/owner', 'A', 1, '1');
    expect(projectNarrativeState([row], { kind: 'unknown', reason: 'not-selected' })).toEqual({
      fields: [],
      evidenceOnly: [row],
    });
    const incomparable = {
      ...row,
      time: { ...row.time!, domain: { ...row.time!.domain, revision: '2' } },
    };
    expect(projectNarrativeState([incomparable], actual).fields).toEqual([]);
  });
});
