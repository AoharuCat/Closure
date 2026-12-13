import { expect, it } from 'vitest';
import {
  decideCheckpointPause,
  deriveCheckpointPolicy,
  type RunSnapshot,
} from '../src/contracts/run';

it.each(['discussion', 'execution', 'auto', 'suggest', 'readonly'] as const)(
  '%s cannot authorize an escalated content answer',
  (mode) => {
    expect(deriveCheckpointPolicy(mode).escalateMode).toBe('ask');
  },
);

it('execution preserves safe local rollback without trusting an adjudicator recommendation', () => {
  const snapshot = {
    artifacts: { revision_guard: { verdict: 'soft-violation' } },
  } as unknown as RunSnapshot;
  expect(
    decideCheckpointPause('revision-guard', snapshot, deriveCheckpointPolicy('execution')),
  ).toEqual({ action: 'continue' });
  expect(
    decideCheckpointPause('revision-guard', snapshot, {
      pauseStages: [],
      escalateMode: 'auto-trust',
    }),
  ).toEqual({ action: 'pause' });
});

it('research suspension still requires an author decision under execution local rollback policy', () => {
  const snapshot = {
    artifacts: { research_brief: { suspended: { kind: 'research_contradiction' } } },
  } as unknown as RunSnapshot;
  expect(decideCheckpointPause('draft', snapshot, deriveCheckpointPolicy('execution'))).toEqual({
    action: 'pause',
  });
});
