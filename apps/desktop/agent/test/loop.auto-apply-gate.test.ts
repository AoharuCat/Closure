import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { runGatewayPolicyFixture as runPolicyFixture } from './scriptedNativeFixtures';
import { normalizeWorkbenchWriteParameters } from '../src/runtime/toolPolicy';
import type { SessionMessage, ToolDefinition } from '../src/types';

/**
 * Workbench execution-scope write normalization tests (replaces retired CR-001/CR-002
 * selfReviewConfirmed patch-confirmation gate).
 *
 * Under the current Workbench Discussion / Execution contract:
 * - Only `execution` mode authorizes diff/write tools (`requires an authorized execution scope`).
 * - `normalizeWorkbenchWriteParameters` sets `autoApply: true` in `execution` mode and `false`
 *   otherwise (including when `activeSkillPermission` narrows below `execution`).
 * - No caller is asked to resend a `selfReviewConfirmed` self-attestation.
 */
describe('runLoop workbench write normalization and execution-scope gate', () => {
  function makeDiffTool(
    execute = vi.fn(async () => ({ title: 'ok', output: 'applied-to-disk' })),
  ): {
    tool: ToolDefinition;
    execute: ReturnType<typeof vi.fn>;
  } {
    return {
      tool: {
        id: 'growth_curve_update',
        description: 'test diff tool',
        parameters: z.object({
          actions: z.array(z.unknown()).optional(),
          autoApply: z.boolean().optional(),
        }),
        execute,
      },
      execute,
    };
  }

  function toolCall(id: string, args: string) {
    return { id, name: 'growth_curve_update', arguments: args };
  }

  function userMsg(): SessionMessage {
    return { id: 'u1', role: 'user', content: 'go', createdAt: Date.now() };
  }

  it('normalizeWorkbenchWriteParameters：execution/auto 对等归一化 autoApply=true，非授权态/被 skill 收紧归一化 false，不 mutate 入参', () => {
    const args = { actions: [{ op: 'add_curve' }], autoApply: true };
    for (const mode of ['discussion', 'readonly', 'suggest', undefined] as const) {
      const out = normalizeWorkbenchWriteParameters('growth_curve_update', args, mode) as Record<
        string,
        unknown
      >;
      expect(out.autoApply).toBe(false);
      expect(out.actions).toEqual(args.actions);
      expect(args.autoApply).toBe(true);
    }

    // activeSkillPermission 更严时取严生效（session execution/auto + skill discussion/suggest -> false）
    const narrowed = normalizeWorkbenchWriteParameters(
      'growth_curve_update',
      args,
      'execution',
      'discussion',
    ) as Record<string, unknown>;
    expect(narrowed.autoApply).toBe(false);
    const narrowedAuto = normalizeWorkbenchWriteParameters(
      'growth_curve_update',
      args,
      'auto',
      'suggest',
    ) as Record<string, unknown>;
    expect(narrowedAuto.autoApply).toBe(false);

    // execution 与 auto 作用域下 diff 家族（含 info_release_map_update / promise_ledger_update）统一置 autoApply=true
    for (const mode of ['execution', 'auto'] as const) {
      for (const toolId of [
        'growth_curve_update',
        'info_release_map_update',
        'promise_ledger_update',
      ] as const) {
        const execOut = normalizeWorkbenchWriteParameters(toolId, { actions: [] }, mode) as Record<
          string,
          unknown
        >;
        expect(execOut.autoApply).toBe(true);
      }
    }

    // 非 diff 工具或非对象入参原样返回
    expect(normalizeWorkbenchWriteParameters('query_story', args, 'discussion')).toBe(args);
    expect(normalizeWorkbenchWriteParameters('write_file', args, 'discussion')).toBe(args);
    expect(normalizeWorkbenchWriteParameters('growth_curve_update', null, 'execution')).toBe(null);
    expect(normalizeWorkbenchWriteParameters('growth_curve_update', 'oops', 'execution')).toBe(
      'oops',
    );
  });

  it('execution 作用域下 diff 工具直接执行并归一 autoApply=true（无 selfReviewConfirmed 重发门）', async () => {
    const { tool, execute } = makeDiffTool();
    const collected: SessionMessage[] = [];
    let calls = 0;

    await runPolicyFixture({
      sessionId: 'exec-s1',
      projectPath: '.',
      messages: [userMsg()],
      systemPrompt: 'sys',
      tools: [tool],
      maxSteps: 4,
      permissionMode: 'execution',
      generate: async () => {
        calls++;
        if (calls === 1) {
          return {
            content: '执行更新',
            toolCalls: [toolCall('call_1', JSON.stringify({ actions: [{ op: 'add_curve' }] }))],
            finishReason: 'tool_calls',
          };
        }
        return { content: '完成', toolCalls: undefined, finishReason: 'stop' };
      },
      onMessage: (m) => collected.push(m),
      abort: new AbortController().signal,
    });

    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0][0]).toMatchObject({ autoApply: true });
    const toolMessages = collected.filter((m) => m.role === 'tool');
    expect(toolMessages).toHaveLength(1);
    expect(toolMessages[0].content).toBe('applied-to-disk');
    expect(toolMessages[0].content).not.toContain('selfReviewConfirmed');
  });

  it('readonly / discussion / suggest 非授权作用域拦截 diff 工具（零执行）', async () => {
    for (const mode of ['readonly', 'discussion', 'suggest'] as const) {
      const { tool, execute } = makeDiffTool();
      const collected: SessionMessage[] = [];
      let calls = 0;

      await runPolicyFixture({
        sessionId: `blocked-${mode}`,
        projectPath: '.',
        messages: [userMsg()],
        systemPrompt: 'sys',
        tools: [tool],
        maxSteps: 4,
        permissionMode: mode,
        generate: async () => {
          calls++;
          if (calls === 1) {
            return {
              content: '尝试写',
              toolCalls: [toolCall('call_1', JSON.stringify({ autoApply: true }))],
              finishReason: 'tool_calls',
            };
          }
          return { content: '被拒', toolCalls: undefined, finishReason: 'stop' };
        },
        onMessage: (m) => collected.push(m),
        abort: new AbortController().signal,
      });

      expect(execute).not.toHaveBeenCalled();
      const toolMessages = collected.filter((m) => m.role === 'tool');
      expect(toolMessages[0].content).toContain('requires an authorized execution scope');
    }
  });
});
