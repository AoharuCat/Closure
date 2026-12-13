// Pure tool/contract boundaries; real native consent/claim/recovery lives in shell native fixtures.
import { describe, expect, it, vi } from 'vitest';
import type {
  ExplicitChildExecution,
  ExplicitChildInvokeOptions,
  ExplicitChildTerminal,
  ToolContext,
} from '../src/types';
import {
  COUNCIL_MEMBER_ALLOWED_TOOLS,
  COUNCIL_MEMBER_ROLE,
  COUNCIL_SCENE_TAG,
  buildCouncilMemberVars,
  dispatchCouncilMemberTool,
  planCouncilDiscussionTool,
  resolveCouncilMemberAllowedTools,
} from '../src/tool/dispatch-council';
import { registerBuiltinTools } from '../src/tool/builtin';
import { registry } from '../src/tool/registry';
import { classifyTool, filterToolsForPolicy } from '../src/runtime/toolPolicy';
import { loadAgentPrompt } from '../src/prompt/agentPrompt';
import { YAML_AGENT_SLOT } from '../src/runtime/taskModelRouting';
import {
  matchesCurrentAuthorCorpus,
  type WorkbenchDiscussionPlan,
  type WorkbenchDiscussionRequest,
} from '../../../../packages/shared-contracts/src/contracts/workbench-discussion';
registerBuiltinTools();
const ref = {
  projectPath: 'p',
  sessionId: 'leader',
  conversationId: '7',
  id: 'plan',
  entryId: '11',
  sha256: 'a'.repeat(64),
};
const original = {
  sessionId: 'leader',
  originalRequestId: 'actual-author',
  toolOccurrence: {
    kind: 'live-tool' as const,
    sourceMessageId: '10',
    callId: 'planner',
    callIndex: 0,
    toolName: 'workbench_plan_discussion',
  },
};
const request: WorkbenchDiscussionRequest = {
  id: 'plan',
  topic: 'Motive',
  objective: 'Find contradiction',
  method: 'One skeptical view',
  round: 1,
  maxRounds: 2,
  members: [{ id: 'skeptic', perspective: 'Skeptic', instruction: 'Read only' }],
  basis: { kind: 'proposal' },
};
const plan = (admission: WorkbenchDiscussionPlan['admission']): WorkbenchDiscussionPlan => ({
  ref,
  ...request,
  members: request.members.map((member) => ({
    ...member,
    modelRef: { keyId: 'owned', modelId: 'bounded' },
  })),
  admission,
  claimedMemberIds: [],
});
function context() {
  return {
    sessionId: 'leader',
    projectPath: 'p',
    abort: new AbortController().signal,
    nativeTurnReference: original,
  } as ToolContext;
}
describe('immutable native council tool boundary', () => {
  it('rejects the obsolete unbound free-form dispatch shape', () => {
    expect(
      dispatchCouncilMemberTool.parameters.safeParse({
        topic: 'old',
        perspective: 'old',
        instruction: 'old',
        modelOverride: 'other',
      }).success,
    ).toBe(false);
  });
  it('requires actual native occurrence and planner/dispatcher ports', async () => {
    await expect(
      planCouncilDiscussionTool.execute(request, { ...context(), nativeTurnReference: undefined }),
    ).rejects.toThrow('native-planner-unavailable');
    await expect(
      dispatchCouncilMemberTool.execute({ plan: ref, memberId: 'skeptic' }, context()),
    ).rejects.toThrow('native-dispatch-unavailable');
  });
  it('passes the exact plan/member/native occurrence and returns authoritative completion with identity', async () => {
    const terminal: ExplicitChildTerminal = {
      status: 'completed',
      content: 'Actual opinion',
      committedRounds: 3,
    };
    const runAgentWithExplicitSystem = vi.fn(async () => ({
      content: 'stale projection',
      terminal,
      childSessionId: 'child-1',
      childRequestId: 'child:child-1',
      perspective: 'Skeptic',
      resolvedModelRef: { keyId: 'owned', modelId: 'bounded' },
    }));
    const ctx = { ...context(), skillExecutor: { runAgentWithExplicitSystem } };
    const result = await dispatchCouncilMemberTool.execute({ plan: ref, memberId: 'skeptic' }, ctx);
    expect(runAgentWithExplicitSystem).toHaveBeenCalledWith(
      'leader',
      COUNCIL_MEMBER_ROLE,
      {},
      expect.objectContaining({
        allowedTools: resolveCouncilMemberAllowedTools(),
        sceneTag: COUNCIL_SCENE_TAG,
        discussionMember: { plan: ref, memberId: 'skeptic', original },
        onTerminal: expect.any(Function),
      }),
    );
    expect(result.output).toContain('Actual opinion');
    expect(result.output).not.toContain('stale projection');
    expect(result.metadata).toMatchObject({
      ok: true,
      plan: ref,
      memberId: 'skeptic',
      perspective: 'Skeptic',
      childSessionId: 'child-1',
      childRequestId: 'child:child-1',
      resolvedModelRef: { keyId: 'owned', modelId: 'bounded' },
      terminal,
    });
  });
  it.each(['error', 'aborted', 'stopped'] as const)(
    'keeps partial text and the selected identity when %s is reported before throwing',
    async (status) => {
      const terminal: ExplicitChildTerminal = {
        status,
        content: '已确认的一部分意见',
        committedRounds: 2,
        error:
          status === 'error'
            ? 'read-context-unavailable:source-mismatch'
            : status === 'aborted'
              ? 'author cancelled'
              : 'turn-round-budget-exceeded:maxRounds=1',
        ...(status === 'stopped' ? { reason: 'max-rounds' as const } : {}),
      };
      const identity: ExplicitChildExecution = {
        childSessionId: 'child-1',
        childRequestId: 'child:child-1',
        resolvedModelRef: { keyId: 'owned', modelId: 'bounded' },
        perspective: 'Skeptic',
      };
      const runAgentWithExplicitSystem = vi.fn(
        async (
          _parent: string,
          _role: string,
          _vars: Record<string, string>,
          options?: ExplicitChildInvokeOptions,
        ) => {
          options?.onTerminal?.(terminal, identity);
          throw new Error('outer error');
        },
      );
      const result = await dispatchCouncilMemberTool.execute(
        { plan: ref, memberId: 'skeptic' },
        { ...context(), skillExecutor: { runAgentWithExplicitSystem } },
      );
      expect(result.metadata).toMatchObject({
        ok: false,
        plan: ref,
        memberId: 'skeptic',
        ...identity,
        terminal,
        error: terminal.error,
      });
      expect(result.output).toContain(terminal.content);
      expect(result.output).toContain(terminal.error);
      expect(result.output).toContain('部分内容');
      expect(result.output).not.toContain('成员没有返回');
      expect(result.output).not.toContain('outer error');
      expect(runAgentWithExplicitSystem).toHaveBeenCalledTimes(1);
    },
  );
  it.each([
    'workbench-discussion-stale-plan',
    'read-context-unavailable:source-mismatch',
    'workbench-effect-not-authorized',
  ])(
    'pre-claim refusal preserves %s without inventing a selected model or child',
    async (error) => {
      const result = await dispatchCouncilMemberTool.execute(
        { plan: ref, memberId: 'skeptic' },
        {
          ...context(),
          skillExecutor: {
            runAgentWithExplicitSystem: vi.fn(async () => {
              throw new Error(error);
            }),
          },
        },
      );
      expect(result.output).toContain('尚未派发');
      expect(result.output).toContain(error);
      expect(result.metadata).toMatchObject({
        ok: false,
        reason: 'refused',
        error,
        plan: ref,
        memberId: 'skeptic',
      });
      expect(result.metadata).not.toHaveProperty('childSessionId');
      expect(result.metadata).not.toHaveProperty('resolvedModelRef');
    },
  );
  it('nonempty content without an authoritative terminal never implies successful completion', async () => {
    const result = await dispatchCouncilMemberTool.execute(
      { plan: ref, memberId: 'skeptic' },
      {
        ...context(),
        skillExecutor: {
          runAgentWithExplicitSystem: vi.fn(async () => ({
            content: 'unconfirmed text',
            childSessionId: 'child-1',
          })),
        },
      },
    );
    expect(result.metadata?.ok).toBe(false);
    expect(result.output).toContain('unconfirmed text');
    expect(result.output).toContain('部分内容');
  });
  it('does not suggest replay when the existing runner refuses or returns no content', async () => {
    for (const fail of [false, true]) {
      const runAgentWithExplicitSystem = vi.fn(async () => {
        if (fail) throw new Error('committed-claim-unresolved');
        return { content: '' };
      });
      const result = await dispatchCouncilMemberTool.execute(
        { plan: ref, memberId: 'skeptic' },
        { ...context(), skillExecutor: { runAgentWithExplicitSystem } },
      );
      expect(result.metadata?.ok).toBe(false);
      expect(result.output).not.toMatch(/重派一次|重试一次/);
    }
  });
  it('generic candidate waiter resolution alone cannot change native admission', async () => {
    const readWorkbenchDiscussion = vi.fn(async () => plan('proposed'));
    const register = vi.fn(async () => ({
      kind: 'candidate' as const,
      index: 0,
      text: '启动这份讨论计划',
    }));
    const result = await planCouncilDiscussionTool.execute(request, {
      ...context(),
      skillExecutor: {
        planWorkbenchDiscussion: vi.fn(async () => plan('proposed')),
        readWorkbenchDiscussion,
      },
      questionChannel: { register } as unknown as ToolContext['questionChannel'],
    });
    expect(register).toHaveBeenCalledWith(
      'leader',
      expect.objectContaining({
        discussionPlan: ref,
        candidates: [{ headline: '启动这份讨论计划' }, { headline: '继续讨论，不派发成员' }],
      }),
      expect.any(AbortSignal),
    );
    expect(readWorkbenchDiscussion).toHaveBeenCalledWith('leader', 'plan');
    expect(JSON.parse(result.output).admission).toBe('proposed');
  });
  it('interpreted-current-author native admission does not create another question', async () => {
    const register = vi.fn();
    const result = await planCouncilDiscussionTool.execute(
      {
        ...request,
        basis: {
          kind: 'interpreted-current-author-request',
          excerpt: 'Ask one skeptic',
          explanation: 'Current direct request',
        },
      },
      {
        ...context(),
        skillExecutor: {
          planWorkbenchDiscussion: vi.fn(async () => plan('interpreted-current-author-request')),
          readWorkbenchDiscussion: vi.fn(),
        },
        questionChannel: { register } as unknown as ToolContext['questionChannel'],
      },
    );
    expect(register).not.toHaveBeenCalled();
    expect(JSON.parse(result.output).admission).toBe('interpreted-current-author-request');
  });
  it('forwards exact already-read draft versions to the canonical host without accepting model-supplied bodies', async () => {
    const draftRefs = [{ sessionId: 'leader', draftId: 'actual-draft', version: 2 }];
    const planWorkbenchDiscussion = vi.fn(async () => plan('interpreted-current-author-request'));
    const params = {
      ...request,
      draftRefs,
      basis: {
        kind: 'interpreted-current-author-request' as const,
        excerpt: 'Ask one skeptic',
        explanation: 'Current direct request',
      },
    };
    await planCouncilDiscussionTool.execute(params, {
      ...context(),
      skillExecutor: { planWorkbenchDiscussion, readWorkbenchDiscussion: vi.fn() },
    });
    expect(planWorkbenchDiscussion).toHaveBeenCalledExactlyOnceWith('leader', params, original);
    expect(
      planCouncilDiscussionTool.parameters.safeParse({
        ...params,
        materials: [{ body: 'model-fabricated material' }],
      }).success,
    ).toBe(false);
  });
  it('creation mode changes visibility only and member manifest remains readonly', () => {
    for (const creationMode of [false, true]) {
      const ids = filterToolsForPolicy({
        tools: registry.all(),
        sessionMode: 'discussion',
        creationMode,
      }).map((tool) => tool.id);
      expect(ids.includes('workbench_plan_discussion')).toBe(creationMode);
      expect(ids.includes('dispatch_council_member')).toBe(creationMode);
    }
    for (const id of COUNCIL_MEMBER_ALLOWED_TOOLS) {
      expect(registry.get(id)).toBeDefined();
      expect(classifyTool(id)).toBe('read');
    }
  });
  it('preserves the real prompt/slot and all template variables', async () => {
    const prompt = await loadAgentPrompt(COUNCIL_MEMBER_ROLE);
    expect(prompt.system).toContain('只读');
    expect(prompt.system).toContain('以你的工具面为准');
    expect(YAML_AGENT_SLOT[COUNCIL_MEMBER_ROLE]).toBe('dispatch');
    expect(Object.keys(buildCouncilMemberVars('topic', 'view')).sort()).toEqual([
      'instruction',
      'othersOutput',
      'perspective',
      'round',
      'topic',
    ]);
  });
  it('matchesCurrentAuthorCorpus accepts initial input, ask_author answers, and segmented combinations while rejecting unrelated excerpts', () => {
    const root = {
      input: { entryId: '1', sha256: 'a'.repeat(64), text: '我们开个创作模式讨论' },
      turnAuthorTexts: [
        '作者选择了候选 4：「挑剔投资人：拷问「反派是自己」还有没有新意」',
        '作者自写答案：「模型池名称为1」',
      ],
    };
    expect(matchesCurrentAuthorCorpus('我们开个创作模式讨论', root)).toBe(true);
    expect(matchesCurrentAuthorCorpus('挑剔投资人：拷问「反派是自己」还有没有新意', root)).toBe(
      true,
    );
    expect(
      matchesCurrentAuthorCorpus(
        '挑剔投资人：拷问「反派是自己」还有没有新意 / 模型池名称为1',
        root,
      ),
    ).toBe(true);
    expect(matchesCurrentAuthorCorpus('完全无关的旧对话内容', root)).toBe(false);
  });
});
