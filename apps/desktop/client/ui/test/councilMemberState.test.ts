import { describe, expect, it, vi } from 'vitest';
import type { AgentMessage } from '../src/shared/api/agent';
import type { ModelSelectionNotice } from '../src/shared/store/agentEvents';

vi.mock('../src/shared/store/appStore', () => ({ useAppStore: vi.fn() }));

import {
  deriveCouncilMemberStates,
  findCouncilMemberState,
} from '../src/features/agent-panel/councilMemberState';
import {
  mergeCouncilChildGroups,
  mergeCouncilTurnSteps,
} from '../src/features/agent-panel/councilGroupMerge';

const role = 'council-member-agent·model-a·reader';
const ref = (entryId: string) => ({ entryId, id: `plan-${entryId}` });
const message = (value: Partial<AgentMessage>): AgentMessage => ({
  id: 'message',
  role: 'tool',
  content: '',
  createdAt: 1,
  ...value,
});
const plan = (entryId: string) =>
  message({
    toolResults: [
      {
        toolName: 'workbench_plan_discussion',
        output: '',
        metadata: {
          plan: {
            ref: ref(entryId),
            members: [{ id: 'reader', perspective: 'reader', modelRef: { modelId: 'model-a' } }],
          },
        },
      },
    ],
  });
const result = (entryId: string, child: string, terminal?: object) =>
  message({
    toolResults: [
      {
        toolName: 'dispatch_council_member',
        output: 'the human-readable member outcome',
        metadata: {
          plan: ref(entryId),
          memberId: 'reader',
          childSessionId: child,
          perspective: 'reader',
          resolvedModelRef: { modelId: 'model-a' },
          ...(terminal ? { terminal } : {}),
        },
      },
    ],
  });
const child = (id: string, streaming = false) =>
  message({
    role: 'assistant',
    content: `[subagent:${role}] draft`,
    streaming,
    childSource: { parentSessionId: 'parent', childSessionId: id, role, depth: 1 },
  });
const notice = (id: string, childSessionId?: string): ModelSelectionNotice => ({
  id,
  keyId: 'provider',
  modelId: 'model-a',
  scopeLabel: role,
  sceneTag: 'council',
  at: 1,
  ...(childSessionId ? { childSessionId } : {}),
});

describe('council member outcomes from actual parent/child facts', () => {
  it('shows the incident budget stop as failed, never a completed speech', () => {
    const states = deriveCouncilMemberStates(
      [
        plan('11'),
        child('c1'),
        result('11', 'c1', {
          status: 'stopped',
          content: '',
          committedRounds: 1,
          reason: 'max-rounds',
          error: 'turn-round-budget-exceeded:maxRounds=1',
        }),
      ],
      [notice('n1', 'c1')],
      false,
    );
    expect(states).toHaveLength(1);
    expect(states[0]).toMatchObject({
      key: '11:reader',
      childSessionId: 'c1',
      status: 'failed',
      noticeId: 'n1',
      reason: 'turn-round-budget-exceeded:maxRounds=1',
    });
  });

  it('retains incomplete and cancelled outcomes instead of treating text as success', () => {
    const partial = deriveCouncilMemberStates([
      result('11', 'c1', {
        status: 'error',
        content: '方向：a real partial opinion',
        error: 'provider disconnected',
      }),
    ]);
    expect(partial[0]).toMatchObject({ status: 'partial', reason: 'provider disconnected' });
    const aborted = deriveCouncilMemberStates([
      result('11', 'c1', {
        status: 'aborted',
        content: 'some partial text',
      }),
    ]);
    expect(aborted[0].status).toBe('aborted');
  });

  it('derives a completed opinion from terminal facts and rejects empty completion', () => {
    expect(
      deriveCouncilMemberStates([
        result('11', 'c1', {
          status: 'completed',
          content: '方向：actual opinion\n理由：evidence',
        }),
      ])[0].status,
    ).toBe('completed');
    expect(
      deriveCouncilMemberStates([
        result('11', 'c1', {
          status: 'completed',
          content: '',
        }),
      ])[0],
    ).toMatchObject({ status: 'failed', reason: 'empty-output' });
  });

  it('uses the latest plan when the same model and perspective return in a later round', () => {
    const states = deriveCouncilMemberStates(
      [
        plan('11'),
        child('old'),
        result('11', 'old', { status: 'completed', content: 'old opinion' }),
        plan('22'),
        child('new', true),
      ],
      [notice('current', 'new'), notice('stale', 'old')],
      true,
    );
    expect(states).toHaveLength(1);
    expect(states[0]).toMatchObject({
      key: '22:reader',
      childSessionId: 'new',
      status: 'running',
      noticeId: 'current',
    });
    expect(findCouncilMemberState(states, { childSessionId: 'old', role })).toBeUndefined();
  });

  it('joins persisted tool-call plan identity when result metadata omitted the plan', () => {
    const states = deriveCouncilMemberStates([
      message({
        role: 'assistant',
        toolCalls: [
          {
            id: 'dispatch',
            name: 'dispatch_council_member',
            input: {
              plan: ref('11'),
              memberId: 'reader',
            },
          },
        ],
      }),
      message({
        toolResults: [
          {
            toolCallId: 'dispatch',
            toolName: 'dispatch_council_member',
            output: 'failed',
            metadata: { childSessionId: 'c1', ok: false, reason: 'refused' },
          },
        ],
      }),
    ]);
    expect(states[0]).toMatchObject({
      key: '11:reader',
      memberId: 'reader',
      status: 'failed',
      reason: 'refused',
    });
  });

  it('does not infer success from a legacy result or an inactive selection notice', () => {
    expect(deriveCouncilMemberStates([result('11', 'c1')])[0].status).toBe('unknown');
    expect(deriveCouncilMemberStates([], [notice('n1', 'c1')], false)[0].status).toBe('unknown');
    expect(deriveCouncilMemberStates([], [notice('n1', 'c1')], true)[0].status).toBe('queued');
  });

  it('preserves pre-dispatch refusal diagnostics and cancellation without inventing a child', () => {
    const refusal = (reason: string, error: string) =>
      message({
        toolResults: [
          {
            toolName: 'dispatch_council_member',
            output: 'not dispatched',
            metadata: {
              plan: ref('11'),
              memberId: 'reader',
              ok: false,
              reason,
              error,
            },
          },
        ],
      });
    const states = deriveCouncilMemberStates([
      plan('11'),
      refusal('refused', 'discussion-source-mismatch'),
    ]);
    expect(states[0]).toMatchObject({ status: 'failed', reason: 'discussion-source-mismatch' });
    expect(states[0].childSessionId).toBeUndefined();
    expect(
      deriveCouncilMemberStates([plan('11'), refusal('aborted', 'author cancelled')])[0],
    ).toMatchObject({ status: 'aborted', reason: 'author cancelled' });
  });

  it('tracks simultaneous members by identity and keeps a failed seat from replacing a completed seat', () => {
    const first = result('11', 'c1', { status: 'completed', content: 'reader opinion' });
    const second = message({
      toolResults: [
        {
          toolName: 'dispatch_council_member',
          output: 'failed',
          metadata: {
            plan: ref('11'),
            memberId: 'engineer',
            childSessionId: 'c2',
            terminal: { status: 'error', content: '', error: 'provider refused' },
          },
        },
      ],
    });
    const states = deriveCouncilMemberStates([first, second]);
    expect(states).toHaveLength(2);
    expect(findCouncilMemberState(states, { childSessionId: 'c1' })?.status).toBe('completed');
    expect(findCouncilMemberState(states, { childSessionId: 'c2' })?.status).toBe('failed');
  });

  it('merges interleaved council child groups by childSessionId without splitting seats', () => {
    const g = (id: string, childSessionId: string, role = 'council-member-agent·glm-5.3·反派') => ({
      type: 'child-group' as const,
      source: 'subagent' as const,
      role,
      depth: 2,
      messages: [
        message({ id, childSource: { childSessionId, source: 'subagent', role, depth: 2 } }),
      ],
    });
    const merged = mergeCouncilChildGroups([
      g('a1', 'seat-a'),
      g('b1', 'seat-b'),
      g('a2', 'seat-a'),
      g('b2', 'seat-b'),
    ]);
    expect(merged).toHaveLength(2);
    expect(merged[0]!.messages.map((m) => m.id)).toEqual(['a1', 'a2']);
    expect(merged[1]!.messages.map((m) => m.id)).toEqual(['b1', 'b2']);

    const mergedSteps = mergeCouncilTurnSteps([
      { type: 'children', key: 's1', groups: [g('a1', 'seat-a'), g('b1', 'seat-b')] },
      { type: 'children', key: 's2', groups: [g('a2', 'seat-a')] },
    ]);
    expect(mergedSteps).toHaveLength(1);
    expect(
      mergedSteps[0]!.type === 'children' &&
        mergedSteps[0]!.groups.map((x) => x.messages.map((m) => m.id)),
    ).toEqual([['a1', 'a2'], ['b1']]);
  });

  it('isolates two rounds sharing the same role when round 1 was aborted without plan', () => {
    const states = deriveCouncilMemberStates(
      [
        message({ role: 'assistant', content: `[subagent:${role}] round 1 fragment` }),
        message({ role: 'assistant', content: 'leader summary between rounds' }),
        child('round-2-child', true),
      ],
      [
        { ...notice('n-r1'), terminalStatus: 'aborted', terminalError: 'timeout' },
        notice('n-r2', 'round-2-child'),
      ],
      true,
    );
    expect(states).toHaveLength(2);
    expect(findCouncilMemberState(states, { noticeId: 'n-r1' })?.status).toBe('aborted');
    expect(findCouncilMemberState(states, { childSessionId: 'round-2-child' })?.status).toBe(
      'running',
    );
    expect(findCouncilMemberState(states, { role })).toBeUndefined();
  });
});
