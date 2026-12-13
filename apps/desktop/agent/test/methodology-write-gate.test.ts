import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  FIRST_QUESTION_WRITE_BLOCK_MESSAGE,
  PENDING_QUESTION_WRITE_BLOCK_MESSAGE,
  classifyTool,
  isDesignClassProduces,
  methodologyRouteBlockMessage,
  shouldBlockWriteBeforeFirstAnswer,
  shouldBlockWriteForMethodologyRoute,
  shouldBlockWriteForPendingQuestion,
} from '../src/runtime/toolPolicy';
import {
  countAnsweredAskAuthors,
  hasUnansweredAskAuthor,
} from '../src/runtime/methodologyDiscipline';
import { PRODUCES_ROUTE_TABLE } from '../src/skill/methodology';
import { runGatewayPolicyFixture as runPolicyFixture } from './scriptedNativeFixtures';
import type { SessionMessage, ToolCall, ToolDefinition } from '../src/types';

// ─────────────────────────────────────────────────────────────────────────────
// 9.3 强制选择互动（task 09-22-e9-3 W4）：方法论写门两规则。
// 规则 A（pending 写冻结）：提问未答期间写类工具拦——「不能空过」的产物层兜底面；
// 规则 B（produces 路由消费）：produces 命中 9.2 词表时写类工具必须在 PRODUCES_ROUTE_TABLE
// 路由内——R6 的运行期机械消费者（9.2 cr-feedback 锚点闭环）。
// 覆盖：纯函数判定矩阵（write/diff 拦、read/ask_author/end 不拦、kind 守卫、自由值放行、
// 大小写不敏感）/ runLoop seam（同 turn 抢跑、答后放行、路由外拦 + 门消息指路、end 后两规则
// 消失、非 methodology 零影响）。
// ─────────────────────────────────────────────────────────────────────────────

function makeTool(id: string, executed: string[]): ToolDefinition {
  return {
    id,
    description: `probe ${id}`,
    parameters: z.object({}),
    execute: vi.fn(async () => {
      executed.push(id);
      return { title: id, output: `${id} executed` };
    }),
  };
}

function skillLoadMessage(overrides?: {
  kind?: string;
  produces?: string;
  allowedTools?: string[];
  permission?: 'readonly' | 'suggest' | 'auto';
}): SessionMessage {
  return {
    id: `skill-${Math.random().toString(36).slice(2, 8)}`,
    role: 'tool',
    content: '',
    toolResults: [
      {
        toolCallId: 'tc-skill',
        toolName: 'skill',
        output: 'payload',
        metadata: {
          activeSkill: {
            name: 'six-step-method',
            allowedTools: overrides?.allowedTools ?? [
              'scene_graph_update',
              'creative_brief_update',
            ],
            ...(overrides?.permission ? { permission: overrides.permission } : {}),
            ...(overrides?.kind ? { kind: overrides.kind } : {}),
            ...(overrides?.produces ? { produces: overrides.produces } : {}),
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
        toolCallId: 'tc-end',
        toolName: 'end_methodology',
        output: 'done',
        metadata: { activeSkillEnd: true },
      },
    ],
    createdAt: Date.now(),
  };
}

/** R8 时序闸：一条已答 ask_author 对（authorAnswer kind='write'——计数谓词口径）。放在 skillLoad 之后 = 当前轮内已答。 */
function answeredAskMessages(callId = 'tc-ask-answered'): SessionMessage[] {
  return [
    {
      id: `assistant-ask-${callId}`,
      role: 'assistant',
      content: '',
      toolCalls: [{ id: callId, name: 'ask_author', arguments: '{"question":"q"}' }],
      createdAt: Date.now(),
    },
    {
      id: `ask-result-${callId}`,
      role: 'tool',
      content: '',
      toolResults: [
        {
          toolCallId: callId,
          toolName: 'ask_author',
          output: '作者自己写道：答案',
          metadata: { authorAnswer: { kind: 'write', text: '答案' } },
        },
      ],
      createdAt: Date.now(),
    },
  ];
}

function userMessage(content: string): SessionMessage {
  return {
    id: `u-${Math.random().toString(36).slice(2, 8)}`,
    role: 'user',
    content,
    createdAt: Date.now(),
  };
}

/** 最小通道 fake：hasPending 可翻面（答后放行场景），register 不实现（seam 测试无真提问）。 */
function fakeChannel(initialPending: boolean) {
  const state = { pending: initialPending };
  return {
    state,
    channel: {
      register: vi.fn(async (): Promise<never> => new Promise(() => {})),
      hasPending: () => state.pending,
    },
  };
}

async function runSingleStep(
  messages: SessionMessage[],
  tools: ToolDefinition[],
  calls: ToolCall[],
  questionChannel?: unknown,
): Promise<SessionMessage[]> {
  let generateCount = 0;
  return runPolicyFixture({
    sessionId: 's-gate',
    projectPath: '/proj',
    messages,
    systemPrompt: 'sys',
    tools,
    maxSteps: 5,
    // execution 档：写类工具在 assertToolAllowed 面全通——本文件只验写门两规则，档位面是
    // 六步种子 F1/既有测试的辖域（非 execution 档 write 类连可见性都没有，会淹没门断言）。
    permissionMode: 'execution',
    generate: async () => {
      generateCount += 1;
      if (generateCount === 1) {
        return { content: '', toolCalls: calls, finishReason: 'tool-use' };
      }
      return { content: 'done', finishReason: 'stop' };
    },
    ...(questionChannel ? { questionChannel: questionChannel as never } : {}),
    abort: new AbortController().signal,
  });
}

const toolResultsOf = (result: SessionMessage[]): string[] =>
  result
    .filter((m) => m.role === 'tool')
    .flatMap((m) => m.toolResults ?? [])
    .map((r) => r.output);

describe('toolPolicy 纯函数 — 规则 A（pending 写冻结）', () => {
  it('pending + methodology：write/diff 类拦（write_file / scene_graph_update）', () => {
    expect(
      shouldBlockWriteForPendingQuestion({
        toolName: 'write_file',
        hasPendingQuestion: true,
        activeSkillKind: 'methodology',
      }),
    ).toBe(true);
    expect(
      shouldBlockWriteForPendingQuestion({
        toolName: 'scene_graph_update',
        hasPendingQuestion: true,
        activeSkillKind: 'methodology',
      }),
    ).toBe(true);
  });

  it('read 类与两豁免工具不拦：query_story / project_meta / ask_author / end_methodology', () => {
    for (const toolName of ['query_story', 'project_meta', 'ask_author', 'end_methodology']) {
      expect(
        shouldBlockWriteForPendingQuestion({
          toolName,
          hasPendingQuestion: true,
          activeSkillKind: 'methodology',
        }),
        toolName,
      ).toBe(false);
    }
  });

  it('无 pending → 恒 false', () => {
    expect(
      shouldBlockWriteForPendingQuestion({
        toolName: 'write_file',
        hasPendingQuestion: false,
        activeSkillKind: 'methodology',
      }),
    ).toBe(false);
  });

  it('非 methodology（kind 缺省 / 其他值）→ 恒 false（强制选择不外溢）', () => {
    for (const kind of [undefined, 'other-kind']) {
      expect(
        shouldBlockWriteForPendingQuestion({
          toolName: 'write_file',
          hasPendingQuestion: true,
          activeSkillKind: kind,
        }),
        kind,
      ).toBe(false);
    }
  });
});

// ── CR-2（2026-09-23 CR 批 A，答案完整性对拍）+ CR-14（spawn 派发绕道堵）扩展 ──
describe('toolPolicy 纯函数 — 规则 A CR-2 扩展（历史缺口 ∨ 通道 pending；拦截集含 spawn）', () => {
  it('历史未答缺口（无 pending）：write/diff 类拦（aborted 缺口在历史，通道快照看不见）', () => {
    expect(
      shouldBlockWriteForPendingQuestion({
        toolName: 'write_file',
        hasPendingQuestion: false,
        historyHasUnansweredAskAuthor: true,
        activeSkillKind: 'methodology',
      }),
    ).toBe(true);
    expect(
      shouldBlockWriteForPendingQuestion({
        toolName: 'scene_graph_update',
        hasPendingQuestion: false,
        historyHasUnansweredAskAuthor: true,
        activeSkillKind: 'methodology',
      }),
    ).toBe(true);
  });

  it('CR-14：spawn 派发件拦（spawn_agent / spawn_agent_bg——子 run 写路径绕道堵）', () => {
    for (const toolName of ['spawn_agent', 'spawn_agent_bg']) {
      // 通道 pending 命中
      expect(
        shouldBlockWriteForPendingQuestion({
          toolName,
          hasPendingQuestion: true,
          activeSkillKind: 'methodology',
        }),
        toolName,
      ).toBe(true);
      // 仅历史缺口命中
      expect(
        shouldBlockWriteForPendingQuestion({
          toolName,
          hasPendingQuestion: false,
          historyHasUnansweredAskAuthor: true,
          activeSkillKind: 'methodology',
        }),
        toolName,
      ).toBe(true);
    }
  });

  it('无缺口无 pending：spawn 件 / 写类不拦（普通派发照常）', () => {
    for (const toolName of ['spawn_agent', 'spawn_agent_bg', 'write_file', 'query_story']) {
      expect(
        shouldBlockWriteForPendingQuestion({
          toolName,
          hasPendingQuestion: false,
          activeSkillKind: 'methodology',
        }),
        toolName,
      ).toBe(false);
    }
  });

  it('缺口与 pending 任一命中即拦（∨ 语义）；两豁免件照旧不拦', () => {
    for (const toolName of ['ask_author', 'end_methodology']) {
      expect(
        shouldBlockWriteForPendingQuestion({
          toolName,
          hasPendingQuestion: false,
          historyHasUnansweredAskAuthor: true,
          activeSkillKind: 'methodology',
        }),
        toolName,
      ).toBe(false);
    }
  });

  it('历史缺口 + 非 methodology → 恒 false（缺口拦截面同样不外溢）', () => {
    expect(
      shouldBlockWriteForPendingQuestion({
        toolName: 'write_file',
        hasPendingQuestion: false,
        historyHasUnansweredAskAuthor: true,
        activeSkillKind: 'other-kind',
      }),
    ).toBe(false);
  });

  it('门消息指路两条出路（重提请作者答 / end_methodology 收尾）+ spawn 面如实告知', () => {
    expect(PENDING_QUESTION_WRITE_BLOCK_MESSAGE).toContain('ask_author');
    expect(PENDING_QUESTION_WRITE_BLOCK_MESSAGE).toContain('end_methodology');
    expect(PENDING_QUESTION_WRITE_BLOCK_MESSAGE).toContain('spawn_agent');
  });
});

// ── CR-7（2026-09-23 CR 批 A，空路由 fail-open）──
describe('toolPolicy 纯函数 — 规则 B CR-7 空路由 fail-open', () => {
  it('词表命中但路由表条目为空数组 → 不拦（配置错误兜错——先验非门禁一致性）', () => {
    const table = PRODUCES_ROUTE_TABLE as Record<string, readonly string[]>;
    const original = table['scene-design'];
    table['scene-design'] = [];
    try {
      expect(
        shouldBlockWriteForMethodologyRoute({
          toolName: 'write_file',
          activeSkillKind: 'methodology',
          activeSkillProduces: 'scene-design',
        }),
      ).toBe(false);
    } finally {
      table['scene-design'] = original;
    }
  });
});

describe('toolPolicy 纯函数 — 规则 B（produces 路由消费）', () => {
  it('methodology + scene-design：路由外写类拦（write_file / growth_curve_update），路由内放行', () => {
    for (const toolName of ['write_file', 'growth_curve_update', 'chapter_write']) {
      expect(
        shouldBlockWriteForMethodologyRoute({
          toolName,
          activeSkillKind: 'methodology',
          activeSkillProduces: 'scene-design',
        }),
        toolName,
      ).toBe(true);
    }
    for (const toolName of ['scene_graph_update', 'creative_brief_update']) {
      expect(
        shouldBlockWriteForMethodologyRoute({
          toolName,
          activeSkillKind: 'methodology',
          activeSkillProduces: 'scene-design',
        }),
        toolName,
      ).toBe(false);
    }
  });

  it('read 类不拦；两豁免工具不拦', () => {
    for (const toolName of ['query_story', 'ask_author', 'end_methodology']) {
      expect(
        shouldBlockWriteForMethodologyRoute({
          toolName,
          activeSkillKind: 'methodology',
          activeSkillProduces: 'scene-design',
        }),
        toolName,
      ).toBe(false);
    }
  });

  it('kind 非 methodology / produces 缺省 → 恒 false', () => {
    expect(
      shouldBlockWriteForMethodologyRoute({
        toolName: 'write_file',
        activeSkillKind: undefined,
        activeSkillProduces: 'scene-design',
      }),
    ).toBe(false);
    expect(
      shouldBlockWriteForMethodologyRoute({
        toolName: 'write_file',
        activeSkillKind: 'methodology',
        activeSkillProduces: undefined,
      }),
    ).toBe(false);
  });

  it('自由值 produces（词表外）→ 放行不拦（策展先验非门禁）', () => {
    expect(
      shouldBlockWriteForMethodologyRoute({
        toolName: 'write_file',
        activeSkillKind: 'methodology',
        activeSkillProduces: 'my-custom-element',
      }),
    ).toBe(false);
  });

  it('produces 大小写不敏感命中词表（CR-5 同款）', () => {
    expect(
      shouldBlockWriteForMethodologyRoute({
        toolName: 'write_file',
        activeSkillKind: 'methodology',
        activeSkillProduces: 'Scene-Design',
      }),
    ).toBe(true);
    expect(
      shouldBlockWriteForMethodologyRoute({
        toolName: 'scene_graph_update',
        activeSkillKind: 'methodology',
        activeSkillProduces: 'SCENE-DESIGN',
      }),
    ).toBe(false);
  });

  // ── 9.2b-c D5/D6 扩键扩路由：toolPolicy 读路由表单源，规则 B 对新键自动生效（零 toolPolicy 改动）──
  it('info-release-design：路由内 info_release_map_update 放行、路由外 scene_graph_update 拦（D5）', () => {
    expect(
      shouldBlockWriteForMethodologyRoute({
        toolName: 'info_release_map_update',
        activeSkillKind: 'methodology',
        activeSkillProduces: 'info-release-design',
      }),
    ).toBe(false);
    expect(
      shouldBlockWriteForMethodologyRoute({
        toolName: 'promise_ledger_update',
        activeSkillKind: 'methodology',
        activeSkillProduces: 'info-release-design',
      }),
    ).toBe(false);
    expect(
      shouldBlockWriteForMethodologyRoute({
        toolName: 'scene_graph_update',
        activeSkillKind: 'methodology',
        activeSkillProduces: 'info-release-design',
      }),
    ).toBe(true);
  });

  it('character-design 路由扩含 growth_curve_update：弧件放行（D6 卡/弧分工）', () => {
    expect(
      shouldBlockWriteForMethodologyRoute({
        toolName: 'growth_curve_update',
        activeSkillKind: 'methodology',
        activeSkillProduces: 'character-design',
      }),
    ).toBe(false);
    expect(
      shouldBlockWriteForMethodologyRoute({
        toolName: 'asset_cards_update',
        activeSkillKind: 'methodology',
        activeSkillProduces: 'character-design',
      }),
    ).toBe(false);
  });

  it('character-design 反向面：路由外 scene_graph_update 拦（CR-09-22-e9-2bcd-3——路由只含卡/弧两件）', () => {
    expect(
      shouldBlockWriteForMethodologyRoute({
        toolName: 'scene_graph_update',
        activeSkillKind: 'methodology',
        activeSkillProduces: 'character-design',
      }),
    ).toBe(true);
    expect(
      shouldBlockWriteForMethodologyRoute({
        toolName: 'creative_brief_update',
        activeSkillKind: 'methodology',
        activeSkillProduces: 'character-design',
      }),
    ).toBe(true);
  });

  it('新键门消息列出路由内全部工具名（CR-09-22-e9-2bcd-3：info-release-design / character-design 多工具名断言）', () => {
    const infoMsg = methodologyRouteBlockMessage('write_file', 'info-release-design');
    expect(infoMsg).toContain('info_release_map_update');
    expect(infoMsg).toContain('promise_ledger_update');
    const charMsg = methodologyRouteBlockMessage('write_file', 'character-design');
    expect(charMsg).toContain('asset_cards_update');
    expect(charMsg).toContain('growth_curve_update');
  });

  it('门消息列出路由内可用落盘工具 + 被拦工具名（说人话指路）', () => {
    const message = methodologyRouteBlockMessage('write_file', 'scene-design');
    expect(message).toContain('scene_graph_update / creative_brief_update');
    expect(message).toContain('write_file');
    expect(message).toContain('scene-design');
  });
});

// ── CR-09-22-e9-2bcd-4：方法论路由写工具的 diff 类成员资格钉死 ──
// DIFF_TOOLS 成员此前靠注册处注释无测试钉——漏登 = classify 落 'read' → suggest 档
// autoApply:true 首发穿透直达落盘绕人审 + readonly 档不拦。classifyTool 单源三断言。
// ── R8 时序闸（task 09-25-bridge-methodology-loop-parity R8/AC9，2026-09-25 拍板「明显违反流程直接拦」）──
describe('toolPolicy 纯函数 — 规则 C（R8 时序闸：先问后写）', () => {
  it('零已答 + methodology + 设计词表 produces：写类拦（write_file / info_release_map_update / scene_graph_update）', () => {
    for (const toolName of ['write_file', 'info_release_map_update', 'scene_graph_update']) {
      expect(
        shouldBlockWriteBeforeFirstAnswer({
          toolName,
          activeSkillKind: 'methodology',
          activeSkillProduces: 'info-release-design',
          answeredAskAuthorCount: 0,
        }),
        toolName,
      ).toBe(true);
    }
  });

  it('AC9 开闸条件：已答 ≥1 → 放行（任何一问 resolve 非 aborted 即开）', () => {
    expect(
      shouldBlockWriteBeforeFirstAnswer({
        toolName: 'info_release_map_update',
        activeSkillKind: 'methodology',
        activeSkillProduces: 'info-release-design',
        answeredAskAuthorCount: 1,
      }),
    ).toBe(false);
    expect(
      shouldBlockWriteBeforeFirstAnswer({
        toolName: 'write_file',
        activeSkillKind: 'methodology',
        activeSkillProduces: 'scene-design',
        answeredAskAuthorCount: 2,
      }),
    ).toBe(false);
  });

  it('read 类与两豁免件不拦：query_story / ask_author / end_methodology（提问本身不许被闸卡死）', () => {
    for (const toolName of ['query_story', 'ask_author', 'end_methodology']) {
      expect(
        shouldBlockWriteBeforeFirstAnswer({
          toolName,
          activeSkillKind: 'methodology',
          activeSkillProduces: 'scene-design',
          answeredAskAuthorCount: 0,
        }),
        toolName,
      ).toBe(false);
    }
  });

  it('kind 守卫：非 methodology / 缺省 → 恒 false（强制选择不外溢）', () => {
    for (const kind of [undefined, 'other-kind']) {
      expect(
        shouldBlockWriteBeforeFirstAnswer({
          toolName: 'write_file',
          activeSkillKind: kind,
          activeSkillProduces: 'scene-design',
          answeredAskAuthorCount: 0,
        }),
        kind,
      ).toBe(false);
    }
  });

  it('produces 缺省 / 词表外自由值 → 放行（先验非门禁）；词表命中大小写不敏感（CR-5 同款）', () => {
    expect(
      shouldBlockWriteBeforeFirstAnswer({
        toolName: 'write_file',
        activeSkillKind: 'methodology',
        activeSkillProduces: undefined,
        answeredAskAuthorCount: 0,
      }),
    ).toBe(false);
    expect(
      shouldBlockWriteBeforeFirstAnswer({
        toolName: 'write_file',
        activeSkillKind: 'methodology',
        activeSkillProduces: 'my-custom-element',
        answeredAskAuthorCount: 0,
      }),
    ).toBe(false);
    expect(
      shouldBlockWriteBeforeFirstAnswer({
        toolName: 'write_file',
        activeSkillKind: 'methodology',
        activeSkillProduces: 'Info-Release-Design',
        answeredAskAuthorCount: 0,
      }),
    ).toBe(true);
  });

  it('isDesignClassProduces：词表五键全命中（含大小写变体），缺省/自由值 false', () => {
    for (const produces of [
      'scene-design',
      'character-design',
      'story-premise',
      'arc-design',
      'info-release-design',
      'SCENE-DESIGN',
    ]) {
      expect(isDesignClassProduces(produces), produces).toBe(true);
    }
    expect(isDesignClassProduces(undefined)).toBe(false);
    expect(isDesignClassProduces('my-custom-element')).toBe(false);
  });

  it('AC9 门消息：指路 ask_author 提问 + end_methodology 显式跳过（说人话两出路）', () => {
    expect(FIRST_QUESTION_WRITE_BLOCK_MESSAGE).toContain('方法论提问回路未开始');
    expect(FIRST_QUESTION_WRITE_BLOCK_MESSAGE).toContain('ask_author');
    expect(FIRST_QUESTION_WRITE_BLOCK_MESSAGE).toContain('end_methodology');
  });
});

describe('countAnsweredAskAuthors — R8 计数谓词（轮域单源，两车道共用）', () => {
  it('candidate / write 各计入；aborted 与无 result（pending/悬挂）不计', () => {
    const messages: SessionMessage[] = [
      userMessage('开始'),
      skillLoadMessage({ kind: 'methodology', produces: 'info-release-design' }),
      ...answeredAskMessages('tc-ans-1'),
      ...answeredAskMessages('tc-ans-2'),
      {
        id: 'assistant-abort',
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'tc-abort', name: 'ask_author', arguments: '{"question":"q"}' }],
        createdAt: Date.now(),
      },
      {
        id: 'ask-abort-result',
        role: 'tool',
        content: '',
        toolResults: [
          {
            toolCallId: 'tc-abort',
            toolName: 'ask_author',
            output: '已被停止',
            metadata: { authorAnswer: { kind: 'aborted' } },
          },
        ],
        createdAt: Date.now(),
      },
      {
        // 悬挂：tool_use 无对应 result（重启缺口）——不计。
        id: 'assistant-hung',
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'tc-hung', name: 'ask_author', arguments: '{"question":"q"}' }],
        createdAt: Date.now(),
      },
    ];
    expect(countAnsweredAskAuthors(messages)).toBe(2);
  });

  it('扫描域：倒序遇 skill 装载信号即停——旧轮已答不累计（新轮重新计数）', () => {
    const messages: SessionMessage[] = [
      userMessage('开始'),
      skillLoadMessage({ kind: 'methodology' }),
      ...answeredAskMessages('tc-old-round'),
      userMessage('开新一轮'),
      skillLoadMessage({ kind: 'methodology', produces: 'info-release-design' }),
    ];
    expect(countAnsweredAskAuthors(messages)).toBe(0);
  });

  it('扫描域：倒序遇 end 标记即停——end 前的作答不归下一轮', () => {
    const messages: SessionMessage[] = [
      userMessage('开始'),
      skillLoadMessage({ kind: 'methodology' }),
      ...answeredAskMessages('tc-ended-round'),
      endMarkMessage(),
      userMessage('之后'),
    ];
    expect(countAnsweredAskAuthors(messages)).toBe(0);
  });

  it('已答计数与 hasUnansweredAskAuthor 对拍：candidate/write 已答 → unanswered false', () => {
    const messages: SessionMessage[] = [
      userMessage('开始'),
      skillLoadMessage({ kind: 'methodology' }),
      ...answeredAskMessages('tc-both'),
    ];
    expect(countAnsweredAskAuthors(messages)).toBe(1);
    expect(hasUnansweredAskAuthor(messages)).toBe(false);
  });
});

describe('classifyTool — 方法论路由写工具 diff 类成员资格（CR-09-22-e9-2bcd-4）', () => {
  it('info_release_map_update / promise_ledger_update / growth_curve_update 均为 diff 类', () => {
    for (const toolName of [
      'info_release_map_update',
      'promise_ledger_update',
      'growth_curve_update',
    ]) {
      expect(classifyTool(toolName), toolName).toBe('diff');
    }
  });
});

describe('runLoop seam — 写门两规则派发面', () => {
  it('同 turn 抢跑：同批 ask_author + 写工具 → 写被拦（规则 A）、ask_author 照常执行', async () => {
    const executed: string[] = [];
    const askAuthor = makeTool('ask_author', executed);
    const writeFile = makeTool('write_file', executed);
    const result = await runSingleStep(
      [userMessage('开始'), skillLoadMessage({ kind: 'methodology', produces: 'scene-design' })],
      [askAuthor, writeFile],
      [
        { id: 'c1', name: 'ask_author', arguments: JSON.stringify({ question: '困境选哪条？' }) },
        { id: 'c2', name: 'write_file', arguments: '{}' },
      ],
    );
    const outputs = toolResultsOf(result);
    expect(outputs).toContain(PENDING_QUESTION_WRITE_BLOCK_MESSAGE);
    expect(outputs).toContain('ask_author executed');
    expect(executed).toEqual(['ask_author']);
  });

  it('答后放行：通道 pending 清零后写工具照常执行（答前批被拦的对照）', async () => {
    const executed: string[] = [];
    // 探针用路由内 diff 件（scene_graph_update）：排除规则 B 干扰（write_file 会先过 A 拦、
    // 答后再被 B 拦——两规则都真拦，探针必须只在 A 的辖域内）。
    const sceneUpdate = makeTool('scene_graph_update', executed);
    // auto 档 + 白名单内——排除档位/白名单面，只验 pending 门。
    // 历史带一条已答 ask_author（R8 时序闸计数 = 1）：否则「答后」阶段会被规则 C 的
    // 「零已答拦写」接管，探针混入 C 的辖域（答后放行语义对拍失真）。
    const history = [
      userMessage('开始'),
      skillLoadMessage({
        kind: 'methodology',
        produces: 'scene-design',
        allowedTools: ['scene_graph_update'],
      }),
      ...answeredAskMessages(),
    ];
    const { channel, state } = fakeChannel(true);

    // 答前：pending 在 → 写被拦（规则 A——序在规则 C 之前，pending 文案更精确）。
    const before = await runSingleStep(
      history,
      [sceneUpdate],
      [{ id: 'c1', name: 'scene_graph_update', arguments: '{}' }],
      channel,
    );
    expect(toolResultsOf(before)).toContain(PENDING_QUESTION_WRITE_BLOCK_MESSAGE);
    expect(executed).toEqual([]);

    // 答后：pending 清零（IPC resolve 后通道快照）→ 写放行。
    state.pending = false;
    const after = await runSingleStep(
      history,
      [sceneUpdate],
      [{ id: 'c2', name: 'scene_graph_update', arguments: '{}' }],
      channel,
    );
    expect(toolResultsOf(after)).toContain('scene_graph_update executed');
    expect(executed).toEqual(['scene_graph_update']);
  });

  it('路由外写工具拦（规则 B 门消息）：白名单内但不在 produces 路由 → 拦 + 指路；路由内同批照常', async () => {
    const executed: string[] = [];
    const writeFile = makeTool('write_file', executed);
    const sceneUpdate = makeTool('scene_graph_update', executed);
    // 历史带一条已答 ask_author（R8 时序闸计数 = 1）——本用例只验规则 B 的路由拦，
    // 零已答时两件都会先被规则 C 接管（时序闸辖域另有用例，不混测）。
    const result = await runSingleStep(
      [
        userMessage('开始'),
        skillLoadMessage({
          kind: 'methodology',
          produces: 'scene-design',
          allowedTools: ['scene_graph_update', 'creative_brief_update', 'write_file'],
        }),
        ...answeredAskMessages(),
      ],
      [writeFile, sceneUpdate],
      [
        { id: 'c1', name: 'write_file', arguments: '{}' },
        { id: 'c2', name: 'scene_graph_update', arguments: '{}' },
      ],
    );
    const outputs = toolResultsOf(result);
    const routeBlock = outputs.find((o) => o.includes('不在其落盘路由内'));
    expect(routeBlock).toBeDefined();
    expect(routeBlock).toContain('scene_graph_update / creative_brief_update');
    expect(routeBlock).toContain('write_file');
    expect(outputs).toContain('scene_graph_update executed');
    expect(executed).toEqual(['scene_graph_update']);
  });

  it('end 标记后两规则消失：kind/produces 判据随标记解除，写工具照常执行', async () => {
    const executed: string[] = [];
    const writeFile = makeTool('write_file', executed);
    const result = await runSingleStep(
      [
        userMessage('开始'),
        skillLoadMessage({
          kind: 'methodology',
          produces: 'scene-design',
          allowedTools: ['write_file'],
        }),
        endMarkMessage(),
        userMessage('继续'),
      ],
      [writeFile],
      [{ id: 'c1', name: 'write_file', arguments: '{}' }],
    );
    expect(toolResultsOf(result)).toContain('write_file executed');
  });

  it('非 methodology 零影响：无 skill / 其他 skill + 通道 pending → 写不拦（不外溢）', async () => {
    for (const history of [
      [userMessage('普通对话')],
      // 白名单给 write_file + skill permission auto（skill 档取严面不属本门辖域）——只验两规则 kind 守卫。
      [
        userMessage('普通对话'),
        skillLoadMessage({ kind: 'other-kind', allowedTools: ['write_file'], permission: 'auto' }),
      ],
    ]) {
      const executed: string[] = [];
      const writeFile = makeTool('write_file', executed);
      const { channel } = fakeChannel(true);
      const result = await runSingleStep(
        history,
        [writeFile],
        [{ id: 'c1', name: 'write_file', arguments: '{}' }],
        channel,
      );
      expect(toolResultsOf(result)).toContain('write_file executed');
    }
  });

  it('门消息非 Error 前缀（不进连续工具错误计数——与 CR-001 闸门同款）', async () => {
    const executed: string[] = [];
    const writeFile = makeTool('write_file', executed);
    const result = await runSingleStep(
      [userMessage('开始'), skillLoadMessage({ kind: 'methodology', produces: 'scene-design' })],
      [writeFile],
      [{ id: 'c1', name: 'write_file', arguments: '{}' }],
    );
    for (const output of toolResultsOf(result)) {
      expect(output.startsWith('Error:')).toBe(false);
    }
  });

  // ── CR-2 seam（历史未答缺口——loop 侧反扫 → 规则 A 扩展判据）──
  /** 造带一条 ask_author 结果的历史（answered=false → aborted 缺口；true → 已答对照）。 */
  function historyWithAskResult(answered: boolean): SessionMessage[] {
    return [
      userMessage('开始'),
      skillLoadMessage({ kind: 'methodology', produces: 'scene-design' }),
      {
        id: 'assistant-ask',
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'tc-ask', name: 'ask_author', arguments: '{"question":"q"}' }],
        createdAt: Date.now(),
      },
      {
        id: 'ask-result',
        role: 'tool',
        content: '',
        toolResults: [
          {
            toolCallId: 'tc-ask',
            toolName: 'ask_author',
            output: answered
              ? '作者自己写道：答案'
              : '本轮运行已被作者停止，这个提问没有收到答案。',
            ...(answered
              ? { metadata: { authorAnswer: { kind: 'write', text: '答案' } } }
              : { metadata: { authorAnswer: { kind: 'aborted' } } }),
          },
        ],
        createdAt: Date.now(),
      },
      userMessage('继续'),
    ];
  }

  it('CR-2 历史缺口（aborted ask_author）：通道无 pending 也拦写工具（答案完整性对拍）', async () => {
    const executed: string[] = [];
    const writeFile = makeTool('write_file', executed);
    const result = await runSingleStep(
      historyWithAskResult(false),
      [writeFile],
      [{ id: 'c1', name: 'write_file', arguments: '{}' }],
    );
    expect(toolResultsOf(result)).toContain(PENDING_QUESTION_WRITE_BLOCK_MESSAGE);
    expect(executed).toEqual([]);
  });

  it('CR-2 历史缺口：spawn_agent 派发同样拦（CR-14 绕道堵的 seam 面）', async () => {
    const executed: string[] = [];
    const spawn = makeTool('spawn_agent', executed);
    const result = await runSingleStep(
      historyWithAskResult(false),
      [spawn],
      [{ id: 'c1', name: 'spawn_agent', arguments: '{"role":"retrieval-agent","prompt":"x"}' }],
    );
    expect(toolResultsOf(result)).toContain(PENDING_QUESTION_WRITE_BLOCK_MESSAGE);
    expect(executed).toEqual([]);
  });

  it('CR-2 对照：历史 ask_author 已答 → 写工具照常执行（缺口闭合后放行）', async () => {
    const executed: string[] = [];
    // 路由内 diff 件（排除规则 B / 档位面干扰——mirror 答后放行探针口径）。
    const sceneUpdate = makeTool('scene_graph_update', executed);
    const result = await runSingleStep(
      historyWithAskResult(true),
      [sceneUpdate],
      [{ id: 'c1', name: 'scene_graph_update', arguments: '{}' }],
    );
    expect(toolResultsOf(result)).toContain('scene_graph_update executed');
    expect(executed).toEqual(['scene_graph_update']);
  });

  it('CR-2 对照：缺口在 end 标记之前（跨轮旧缺口）→ 不拦新一轮', async () => {
    const executed: string[] = [];
    const writeFile = makeTool('write_file', executed);
    // 两轮 skillLoad 均不带 produces——排除规则 B 干扰（write_file 不在任何路由内），只验缺口扫描域。
    const history = [
      userMessage('开始'),
      skillLoadMessage({
        kind: 'methodology',
        allowedTools: ['write_file'],
        permission: 'auto' as const,
      }),
      // 旧轮：ask 缺口 + end 标记（轮已终局）
      {
        id: 'assistant-ask',
        role: 'assistant' as const,
        content: '',
        toolCalls: [{ id: 'tc-ask', name: 'ask_author', arguments: '{"question":"q"}' }],
        createdAt: Date.now(),
      },
      {
        id: 'ask-result',
        role: 'tool' as const,
        content: '',
        toolResults: [
          {
            toolCallId: 'tc-ask',
            toolName: 'ask_author',
            output: 'aborted',
            metadata: { authorAnswer: { kind: 'aborted' } },
          },
        ],
        createdAt: Date.now(),
      },
      endMarkMessage(),
      userMessage('开新一轮'),
      skillLoadMessage({
        kind: 'methodology',
        allowedTools: ['write_file'],
        permission: 'auto' as const,
      }),
    ];
    const result = await runSingleStep(
      history,
      [writeFile],
      [{ id: 'c1', name: 'write_file', arguments: '{}' }],
    );
    expect(toolResultsOf(result)).toContain('write_file executed');
    expect(executed).toEqual(['write_file']);
  });
});

// ── R8 时序闸（AC9④ HTTP 车道 seam 对拍：先问后写）──
describe('runLoop seam — 规则 C（R8 时序闸派发面）', () => {
  it('AC9④ 零提问直调落盘工具 → 拦 + 门消息（ask_author / end_methodology 两出路指路）', async () => {
    const executed: string[] = [];
    const sceneUpdate = makeTool('scene_graph_update', executed);
    const result = await runSingleStep(
      [
        userMessage('开始'),
        skillLoadMessage({
          kind: 'methodology',
          produces: 'scene-design',
          allowedTools: ['scene_graph_update'],
        }),
      ],
      [sceneUpdate],
      [{ id: 'c1', name: 'scene_graph_update', arguments: '{}' }],
    );
    const outputs = toolResultsOf(result);
    expect(outputs).toContain(FIRST_QUESTION_WRITE_BLOCK_MESSAGE);
    expect(FIRST_QUESTION_WRITE_BLOCK_MESSAGE).toContain('ask_author');
    expect(FIRST_QUESTION_WRITE_BLOCK_MESSAGE).toContain('end_methodology');
    expect(executed).toEqual([]);
  });

  it('AC9② seam：已答 1 问后同调用放行（历史反扫计数 ≥1 开闸）', async () => {
    const executed: string[] = [];
    const sceneUpdate = makeTool('scene_graph_update', executed);
    const result = await runSingleStep(
      [
        userMessage('开始'),
        skillLoadMessage({
          kind: 'methodology',
          produces: 'scene-design',
          allowedTools: ['scene_graph_update'],
        }),
        ...answeredAskMessages(),
      ],
      [sceneUpdate],
      [{ id: 'c1', name: 'scene_graph_update', arguments: '{}' }],
    );
    expect(toolResultsOf(result)).toContain('scene_graph_update executed');
    expect(executed).toEqual(['scene_graph_update']);
  });

  it('AC9③ seam：end_methodology 后放行（kind 清除 → 闸短路，无需已答）', async () => {
    const executed: string[] = [];
    const writeFile = makeTool('write_file', executed);
    const result = await runSingleStep(
      [
        userMessage('开始'),
        skillLoadMessage({
          kind: 'methodology',
          produces: 'scene-design',
          allowedTools: ['write_file'],
        }),
        endMarkMessage(),
        userMessage('退出后继续'),
      ],
      [writeFile],
      [{ id: 'c1', name: 'write_file', arguments: '{}' }],
    );
    expect(toolResultsOf(result)).toContain('write_file executed');
    expect(executed).toEqual(['write_file']);
  });

  it('序在规则 A 之后：pending 场景 PENDING 文案承接（零已答 + pending 双命中不吞 A 的消息）', async () => {
    const executed: string[] = [];
    const writeFile = makeTool('write_file', executed);
    const { channel } = fakeChannel(true);
    const result = await runSingleStep(
      [
        userMessage('开始'),
        skillLoadMessage({
          kind: 'methodology',
          produces: 'scene-design',
          allowedTools: ['write_file'],
        }),
      ],
      [writeFile],
      [{ id: 'c1', name: 'write_file', arguments: '{}' }],
      channel,
    );
    const outputs = toolResultsOf(result);
    expect(outputs).toContain(PENDING_QUESTION_WRITE_BLOCK_MESSAGE);
    expect(outputs).not.toContain(FIRST_QUESTION_WRITE_BLOCK_MESSAGE);
    expect(executed).toEqual([]);
  });
});
