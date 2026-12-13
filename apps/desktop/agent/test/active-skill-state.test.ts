import { describe, expect, it, vi } from 'vitest';
import {
  ACTIVE_SKILL_AUTO_PINNED_TOOL_IDS,
  buildActiveSkillPinnedToolIds,
  clearActiveSkill,
  readActiveSkillMetadata,
  readLatestActiveSkillMetadata,
  resolveActiveSkillLayers,
  resolveLatestActiveSkillMetadata,
} from '../src/runtime/activeSkillState';
import {
  countAnsweredAskAuthors,
  hasUnansweredAskAuthor,
  readLatestMethodologyActivation,
} from '../src/runtime/methodologyDiscipline';
import type { SessionMessage, SkillExecutorRef } from '../src/types';

function tool(metadata: Record<string, unknown>): SessionMessage {
  return {
    id: 'tool',
    role: 'tool',
    content: '',
    createdAt: 0,
    toolResults: [{ toolCallId: 'call', toolName: 'skill', output: '', metadata }],
  };
}

describe('active skill state shared by native and CLI consumers', () => {
  it('normalizes the same field group, without trusting invalid permission/tool/kind values', () => {
    expect(
      readActiveSkillMetadata({
        activeSkill: {
          name: 'method',
          allowedTools: ['query_story', null, 2],
          permission: 'admin',
          kind: 'other',
          produces: '  chapter  ',
        },
      }),
    ).toEqual({
      name: 'method',
      allowedTools: ['query_story'],
      permission: undefined,
      kind: undefined,
      produces: 'chapter',
    });
    expect(readActiveSkillMetadata(undefined)).toBeUndefined();
    expect(readActiveSkillMetadata({ activeSkill: 'untrusted' })).toBeUndefined();
  });

  it('the latest load replaces earlier metadata instead of merging stale fields', () => {
    expect(
      readLatestActiveSkillMetadata([
        tool({
          activeSkill: { name: 'old', permission: 'readonly', allowedTools: ['query_story'] },
        }),
        tool({ activeSkill: { name: 'new' } }),
      ]),
    ).toEqual({
      name: 'new',
      permission: undefined,
      allowedTools: undefined,
      kind: undefined,
      produces: undefined,
    });
  });

  it('an end mark clears methodology state, and a later load begins a new methodology', () => {
    const loaded = tool({ activeSkill: { name: 'method', kind: 'methodology' } });
    const ended = tool({ activeSkillEnd: true });
    expect(readLatestActiveSkillMetadata([loaded, ended])).toBeUndefined();
    expect(readLatestActiveSkillMetadata([loaded, ended, loaded])).toMatchObject({
      name: 'method',
      kind: 'methodology',
    });
  });

  it('an end mark clears ANY active skill (including ordinary non-methodology skills)', () => {
    expect(
      readLatestActiveSkillMetadata([
        tool({
          activeSkill: {
            name: 'search-boost-fast',
            allowedTools: ['dispatch_researcher', 'present_result'],
            permission: 'readonly',
          },
        }),
        tool({ activeSkillEnd: true }),
      ]),
    ).toBeUndefined();
  });

  it('clearActiveSkill clears non-methodology skills while preserving methodology skills when onlyNonMethodology is true', () => {
    const nonMethodMsgs = [
      tool({
        activeSkill: {
          name: 'search-boost-fast',
          allowedTools: ['dispatch_researcher', 'present_result'],
          permission: 'readonly',
        },
      }),
    ];
    expect(readLatestActiveSkillMetadata(nonMethodMsgs)?.name).toBe('search-boost-fast');
    expect(clearActiveSkill(nonMethodMsgs, { onlyNonMethodology: true })).toBe(true);
    expect(readLatestActiveSkillMetadata(nonMethodMsgs)).toBeUndefined();

    const methodMsgs = [
      tool({
        activeSkill: {
          name: 'six-step-method',
          kind: 'methodology',
          allowedTools: ['scene_graph_update'],
        },
      }),
    ];
    expect(clearActiveSkill(methodMsgs, { onlyNonMethodology: true })).toBe(false);
    expect(readLatestActiveSkillMetadata(methodMsgs)?.name).toBe('six-step-method');
    expect(clearActiveSkill(methodMsgs)).toBe(true);
    expect(readLatestActiveSkillMetadata(methodMsgs)).toBeUndefined();
  });

  it('non-methodology skills expire across a subsequent real user turn boundary while ignoring session_state_note', () => {
    const loaded = tool({
      activeSkill: {
        name: 'search-boost-fast',
        allowedTools: ['dispatch_researcher', 'present_result'],
        permission: 'readonly',
      },
    });
    const stateNote: SessionMessage = {
      id: 'note',
      role: 'user',
      kind: 'session_state_note',
      content: 'state',
      createdAt: 1,
    };
    const nextUserTurn: SessionMessage = {
      id: 'u2',
      role: 'user',
      content: '写第一章',
      createdAt: 2,
    };
    expect(readLatestActiveSkillMetadata([loaded, stateNote])?.name).toBe('search-boost-fast');
    expect(readLatestActiveSkillMetadata([loaded, stateNote, nextUserTurn])).toBeUndefined();

    const methodLoaded = tool({
      activeSkill: {
        name: 'six-step-method',
        kind: 'methodology',
        allowedTools: ['scene_graph_update'],
      },
    });
    expect(readLatestActiveSkillMetadata([methodLoaded, nextUserTurn])?.name).toBe(
      'six-step-method',
    );
  });

  it('buildActiveSkillPinnedToolIds auto-pins skill_resource_* for overlays and adds end_methodology only for kind=methodology', () => {
    expect(buildActiveSkillPinnedToolIds(undefined)).toBeUndefined();
    expect(buildActiveSkillPinnedToolIds({})).toBeUndefined();
    const overlayPinned = buildActiveSkillPinnedToolIds({ name: 'cold-start-backbone' });
    expect(overlayPinned).toEqual([...ACTIVE_SKILL_AUTO_PINNED_TOOL_IDS]);
    expect(overlayPinned).not.toContain('end_methodology');
    expect(
      buildActiveSkillPinnedToolIds({
        name: 'six-step-method',
        kind: 'methodology',
        allowedTools: ['scene_graph_update'],
      }),
    ).toEqual([
      'scene_graph_update',
      'end_methodology',
      'skill_resource_list',
      'skill_resource_read',
    ]);
  });

  it('resolves current skill fields through the injected loader, without filesystem access', async () => {
    const loadSkill = vi.fn(async () => ({
      name: 'current',
      allowedTools: ['read_file'],
      permission: 'suggest',
      kind: 'methodology',
      produces: 'outline',
    }));
    const skillExecutor = { loadSkill } as unknown as SkillExecutorRef;
    const result = await resolveLatestActiveSkillMetadata(
      { sessionId: 'session', skillExecutor },
      { name: 'old', allowedTools: ['write_file'] },
    );
    expect(loadSkill).toHaveBeenCalledWith('session', 'old');
    expect(result).toEqual({
      name: 'current',
      allowedTools: ['read_file'],
      permission: 'suggest',
      kind: 'methodology',
      produces: 'outline',
    });
  });

  it('a missing source or unavailable loader retains recorded restrictions without inventing instructions', async () => {
    const metadata = { name: 'gone', allowedTools: ['read_file'] };
    expect(
      await resolveLatestActiveSkillMetadata(
        {
          sessionId: 'session',
          skillExecutor: { loadSkill: async () => undefined } as unknown as SkillExecutorRef,
        },
        metadata,
      ),
    ).toEqual(metadata);
    expect(await resolveLatestActiveSkillMetadata({ sessionId: 'session' }, metadata)).toBe(
      metadata,
    );
  });

  it('loader failure remains observable to the caller', async () => {
    const skillExecutor = {
      loadSkill: async () => {
        throw new Error('skill read failed');
      },
    } as unknown as SkillExecutorRef;
    await expect(
      resolveLatestActiveSkillMetadata({ sessionId: 'session', skillExecutor }, { name: 'method' }),
    ).rejects.toThrow('skill read failed');
  });

  it('dual-layer: direct switch from methodology A to methodology B replaces A immediately without end_methodology', () => {
    const methodA = tool({
      activeSkill: {
        name: 'six-step-method',
        kind: 'methodology',
        produces: 'scene-design',
        allowedTools: ['scene_graph_update'],
      },
    });
    const methodB = tool({
      activeSkill: {
        name: 'desire-emotion-method',
        kind: 'methodology',
        produces: 'character-design',
        allowedTools: ['asset_cards_update', 'growth_curve_update'],
      },
    });
    const askA: SessionMessage = {
      id: 'a1',
      role: 'tool',
      content: '',
      createdAt: 1,
      toolResults: [
        {
          toolCallId: 'ask-a1',
          toolName: 'ask_author',
          output: 'ok',
          metadata: { authorAnswer: { kind: 'candidate', index: 0, text: 'A' } },
        },
      ],
    };

    const messages = [methodA, askA, methodB];
    expect(readLatestActiveSkillMetadata(messages)).toMatchObject({
      name: 'desire-emotion-method',
      kind: 'methodology',
      produces: 'character-design',
      allowedTools: ['asset_cards_update', 'growth_curve_update'],
    });
    expect(readLatestMethodologyActivation(messages)).toEqual({
      status: 'active-methodology',
      skillName: 'desire-emotion-method',
    });
    // Direct switch resets Q&A count for the new methodology round.
    expect(countAnsweredAskAuthors(messages)).toBe(0);
  });

  it('dual-layer: temporary non-methodology overlay B over methodology A restores A (and its Q&A count) on end_methodology, turn-end clear, or cold-restart turn boundary, then cleanly exits A on final end_methodology', () => {
    const u1: SessionMessage = {
      id: 'u1',
      role: 'user',
      content: '用六步法设计场景',
      createdAt: 1,
    };
    const methodA = tool({
      activeSkill: {
        name: 'six-step-method',
        kind: 'methodology',
        produces: 'scene-design',
        allowedTools: ['scene_graph_update', 'creative_brief_update'],
      },
    });
    const askAssistantA: SessionMessage = {
      id: 'asst-a',
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'ask-a1', name: 'ask_author', arguments: '{}' }],
      createdAt: 2,
    };
    const askResultA: SessionMessage = {
      id: 'tool-a',
      role: 'tool',
      content: '',
      createdAt: 3,
      toolResults: [
        {
          toolCallId: 'ask-a1',
          toolName: 'ask_author',
          output: 'ok',
          metadata: { authorAnswer: { kind: 'candidate', index: 0, text: '选方向1' } },
        },
      ],
    };
    const u2: SessionMessage = { id: 'u2', role: 'user', content: '临时搜下资料', createdAt: 4 };
    const overlayB = tool({
      activeSkill: {
        name: 'search-boost-fast',
        allowedTools: ['dispatch_researcher', 'present_result'],
        permission: 'readonly',
      },
    });
    const overlayAbortedAskAssistant: SessionMessage = {
      id: 'asst-b',
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'ask-b1', name: 'ask_author', arguments: '{}' }],
      createdAt: 5,
    };
    const overlayAbortedAskResult: SessionMessage = {
      id: 'tool-b',
      role: 'tool',
      content: '',
      createdAt: 6,
      toolResults: [
        {
          toolCallId: 'ask-b1',
          toolName: 'ask_author',
          output: 'aborted',
          metadata: { authorAnswer: { kind: 'aborted' } },
        },
      ],
    };
    const endOverlay = tool({ activeSkillEnd: true });
    const u3: SessionMessage = { id: 'u3', role: 'user', content: '继续六步法', createdAt: 7 };
    const endMethodA = tool({ activeSkillEnd: true });
    const u4: SessionMessage = { id: 'u4', role: 'user', content: '开始写正文', createdAt: 8 };

    // 1. While overlay B is active in Turn 2: B shadows A.
    const duringB = [u1, methodA, askAssistantA, askResultA, u2, overlayB];
    expect(readLatestActiveSkillMetadata(duringB)).toMatchObject({
      name: 'search-boost-fast',
      permission: 'readonly',
    });
    expect(readLatestMethodologyActivation(duringB)).toEqual({ status: 'other-skill' });

    // 2. Exiting B via end_methodology immediately restores underlying A + A's answered count (and ignores B's aborted ask).
    const afterEndB = [
      u1,
      methodA,
      askAssistantA,
      askResultA,
      u2,
      overlayB,
      overlayAbortedAskAssistant,
      overlayAbortedAskResult,
      endOverlay,
    ];
    expect(readLatestActiveSkillMetadata(afterEndB)).toMatchObject({
      name: 'six-step-method',
      kind: 'methodology',
      produces: 'scene-design',
    });
    expect(readLatestMethodologyActivation(afterEndB)).toEqual({
      status: 'active-methodology',
      skillName: 'six-step-method',
    });
    expect(countAnsweredAskAuthors(afterEndB)).toBe(1);
    expect(hasUnansweredAskAuthor(afterEndB)).toBe(false);

    // 3. Exiting A itself in Turn 3 (after B was exited in Turn 2) completely ends A -> Turn 4 has NO active skill (no resurrection).
    const afterEndA = [...afterEndB, u3, endMethodA, u4];
    expect(readLatestActiveSkillMetadata(afterEndA)).toBeUndefined();
    expect(readLatestMethodologyActivation(afterEndA)).toEqual({ status: 'ended' });

    // 4. Cold-restart path (NO endOverlay, NO in-memory WeakMap clear — only Turn 3 user boundary):
    // Turn 3 restores A + Q&A count; Turn 3 end_methodology exits A -> Turn 4 is undefined!
    const coldTurn3 = [
      u1,
      methodA,
      askAssistantA,
      askResultA,
      u2,
      overlayB,
      overlayAbortedAskAssistant,
      overlayAbortedAskResult,
      u3,
    ];
    expect(readLatestActiveSkillMetadata(coldTurn3)).toMatchObject({
      name: 'six-step-method',
      kind: 'methodology',
    });
    expect(readLatestMethodologyActivation(coldTurn3)).toEqual({
      status: 'active-methodology',
      skillName: 'six-step-method',
    });
    expect(countAnsweredAskAuthors(coldTurn3)).toBe(1);
    expect(hasUnansweredAskAuthor(coldTurn3)).toBe(false);

    const coldTurn4AfterEnd = [...coldTurn3, endMethodA, u4];
    expect(readLatestActiveSkillMetadata(coldTurn4AfterEnd)).toBeUndefined();
    expect(readLatestMethodologyActivation(coldTurn4AfterEnd)).toEqual({ status: 'ended' });

    // 5. Same-process turn-end clearActiveSkill({ onlyNonMethodology: true }) immediately restores A without waiting for u3.
    const turn2EndClear = [
      u1,
      methodA,
      askAssistantA,
      askResultA,
      u2,
      overlayB,
      overlayAbortedAskAssistant,
      overlayAbortedAskResult,
    ];
    expect(clearActiveSkill(turn2EndClear, { onlyNonMethodology: true })).toBe(true);
    expect(readLatestActiveSkillMetadata(turn2EndClear)).toMatchObject({
      name: 'six-step-method',
      kind: 'methodology',
    });
    expect(countAnsweredAskAuthors(turn2EndClear)).toBe(1);
    expect(hasUnansweredAskAuthor(turn2EndClear)).toBe(false);
    // Calling onlyNonMethodology a second time leaves methodology A untouched.
    expect(clearActiveSkill(turn2EndClear, { onlyNonMethodology: true })).toBe(false);
    expect(readLatestActiveSkillMetadata(turn2EndClear)?.name).toBe('six-step-method');
  });

  it('dual-layer: consecutive non-methodology skills B1 -> B2 over methodology A restore A (not B1) when B2 clears or exits', () => {
    const methodA = tool({
      activeSkill: {
        name: 'four-causes-method',
        kind: 'methodology',
        produces: 'story-premise',
        allowedTools: ['creative_brief_update'],
      },
    });
    const overlayB1 = tool({
      activeSkill: {
        name: 'search-boost-fast',
        allowedTools: ['dispatch_researcher'],
        permission: 'readonly',
      },
    });
    const overlayB2 = tool({
      activeSkill: {
        name: 'search-boost-complex',
        allowedTools: ['dispatch_researcher', 'present_result'],
        permission: 'readonly',
      },
    });
    const endB2 = tool({ activeSkillEnd: true });

    const duringB2 = [methodA, overlayB1, overlayB2];
    expect(readLatestActiveSkillMetadata(duringB2)?.name).toBe('search-boost-complex');
    expect(resolveActiveSkillLayers(duringB2).methodology?.skill.name).toBe('four-causes-method');

    const afterEndB2 = [methodA, overlayB1, overlayB2, endB2];
    expect(readLatestActiveSkillMetadata(afterEndB2)?.name).toBe('four-causes-method');

    const afterClearB2 = [methodA, overlayB1, overlayB2];
    expect(clearActiveSkill(afterClearB2, { onlyNonMethodology: true })).toBe(true);
    expect(readLatestActiveSkillMetadata(afterClearB2)?.name).toBe('four-causes-method');
  });
});
