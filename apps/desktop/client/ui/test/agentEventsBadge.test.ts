/** Retired approval slots must not block badges or hide a genuine author question. */
import { describe, expect, it } from 'vitest';
import {
  deriveSessionBadge,
  type AgentRunState,
  type BadgeStateInput,
} from '../src/shared/store/agentEvents';

const running: AgentRunState = { sessionId: 's1', phase: 'running', updatedAt: 1 };
function input(overrides: Partial<BadgeStateInput> = {}): BadgeStateInput {
  return {
    agentRunStates: {},
    pendingToolConfirmBySession: {},
    pendingDiffsBySession: {},
    pendingPatchBySession: {},
    pausedReviewBySession: {},
    ...overrides,
  };
}

describe('session badges after patch approval retirement', () => {
  it('shows the actual author question ahead of live activity', () => {
    expect(
      deriveSessionBadge(
        input({
          agentRunStates: { s1: running },
          pendingQuestionsBySession: { s1: [{ questionId: 'q1' }, { questionId: 'q2' }] },
        }),
        's1',
      ),
    ).toBe('awaiting_answer');
  });

  it.each([
    { pendingToolConfirmBySession: { s1: { callId: 'c1' } } },
    { pendingDiffsBySession: { s1: [{ id: 'd1' }] } },
    { pendingPatchBySession: { s1: { patches: [] } } },
    { pausedReviewBySession: { s1: { type: 'chapter_review' } } },
  ] as Partial<BadgeStateInput>[])('ignores and preserves retired slots: %j', (legacy) => {
    const state = input(legacy);
    const before = JSON.stringify(state);
    expect(deriveSessionBadge(state, 's1')).toBe('idle');
    expect(JSON.stringify(state)).toBe(before);
    expect(deriveSessionBadge({ ...state, agentRunStates: { s1: running } }, 's1')).toBe('running');
    expect(
      deriveSessionBadge(
        { ...state, pendingQuestionsBySession: { s1: [{ questionId: 'q1' }] } },
        's1',
      ),
    ).toBe('awaiting_answer');
  });

  it('question removal reveals actual running or idle state', () => {
    expect(
      deriveSessionBadge(
        input({ agentRunStates: { s1: running }, pendingQuestionsBySession: { s1: [] } }),
        's1',
      ),
    ).toBe('running');
    expect(deriveSessionBadge(input({ pendingQuestionsBySession: { s1: undefined } }), 's1')).toBe(
      'idle',
    );
  });

  it('does not borrow another session question or require optional questions', () => {
    expect(
      deriveSessionBadge(
        input({ pendingQuestionsBySession: { other: [{ questionId: 'q1' }] } }),
        's1',
      ),
    ).toBe('idle');
    expect(deriveSessionBadge(input({ agentRunStates: { s1: running } }), 's1')).toBe('running');
  });
});
