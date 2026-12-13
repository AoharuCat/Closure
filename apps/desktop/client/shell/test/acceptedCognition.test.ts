import { describe, expect, it } from 'vitest';
import type { EpistemicPatchMeta } from '@closure/shared-contracts';
import {
  resolveAcceptedCognitionGroupConflict,
  type AcceptedCognitionFact,
} from '../main/narrativeTime/acceptedCognition';

function makeFact(
  annotationId: string,
  value: AcceptedCognitionFact['claim']['value'],
  epistemicMeta?: EpistemicPatchMeta,
  overrides: Partial<Pick<AcceptedCognitionFact, 'episodeId' | 'generation'>> & {
    subjectId?: string;
    path?: string;
  } = {},
): Pick<
  AcceptedCognitionFact,
  'episodeId' | 'generation' | 'annotationId' | 'claim' | 'epistemicMeta'
> {
  return {
    episodeId: overrides.episodeId ?? 'ep-1',
    generation: overrides.generation ?? 1,
    annotationId,
    claim: {
      subjectId: overrides.subjectId ?? 'subj-castle',
      path: overrides.path ?? '/destroyed',
      value,
    },
    ...(epistemicMeta ? { epistemicMeta } : {}),
  };
}

describe('acceptedCognition epistemic tier conflict resolution', () => {
  it('accepts non-conflicting claims with no conflictRumors', () => {
    const f1 = makeFact('ann-1', true, { acquisitionTier: 'WITNESS' });
    const otherPath = makeFact('ann-2', false, { acquisitionTier: 'ACTOR' }, { path: '/sealed' });

    const res = resolveAcceptedCognitionGroupConflict(f1, [f1, otherPath]);
    expect(res).toEqual({
      hasUnresolvedConflict: false,
      winningTier: 'WITNESS',
      conflictRumors: [],
    });
  });

  it('resolves conflict in favor of strictly higher acquisitionTier and records conflictRumors', () => {
    const actorTruth = makeFact('ann-actor', true, { acquisitionTier: 'ACTOR' });
    const hearsayRumor = makeFact(
      'ann-hearsay',
      false,
      { acquisitionTier: 'HEARSAY', sourceSubjectId: 'char-zhou' },
      { episodeId: 'ep-2', generation: 2 },
    );
    const falseRumor = makeFact(
      'ann-rumor',
      'intact',
      { acquisitionTier: 'RUMOR_FALSE', sourceSubjectId: 'char-spy', fabricatedBySource: true },
      { episodeId: 'ep-3', generation: 1 },
    );

    const winnerRes = resolveAcceptedCognitionGroupConflict(actorTruth, [
      actorTruth,
      hearsayRumor,
      falseRumor,
    ]);
    expect(winnerRes.hasUnresolvedConflict).toBe(false);
    expect(winnerRes.winningTier).toBe('ACTOR');
    expect(winnerRes.conflictRumors).toEqual([
      {
        episodeId: 'ep-2',
        generation: 2,
        annotationId: 'ann-hearsay',
        subjectId: 'subj-castle',
        path: '/destroyed',
        claimedValue: false,
        claimedTier: 'HEARSAY',
        sourceSubjectId: 'char-zhou',
      },
      {
        episodeId: 'ep-3',
        generation: 1,
        annotationId: 'ann-rumor',
        subjectId: 'subj-castle',
        path: '/destroyed',
        claimedValue: 'intact',
        claimedTier: 'RUMOR_FALSE',
        sourceSubjectId: 'char-spy',
      },
    ]);

    // Lower-tier claim evaluated against higher-tier truth must remain rejected.
    const loserRes = resolveAcceptedCognitionGroupConflict(hearsayRumor, [
      actorTruth,
      hearsayRumor,
      falseRumor,
    ]);
    expect(loserRes).toEqual({ hasUnresolvedConflict: true, conflictRumors: [] });
  });

  it('stays Fail-Closed when conflicting claims have equal acquisitionTier', () => {
    const w1 = makeFact('ann-w1', true, { acquisitionTier: 'WITNESS' });
    const w2 = makeFact('ann-w2', false, { acquisitionTier: 'WITNESS' });

    expect(resolveAcceptedCognitionGroupConflict(w1, [w1, w2])).toEqual({
      hasUnresolvedConflict: true,
      conflictRumors: [],
    });
    expect(resolveAcceptedCognitionGroupConflict(w2, [w1, w2])).toEqual({
      hasUnresolvedConflict: true,
      conflictRumors: [],
    });
  });

  it('stays Fail-Closed when any claim in a conflicting group lacks acquisitionTier', () => {
    const tiered = makeFact('ann-actor', true, { acquisitionTier: 'ACTOR' });
    const untiered = makeFact('ann-legacy', false);

    expect(resolveAcceptedCognitionGroupConflict(tiered, [tiered, untiered])).toEqual({
      hasUnresolvedConflict: true,
      conflictRumors: [],
    });
    expect(resolveAcceptedCognitionGroupConflict(untiered, [tiered, untiered])).toEqual({
      hasUnresolvedConflict: true,
      conflictRumors: [],
    });
  });

  it('stays Fail-Closed when both conflicting claims are untiered legacy claims', () => {
    const legacyA = makeFact('ann-a', true);
    const legacyB = makeFact('ann-b', false);

    expect(resolveAcceptedCognitionGroupConflict(legacyA, [legacyA, legacyB])).toEqual({
      hasUnresolvedConflict: true,
      conflictRumors: [],
    });
  });

  it('invokes visit callback once per scanned fact for work metering', () => {
    const f1 = makeFact('ann-1', true, { acquisitionTier: 'ACTOR' });
    const f2 = makeFact('ann-2', false, { acquisitionTier: 'HEARSAY' });
    let visits = 0;
    const res = resolveAcceptedCognitionGroupConflict(f1, [f1, f2], () => {
      visits += 1;
    });
    expect(res.hasUnresolvedConflict).toBe(false);
    expect(visits).toBe(2);
  });
});
