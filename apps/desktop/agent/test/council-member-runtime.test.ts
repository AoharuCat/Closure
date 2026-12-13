import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { PiNativeChildInput } from '@closure/shared-contracts';
import type { WorkbenchDiscussionPlan } from '../../../../packages/shared-contracts/src/contracts/workbench-discussion';
import { createWorkflowRuntime } from '../src/runtime/workflow';
import { closeDb } from '../src/agent/persistence';
import { registry } from '../src/tool/registry';
import { dispatchCouncilMemberTool } from '../src/tool/dispatch-council';
import type { GenerateFn } from '../src/nodes/llm-node';
import type { ChildStreamEvent, ToolContext } from '../src/types';
import { scriptedNativePorts } from './scriptedNativeFixtures';
import { rmBestEffort } from './rmBestEffort';

// Agent consumer coverage. Real immutable claims, source validation and canonical
// material injection are exercised by shell's workbenchDiscussionRuntime tests.
describe('council member native consumer', () => {
  let projectPath: string;
  beforeEach(() => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'closure-council-member-'));
    registry.__clearForTest();
    registry.register({
      id: 'project_meta',
      description: 'Read project',
      parameters: z.object({}),
      execute: async () => ({ title: 'project_meta', output: 'Actual readonly evidence' }),
    });
    registry.register({
      id: 'chapter_read',
      description: 'Read chapter',
      parameters: z.object({}),
      execute: async () => {
        throw new Error('Unavailable without a chapter scope');
      },
    });
  });
  afterEach(() => {
    registry.__clearForTest();
    closeDb(projectPath);
    rmBestEffort(projectPath);
  });

  function fixture(generate: GenerateFn) {
    const ports = scriptedNativePorts(generate);
    const runtime = createWorkflowRuntime({ generate, nativeDialogue: ports });
    const parent = runtime.createSession({ agentName: 'creative-director', projectPath });
    const plan: WorkbenchDiscussionPlan = {
      ref: {
        projectPath,
        sessionId: parent.id,
        conversationId: '7',
        entryId: '11',
        id: 'round-one',
        sha256: 'a'.repeat(64),
      },
      topic: '评议本轮草案',
      objective: '给出独立意见',
      method: '三席独立',
      round: 1,
      maxRounds: 1,
      members: ['skeptic', 'emotion', 'reader'].map((id) => ({
        id,
        perspective: id,
        instruction: '据材料判断',
        modelRef: { keyId: 'owned', modelId: id },
      })),
      admission: 'interpreted-current-author-request',
      claimedMemberIds: [],
      readTools: ['project_meta'],
    };
    ports.readNativeDiscussionPlan = vi.fn(async () => structuredClone(plan));
    const claimed = new Set<string>();
    ports.claimNativeDiscussionMember = vi.fn(async (input) => {
      if (claimed.has(input.params.memberId))
        throw new Error('workbench-discussion-member-already-claimed');
      claimed.add(input.params.memberId);
      return { kind: 'native-discussion-claim' as const };
    });
    const original = {
      sessionId: parent.id,
      originalRequestId: 'author-request',
      toolOccurrence: {
        kind: 'live-tool' as const,
        sourceMessageId: '15',
        callId: 'dispatch',
        callIndex: 0,
        toolName: 'dispatch_council_member',
      },
    };
    const events: ChildStreamEvent[] = [];
    const ctx: ToolContext = {
      sessionId: parent.id,
      projectPath,
      abort: new AbortController().signal,
      skillExecutor: runtime,
      nativeTurnReference: original,
      emitChildEvent: (event) => events.push(event),
    };
    return { ports, runtime, parent, plan, ctx, events };
  }

  it('three identities each read twice then complete one discussion round beyond maxRounds=1', async () => {
    const rounds = new Map<string, number>();
    const generate = vi.fn<GenerateFn>(async (_messages, _system, tools, _signal, options) => {
      const model = options?.modelRef?.modelId ?? 'missing';
      const round = (rounds.get(model) ?? 0) + 1;
      rounds.set(model, round);
      expect(tools.map((tool) => tool.id)).toEqual(['project_meta']);
      return round < 3
        ? {
            content: '',
            finishReason: 'tool_calls',
            toolCalls: [{ id: `${model}-${round}`, name: 'project_meta', arguments: '{}' }],
          }
        : { content: `方向：${model}的真实意见\n理由：已独立查证两次。`, finishReason: 'stop' };
    });
    const test = fixture(generate);
    const results = await Promise.all(
      test.plan.members.map((member) =>
        dispatchCouncilMemberTool.execute({ plan: test.plan.ref, memberId: member.id }, test.ctx),
      ),
    );
    for (const [index, result] of results.entries()) {
      const member = test.plan.members[index];
      expect(result.output).toContain(`${member.id}的真实意见`);
      expect(result.metadata).toMatchObject({
        ok: true,
        plan: test.plan.ref,
        memberId: member.id,
        resolvedModelRef: member.modelRef,
        perspective: member.perspective,
        terminal: { status: 'completed', committedRounds: 3 },
      });
      const childId = result.metadata?.childSessionId as string;
      expect(result.metadata?.childRequestId).toBe(`child:${childId}`);
      expect(test.runtime.getSession(childId)).toBeUndefined(); // terminal survives ephemeral eviction
      expect(test.events).toContainEqual(
        expect.objectContaining({
          sessionId: childId,
          event: { type: 'model-selected', data: { ...member.modelRef, sceneTag: 'council' } },
        }),
      );
    }
    expect(generate).toHaveBeenCalledTimes(9);
    for (const [input] of vi.mocked(test.ports.runNativeChild).mock.calls) {
      expect(input.tools.map((tool) => tool.id)).toEqual(['project_meta']);
      expect(input.toolCandidates?.map((tool) => tool.id)).toEqual(['project_meta']);
      expect(input.maxRounds).toBeUndefined(); // discussion count never becomes a generation allowance
    }
    expect(test.ports.claimNativeDiscussionMember).toHaveBeenCalledTimes(3);
    const duplicate = await dispatchCouncilMemberTool.execute(
      { plan: test.plan.ref, memberId: 'skeptic' },
      test.ctx,
    );
    expect(duplicate.metadata?.ok).toBe(false);
    expect(duplicate.metadata).not.toHaveProperty('childSessionId');
    expect(generate).toHaveBeenCalledTimes(9);
  });

  it.each(['throw', 'error', 'aborted', 'abort-throw'] as const)(
    'retains streamed partial text, committed-round count and identity on native %s',
    async (failure) => {
      const test = fixture(vi.fn<GenerateFn>());
      vi.mocked(test.ports.runNativeChild).mockImplementationOnce(
        async (input: PiNativeChildInput) => {
          input.onEvent?.({
            kind: 'assistant',
            messageId: 'first',
            nativeEntryId: '21',
            text: '已形成的意见',
            toolCalls: [],
          });
          input.onEvent?.({
            kind: 'delta',
            messageId: 'second',
            field: 'text',
            text: '后续部分意见',
          });
          if (failure === 'throw') throw new Error('provider connection failed');
          if (failure === 'abort-throw') throw new DOMException('author cancelled', 'AbortError');
          return failure === 'error'
            ? { status: 'error', error: 'read-context-unavailable:source-mismatch' }
            : { status: 'aborted' };
        },
      );
      const result = await dispatchCouncilMemberTool.execute(
        { plan: test.plan.ref, memberId: 'skeptic' },
        test.ctx,
      );
      const input = vi.mocked(test.ports.runNativeChild).mock.calls[0][0];
      expect(result.metadata).toMatchObject({
        ok: false,
        plan: test.plan.ref,
        memberId: 'skeptic',
        childSessionId: input.childSessionId,
        childRequestId: input.requestId,
        resolvedModelRef: { keyId: 'owned', modelId: 'skeptic' },
        terminal: {
          status: failure === 'aborted' || failure === 'abort-throw' ? 'aborted' : 'error',
          content: '后续部分意见',
          committedRounds: 1,
        },
      });
      expect(result.output).toContain('后续部分意见');
      expect(result.output).toContain(
        failure === 'aborted' || failure === 'abort-throw'
          ? '已取消'
          : failure === 'error'
            ? 'source-mismatch'
            : 'provider connection failed',
      );
      expect(test.ports.runNativeChild).toHaveBeenCalledTimes(1);
    },
  );

  it('a real provider output stop is partial even when its text is nonempty', async () => {
    const test = fixture(vi.fn<GenerateFn>());
    vi.mocked(test.ports.runNativeChild).mockResolvedValueOnce({
      status: 'completed',
      content: '因长度限制留下的意见',
      nativeConversationId: '7',
      committedRounds: 2,
      stopReason: 'length',
    });
    const result = await dispatchCouncilMemberTool.execute(
      { plan: test.plan.ref, memberId: 'reader' },
      test.ctx,
    );
    expect(result.metadata).toMatchObject({
      ok: false,
      terminal: { status: 'stopped', reason: 'output-limit', committedRounds: 2 },
    });
    expect(result.output).toContain('实际输出长度限制');
    expect(result.output).toContain('因长度限制留下的意见');
  });

  it('an empty host read face stays empty and still permits an independent native opinion', async () => {
    const generate = vi.fn<GenerateFn>(async (_messages, system, tools) => {
      expect(tools).toEqual([]);
      expect(system).toContain('不要求先建集纲');
      return {
        content: '方向：直接评议已有材料\n理由：没有可用的额外查证工具。',
        finishReason: 'stop',
      };
    });
    const test = fixture(generate);
    test.plan.readTools = [];
    const result = await dispatchCouncilMemberTool.execute(
      { plan: test.plan.ref, memberId: 'skeptic' },
      test.ctx,
    );
    expect(result.metadata?.ok).toBe(true);
    const input = vi.mocked(test.ports.runNativeChild).mock.calls[0][0];
    expect(input.tools).toEqual([]);
    expect(input.toolCandidates).toEqual([]);
    expect(generate).toHaveBeenCalledTimes(1);
  });
});
