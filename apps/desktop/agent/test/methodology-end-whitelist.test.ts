import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { assertToolAllowed, classifyTool, filterToolsForPolicy } from '../src/runtime/toolPolicy';
import {
  isActiveSkillEndMetadata,
  readLatestMethodologyActivation,
} from '../src/runtime/methodologyDiscipline';
import { endMethodologyTool } from '../src/tool/end-methodology';
import { runGatewayPolicyFixture as runPolicyFixture } from './scriptedNativeFixtures';
import type { SessionMessage, ToolCall, ToolDefinition } from '../src/types';

// ─────────────────────────────────────────────────────────────────────────────
// 9.3 强制选择互动（task 09-22-e9-3 W2 / D12）：end_methodology 出口 + 白名单内建豁免。
// 覆盖：toolPolicy 豁免（methodology 活跃时 ask_author/end_methodology 可达，零配置防漏配
// 死锁）/ 反扫遇 end 标记即无 activeSkill（历史恢复 + mid-run 消费两消费点）/ 标记非
// activeSkill 形态（防 loadSkill 重建复活，w1-probe T2④-α）/ 非方法论 skill 零豁免。
// ─────────────────────────────────────────────────────────────────────────────

function makeTool(id: string): ToolDefinition {
  return {
    id,
    description: `probe ${id}`,
    parameters: z.object({}),
    execute: async () => ({ title: id, output: `${id} ran` }),
  };
}

function skillLoadMessage(overrides?: { kind?: string; allowedTools?: string[] }): SessionMessage {
  return {
    id: `tool-${Math.random().toString(36).slice(2, 8)}`,
    role: 'tool',
    content: '',
    toolResults: [
      {
        toolCallId: 'tc1',
        toolName: 'skill',
        output: 'payload',
        metadata: {
          activeSkill: {
            name: 'six-step-method',
            allowedTools: overrides?.allowedTools ?? ['scene_graph_read'],
            permission: 'suggest',
            ...(overrides?.kind ? { kind: overrides.kind } : {}),
          },
        },
      },
    ],
    createdAt: Date.now(),
  };
}

function endMarkMessage(): SessionMessage {
  return {
    id: `end-${Math.random().toString(36).slice(2, 8)}`,
    role: 'tool',
    content: '',
    toolResults: [
      {
        toolCallId: 'tc2',
        toolName: 'end_methodology',
        output: 'done',
        metadata: { activeSkillEnd: true },
      },
    ],
    createdAt: Date.now(),
  };
}

describe('toolPolicy — methodology 白名单内建豁免（D12）', () => {
  const TOOLS = [
    makeTool('scene_graph_read'),
    makeTool('ask_author'),
    makeTool('end_methodology'),
    makeTool('query_story'),
  ];
  const base = { sessionMode: 'suggest' as const, activeSkillPermission: undefined };

  it('methodology 活跃：ask_author / end_methodology 豁免可达（不在 allowed-tools 也放行）', () => {
    const visible = filterToolsForPolicy({
      tools: TOOLS,
      ...base,
      activeSkillAllowedTools: ['scene_graph_read'],
      activeSkillKind: 'methodology',
    }).map((t) => t.id);
    expect(visible).toContain('ask_author');
    expect(visible).toContain('end_methodology');
    expect(visible).toContain('scene_graph_read');
    // 白名单外的普通工具照旧被拦（豁免只扩两件，不扩全量）。
    expect(visible).not.toContain('query_story');

    expect(() =>
      assertToolAllowed({
        toolName: 'ask_author',
        ...base,
        activeSkillAllowedTools: ['scene_graph_read'],
        activeSkillKind: 'methodology',
      }),
    ).not.toThrow();
    expect(() =>
      assertToolAllowed({
        toolName: 'end_methodology',
        ...base,
        activeSkillAllowedTools: ['scene_graph_read'],
        activeSkillKind: 'methodology',
      }),
    ).not.toThrow();
  });

  it('Wave 11: ordinary non-methodology skills keep ask_author visible while hiding end_methodology from tool manifest', () => {
    for (const kind of [undefined, 'other-kind']) {
      expect(() =>
        assertToolAllowed({
          toolName: 'ask_author',
          ...base,
          activeSkillAllowedTools: ['scene_graph_read'],
          activeSkillKind: kind,
        }),
      ).not.toThrow();
      expect(() =>
        assertToolAllowed({
          toolName: 'end_methodology',
          ...base,
          activeSkillAllowedTools: ['scene_graph_read'],
          activeSkillKind: kind,
        }),
      ).not.toThrow();
      const visible = filterToolsForPolicy({
        tools: TOOLS,
        ...base,
        activeSkillAllowedTools: ['scene_graph_read'],
        ...(kind ? { activeSkillKind: kind } : {}),
      }).map((t) => t.id);
      expect(visible).toContain('ask_author');
      expect(visible).not.toContain('end_methodology');
    }
  });

  it('无白名单（activeSkillAllowedTools 缺省）：豁免语义无感（本就全放行）', () => {
    expect(() =>
      assertToolAllowed({ toolName: 'anything', ...base, activeSkillKind: 'methodology' }),
    ).not.toThrow();
  });

  it('两工具本体分类为 read（纯编排/标记——readonly/suggest 全档可见性由豁免面保证）', () => {
    expect(classifyTool('ask_author')).toBe('read');
    expect(classifyTool('end_methodology')).toBe('read');
  });

  // ── CR-3（2026-09-23 CR 批 A，反向过滤/外溢闭合）──
  it('ordinary readonly work can ask for a native read context', () => {
    const visible = filterToolsForPolicy({ tools: TOOLS, sessionMode: 'suggest' }).map((t) => t.id);
    expect(visible).toContain('ask_author');
    expect(visible).not.toContain('end_methodology');
    expect(visible).toContain('query_story'); // 其余工具不受牵连
  });

  it('Wave 11: ordinary skill hides end_methodology unless underlying methodology is active', () => {
    for (const kind of [undefined, 'other-kind']) {
      const visible = filterToolsForPolicy({
        tools: TOOLS,
        ...base,
        activeSkillAllowedTools: ['ask_author', 'end_methodology', 'scene_graph_read'],
        ...(kind ? { activeSkillKind: kind } : {}),
      }).map((t) => t.id);
      expect(visible).toContain('ask_author');
      expect(visible).not.toContain('end_methodology');
      expect(visible).toContain('scene_graph_read'); // 白名单正常面不受影响

      const withUnderlying = filterToolsForPolicy({
        tools: TOOLS,
        ...base,
        activeSkillAllowedTools: ['ask_author', 'scene_graph_read'],
        ...(kind ? { activeSkillKind: kind } : {}),
        underlyingMethodologyKind: 'methodology',
      }).map((t) => t.id);
      expect(withUnderlying).toContain('end_methodology');
    }
  });
});

describe('end 标记 — 反扫判定单源（历史恢复消费点）', () => {
  it('isActiveSkillEndMetadata：true 仅认布尔真值；非 activeSkill 形态', () => {
    expect(isActiveSkillEndMetadata({ activeSkillEnd: true })).toBe(true);
    expect(isActiveSkillEndMetadata({ activeSkillEnd: false })).toBe(false);
    expect(isActiveSkillEndMetadata({})).toBe(false);
    expect(isActiveSkillEndMetadata(undefined)).toBe(false);
  });

  it('反扫：methodology 装载 → 段生效；其后 end 标记 → 终局（遇它停扫）', () => {
    expect(
      readLatestMethodologyActivation([skillLoadMessage({ kind: 'methodology' })]).status,
    ).toBe('active-methodology');
    expect(
      readLatestMethodologyActivation([skillLoadMessage({ kind: 'methodology' }), endMarkMessage()])
        .status,
    ).toBe('ended');
    // end 在更早、skill 装载更新 → 重新激活（结束后再载新 skill 合法）。
    expect(
      readLatestMethodologyActivation([endMarkMessage(), skillLoadMessage({ kind: 'methodology' })])
        .status,
    ).toBe('active-methodology');
    // 双层：方法论活跃期叠加临时非方法论 skill，退出或跨真实用户回合后自动恢复 active-methodology，再 end 才彻底 ended。
    const methodMsg = skillLoadMessage({ kind: 'methodology' });
    const overlayMsg = skillLoadMessage({
      kind: 'other-kind',
      allowedTools: ['dispatch_researcher'],
    });
    expect(readLatestMethodologyActivation([methodMsg, overlayMsg]).status).toBe('other-skill');
    expect(readLatestMethodologyActivation([methodMsg, overlayMsg, endMarkMessage()]).status).toBe(
      'active-methodology',
    );
    expect(
      readLatestMethodologyActivation([methodMsg, overlayMsg, endMarkMessage(), endMarkMessage()])
        .status,
    ).toBe('ended');
    expect(
      readLatestMethodologyActivation([
        methodMsg,
        overlayMsg,
        { id: 'u-next', role: 'user', content: '下一轮继续', createdAt: 9 },
      ]).status,
    ).toBe('active-methodology');
  });

  it('runLoop 历史恢复：[装载, end] 历史 → 白名单解除（白名单外探针可调）', async () => {
    const probe = makeTool('echo_probe');
    const messages = [
      { id: 'u0', role: 'user' as const, content: '先前轮', createdAt: 1 },
      skillLoadMessage({ kind: 'methodology' }),
      endMarkMessage(),
      { id: 'u1', role: 'user' as const, content: '继续', createdAt: 2 },
    ];
    let calls = 0;
    const collected: SessionMessage[] = [];
    await runPolicyFixture({
      sessionId: 's1',
      projectPath: '/proj',
      messages,
      systemPrompt: 'sys',
      tools: [probe],
      maxSteps: 5,
      generate: async () => {
        calls++;
        if (calls === 1) {
          return {
            content: '',
            toolCalls: [{ id: 'c1', name: 'echo_probe', arguments: '{}' }],
            finishReason: 'tool_calls',
          };
        }
        return { content: 'done', finishReason: 'stop' };
      },
      onMessage: (m) => collected.push(m),
      abort: new AbortController().signal,
    });
    const toolMsg = collected.find((m) => m.role === 'tool');
    expect(toolMsg?.toolResults?.[0]?.output).toBe('echo_probe ran');
  });

  it('runLoop 历史恢复：仅装载历史 → 白名单仍拦（end 之前不解除）', async () => {
    const probe = makeTool('echo_probe');
    const messages = [
      { id: 'u0', role: 'user' as const, content: '先前轮', createdAt: 1 },
      skillLoadMessage({ kind: 'methodology' }),
      { id: 'u1', role: 'user' as const, content: '继续', createdAt: 2 },
    ];
    const collected: SessionMessage[] = [];
    await runPolicyFixture({
      sessionId: 's1',
      projectPath: '/proj',
      messages,
      systemPrompt: 'sys',
      tools: [probe],
      maxSteps: 3,
      generate: async () => ({
        content: '',
        toolCalls: [{ id: 'c1', name: 'echo_probe', arguments: '{}' } satisfies ToolCall],
        finishReason: 'tool_calls',
      }),
      onMessage: (m) => collected.push(m),
      abort: new AbortController().signal,
    });
    const toolMsg = collected.find((m) => m.role === 'tool');
    expect(toolMsg?.toolResults?.[0]?.output).toContain('is not allowed by active skill');
  });

  it('runLoop mid-run 消费：end_methodology 结果落地后，同 run 后续轮白名单解除', async () => {
    const probe = makeTool('echo_probe');
    const collected: SessionMessage[] = [];
    let calls = 0;
    await runPolicyFixture({
      sessionId: 's1',
      projectPath: '/proj',
      messages: [{ id: 'u1', role: 'user', content: '开始', createdAt: 1 }],
      systemPrompt: 'sys',
      tools: [endMethodologyTool, probe],
      maxSteps: 5,
      generate: async () => {
        calls++;
        if (calls === 1) {
          // 白名单活跃期（装载历史在）先调 end_methodology——豁免保证可达。
          return {
            content: '',
            toolCalls: [{ id: 'c1', name: 'end_methodology', arguments: '{}' }],
            finishReason: 'tool_calls',
          };
        }
        // 标记已入历史 → 本轮探针（白名单外）应可达。
        return {
          content: '',
          toolCalls: [{ id: 'c2', name: 'echo_probe', arguments: '{}' }],
          finishReason: 'tool_calls',
        };
      },
      onMessage: (m) => collected.push(m),
      abort: new AbortController().signal,
    });
    const outputs = collected
      .filter((m) => m.role === 'tool')
      .flatMap((m) => m.toolResults ?? [])
      .map((r) => r.output);
    // end 之后探针成功——无 'not allowed' 错误（白名单从未建立/已解除）。
    expect(outputs).toContain('echo_probe ran');
    expect(outputs.some((o) => o.includes('not allowed'))).toBe(false);
  });

  it('mid-run 消费前置：白名单活跃期（无 end）探针被拦、end_methodology 豁免可达（同 run 对照）', async () => {
    const probe = makeTool('echo_probe');
    const collected: SessionMessage[] = [];
    let calls = 0;
    await runPolicyFixture({
      sessionId: 's1',
      projectPath: '/proj',
      messages: [
        { id: 'u1', role: 'user', content: '开始', createdAt: 1 },
        skillLoadMessage({ kind: 'methodology' }),
        { id: 'u2', role: 'user', content: '继续', createdAt: 2 },
      ],
      systemPrompt: 'sys',
      tools: [endMethodologyTool, probe],
      maxSteps: 5,
      generate: async () => {
        calls++;
        if (calls === 1) {
          return {
            content: '',
            toolCalls: [{ id: 'c1', name: 'echo_probe', arguments: '{}' }],
            finishReason: 'tool_calls',
          };
        }
        return {
          content: '',
          toolCalls: [{ id: 'c2', name: 'end_methodology', arguments: '{}' }],
          finishReason: 'tool_calls',
        };
      },
      onMessage: (m) => collected.push(m),
      abort: new AbortController().signal,
    });
    const outputs = collected
      .filter((m) => m.role === 'tool')
      .flatMap((m) => m.toolResults ?? [])
      .map((r) => r.output);
    expect(outputs[0]).toContain('not allowed by active skill'); // 探针拦
    expect(outputs[1]).toContain('提问回路已结束'); // 豁免可达
  });

  // ── Wave 11：单轮非方法论叠加层不暴露 end_methodology（仅底层有 methodology 时才可用 end_methodology 退场）──
  it('Wave 11 mid-run：底层有 methodology 时，叠加非 methodology 受限 skill 仍可调 end_methodology 弹出叠加层', async () => {
    const probe = makeTool('echo_probe');
    const collected: SessionMessage[] = [];
    let calls = 0;
    await runPolicyFixture({
      sessionId: 's1',
      projectPath: '/proj',
      messages: [
        { id: 'u1', role: 'user', content: '开始', createdAt: 1 },
        skillLoadMessage({ kind: 'methodology', allowedTools: ['echo_probe'] }),
        skillLoadMessage({ kind: 'other-kind', allowedTools: ['dispatch_researcher'] }),
      ],
      systemPrompt: 'sys',
      tools: [endMethodologyTool, probe],
      maxSteps: 5,
      generate: async () => {
        calls++;
        if (calls === 1) {
          return {
            content: '',
            toolCalls: [{ id: 'c1', name: 'end_methodology', arguments: '{}' }],
            finishReason: 'tool_calls',
          };
        }
        return {
          content: '',
          toolCalls: [{ id: 'c2', name: 'echo_probe', arguments: '{}' }],
          finishReason: 'tool_calls',
        };
      },
      onMessage: (m) => collected.push(m),
      abort: new AbortController().signal,
    });
    const outputs = collected
      .filter((m) => m.role === 'tool')
      .flatMap((m) => m.toolResults ?? [])
      .map((r) => r.output);
    expect(outputs[0]).toMatch(/已退出临时叠加层|普通对话模式/);
    expect(outputs[1]).toBe('echo_probe ran');
  });

  it('P0-3b 反扫：[非 methodology 装载, end 标记] 历史 → 白名单解除（防止会话永久锁死）', async () => {
    const probe = makeTool('echo_probe');
    const messages = [
      { id: 'u0', role: 'user' as const, content: '先前轮', createdAt: 1 },
      skillLoadMessage({ kind: 'other-kind', allowedTools: [] }),
      endMarkMessage(),
    ];
    const collected: SessionMessage[] = [];
    await runPolicyFixture({
      sessionId: 's1',
      projectPath: '/proj',
      messages,
      systemPrompt: 'sys',
      tools: [probe],
      maxSteps: 3,
      generate: async () => ({
        content: '',
        toolCalls: [{ id: 'c1', name: 'echo_probe', arguments: '{}' } satisfies ToolCall],
        finishReason: 'tool_calls',
      }),
      onMessage: (m) => collected.push(m),
      abort: new AbortController().signal,
    });
    const toolMsg = collected.find((m) => m.role === 'tool');
    expect(toolMsg?.toolResults?.[0]?.output).toBe('echo_probe ran');
  });

  it('CR-6 反扫对照：[methodology 装载, end 标记] 历史 → 白名单解除（正常出口语义不变）', async () => {
    const probe = makeTool('echo_probe');
    const messages = [
      { id: 'u0', role: 'user' as const, content: '先前轮', createdAt: 1 },
      skillLoadMessage({ kind: 'methodology' }),
      endMarkMessage(),
      { id: 'u1', role: 'user' as const, content: '继续', createdAt: 2 },
    ];
    const collected: SessionMessage[] = [];
    await runPolicyFixture({
      sessionId: 's1',
      projectPath: '/proj',
      messages,
      systemPrompt: 'sys',
      tools: [probe],
      maxSteps: 3,
      generate: async () => ({
        content: '',
        toolCalls: [{ id: 'c1', name: 'echo_probe', arguments: '{}' } satisfies ToolCall],
        finishReason: 'tool_calls',
      }),
      onMessage: (m) => collected.push(m),
      abort: new AbortController().signal,
    });
    const toolMsg = collected.find((m) => m.role === 'tool');
    expect(toolMsg?.toolResults?.[0]?.output).toBe('echo_probe ran');
  });
});
