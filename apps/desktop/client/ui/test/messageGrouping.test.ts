import { describe, expect, it } from 'vitest';
import {
  groupChildTags,
  groupMessages,
  groupTurns,
  isSyntheticUserContent,
  lastReportMessageByBatch,
  lastRetryableUserContent,
} from '../src/features/agent-panel/messageGrouping';
import type { AgentMessage } from '../src/shared/store/agentSlice';

// ─────────────────────────────────────────────────────────────────────────────
// Story 3.5 Step 8：消息流分组纯函数。
// - batchId 契约字段分组（非文本正则——3.3 反模式），连续同 batchId 成组；
// - report（收尾 L0）消息不进组（组默认折叠而 L0 必须可见）；
// - 无 batchId 旧消息 → 扁平 single（向后兼容不破）；
// - child 标签分组（既有 3.3 债）在非批量 run 上行为不变。
// ─────────────────────────────────────────────────────────────────────────────

let seq = 0;
function msg(partial: Partial<AgentMessage> & { role: AgentMessage['role'] }): AgentMessage {
  seq += 1;
  return { id: `m${seq}`, content: '', createdAt: seq, ...partial } as AgentMessage;
}

function batchMsg(content: string, batchId: string, batchKind: 'progress' | 'report' = 'progress') {
  return msg({
    role: batchKind === 'report' ? 'assistant' : 'assistant',
    content,
    batchId,
    batchKind,
  });
}

describe('Story 3.5 — groupMessages（batchId 契约字段分组）', () => {
  it('连续同 batchId 消息 → 单个 batch 组；无 batchId 消息 → 扁平 single', () => {
    const groups = groupMessages([
      msg({ role: 'user', content: '批量推进' }),
      batchMsg('通报', 'b-1'),
      msg({ role: 'tool', content: '', batchId: 'b-1', batchKind: 'progress' }),
      msg({ role: 'assistant', content: '收尾', batchId: 'b-2', batchKind: 'progress' }),
    ]);

    expect(groups).toHaveLength(3);
    expect(groups[0].type).toBe('single');
    expect(groups[1].type).toBe('batch');
    expect(groups[1]).toMatchObject({ type: 'batch', batchId: 'b-1' });
    expect(groups[1].type === 'batch' && groups[1].messages).toHaveLength(2);
    expect(groups[2]).toMatchObject({ type: 'batch', batchId: 'b-2' });
  });

  it('同 batchId 被无 batchId 消息隔断 → 两个组（连续语义，不跨隔断合并）', () => {
    const groups = groupMessages([
      batchMsg('q1', 'b-1'),
      msg({ role: 'user', content: '答' }),
      batchMsg('q2', 'b-1'),
    ]);

    expect(groups).toHaveLength(3);
    expect(groups.filter((g) => g.type === 'batch')).toHaveLength(2);
  });

  it('report（batchKind=report）消息不进组 → single（L0 收尾全景须可见）', () => {
    const groups = groupMessages([batchMsg('过程', 'b-1'), batchMsg('L0 全景', 'b-1', 'report')]);

    expect(groups).toHaveLength(2);
    expect(groups[0]).toMatchObject({ type: 'batch', batchId: 'b-1' });
    expect(groups[1].type).toBe('single');
    expect(groups[1].type === 'single' && groups[1].message.batchKind).toBe('report');
  });

  it('旧会话消息（无 batchId/无 batchKind）→ 全扁平，行为与 3.5 之前一致', () => {
    const groups = groupMessages([
      msg({ role: 'user', content: 'hi' }),
      msg({ role: 'assistant', content: 'hello' }),
      msg({ role: 'tool', content: '', toolResults: [] }),
    ]);
    expect(groups.every((g) => g.type === 'single')).toBe(true);
    expect(groups).toHaveLength(3);
  });

  it('child 标签分组（3.3 既有债）在非批量 run 上不回归', () => {
    const groups = groupMessages([
      msg({ role: 'assistant', content: '[skill:story:d1] step one' }),
      msg({ role: 'tool', content: '[skill:story]', toolResults: [] }),
      msg({ role: 'assistant', content: '[skill:story:d1] step two' }),
    ]);
    // parseChildTag 匹配 source/role/depth 全等的连续消息成组。
    expect(groups.some((g) => g.type === 'child-group')).toBe(true);
  });

  it('不同 batchId 相邻 → 各自成组（不混并）', () => {
    const groups = groupMessages([
      batchMsg('a', 'b-1'),
      batchMsg('b', 'b-2'),
      batchMsg('c', 'b-1'),
    ]);
    expect(groups.map((g) => (g.type === 'batch' ? g.batchId : g.type))).toEqual([
      'b-1',
      'b-2',
      'b-1',
    ]);
  });
});

describe('Story 3.5 — groupChildTags（batch 组 body 内嵌渲染路径）', () => {
  it('child 标签连续消息成组；单条不成组', () => {
    const groups = groupChildTags([
      msg({ role: 'assistant', content: '[subagent:writer] thinking' }),
      msg({ role: 'tool', content: '[subagent:writer]', toolResults: [] }),
      msg({ role: 'assistant', content: 'plain' }),
    ]);
    expect(groups[0].type).toBe('child-group');
    expect(groups[1].type).toBe('single');
  });
});

describe('Story 3.5 — lastReportMessageByBatch（report 卡唯一挂卡点）', () => {
  it('end_batch 翻章后同 turn 的 tool 结果 + 中间 assistant 文本均带 report → 只取最后一条 assistant report', () => {
    // 真实时序：end_batch 工具执行中翻章 → 其 tool 结果消息、后续带工具调用的
    // assistant 中间文本、最终 L0 全景都盖 report。挂卡点须唯一（最后一条）。
    const toolReport = msg({ role: 'tool', content: '', batchId: 'b-1', batchKind: 'report' });
    const midAssistant = msg({
      role: 'assistant',
      content: '收尾声明（带 present_result 调用）',
      batchId: 'b-1',
      batchKind: 'report',
    });
    const l0 = msg({ role: 'assistant', content: 'L0 全景', batchId: 'b-1', batchKind: 'report' });
    const map = lastReportMessageByBatch([toolReport, midAssistant, l0]);

    expect(map.get('b-1')).toBe(l0.id);
  });

  it('report tool 消息不作为挂卡点（role 过滤）；多批量各自取末条', () => {
    const b1L0 = msg({ role: 'assistant', content: 'L0-1', batchId: 'b-1', batchKind: 'report' });
    const b2Early = msg({
      role: 'assistant',
      content: 'b2 中间',
      batchId: 'b-2',
      batchKind: 'report',
    });
    const b2L0 = msg({ role: 'assistant', content: 'L0-2', batchId: 'b-2', batchKind: 'report' });
    const onlyToolReport = msg({ role: 'tool', content: '', batchId: 'b-3', batchKind: 'report' });
    const map = lastReportMessageByBatch([b1L0, b2Early, b2L0, onlyToolReport]);

    expect(map.get('b-1')).toBe(b1L0.id);
    expect(map.get('b-2')).toBe(b2L0.id);
    expect(map.has('b-3')).toBe(false); // 纯 tool report 批量无挂卡点
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// dogfood T1 CR-T1-041：重试钮载荷过滤 runtime 合成 user 消息。
// length 续写注入的 'Continue from where you left off...' / present_result 打回提醒
// 经 done 对账 fetch 入 store——重试钮重发内部指令 = 用户答非所问；扫尾取更早真人消息。
// ─────────────────────────────────────────────────────────────────────────────

describe('CR-T1-041 — lastRetryableUserContent（重试钮跳过合成指令）', () => {
  it('末条 user 是合成 length 续写指令 → 跳过取更早真人消息', () => {
    const content = lastRetryableUserContent([
      msg({ role: 'user', content: '写第三章' }),
      msg({ role: 'assistant', content: '（写了一半超长截断）' }),
      msg({
        role: 'user',
        content:
          'Continue from where you left off. Execute the next step using the appropriate tool.',
      }),
      msg({ role: 'assistant', content: '（继续写又截断）' }),
      msg({
        role: 'user',
        content:
          'Continue from where you left off. Execute the next step using the appropriate tool.',
      }),
    ]);
    expect(content).toBe('写第三章');
  });

  it('present_result 打回提醒（不发 UI 事件但随对账入 store）同样跳过', () => {
    const content = lastRetryableUserContent([
      msg({ role: 'user', content: '讨论一下大纲' }),
      msg({ role: 'assistant', content: '（漏调 present_result 被打回）' }),
      msg({
        role: 'user',
        content:
          '你停下来向用户呈现结果前，必须先调用 present_result 工具声明这次停是否在等用户确认意图（awaiting_intent_confirmation 参数）。请重新呈现并用 present_result 收尾。',
      }),
    ]);
    expect(content).toBe('讨论一下大纲');
  });

  it('末条 user 是真人消息 → 照取（零回归）；无真人 user → null', () => {
    expect(
      lastRetryableUserContent([
        msg({ role: 'user', content: '正常指令' }),
        msg({ role: 'assistant', content: '答' }),
      ]),
    ).toBe('正常指令');

    expect(
      lastRetryableUserContent([
        msg({
          role: 'user',
          content:
            'Continue from where you left off. Execute the next step using the appropriate tool.',
        }),
      ]),
    ).toBeNull();
    expect(lastRetryableUserContent([])).toBeNull();
  });

  it('isSyntheticUserContent 前缀匹配（空/前缀未完整到达的短前缀不误判）', () => {
    expect(isSyntheticUserContent('Continue from where you left off. 任意后续')).toBe(true);
    expect(isSyntheticUserContent('Continue from')).toBe(false); // 前缀须完整
    expect(isSyntheticUserContent('')).toBe(false);
    expect(isSyntheticUserContent(undefined)).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// R5-D D1（task 09-27-r5-d-dialogue-presentation / U-504）：leader 工具轮分组。
// 成员判据（复审必改①全排除条件）+ 主循环集成（batch 打断语义）+ 阈值回落。
// ─────────────────────────────────────────────────────────────────────────────
describe('R5-D D1 — groupMessages（leader 工具轮聚合）', () => {
  const frame = (extra: Partial<AgentMessage> = {}) =>
    msg({
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'c1', name: 'search', arguments: '{}' }],
      ...extra,
    });
  const toolMsg = (name = 'search') =>
    msg({ role: 'tool', toolResults: [{ toolCallId: 'c1', toolName: name, output: 'ok' }] });

  it('连续 ≥2 条 tool 消息聚合为 tool-run 组（帧与结果全收录）', () => {
    const groups = groupMessages([
      msg({ role: 'user', content: '查一下' }),
      frame(),
      toolMsg(),
      frame(),
      toolMsg(),
      msg({ role: 'assistant', content: '报告正文' }),
    ]);
    expect(groups).toHaveLength(3);
    expect(groups[0]).toMatchObject({ type: 'single' });
    expect(groups[1]).toMatchObject({ type: 'tool-run' });
    expect((groups[1] as { messages: AgentMessage[] }).messages).toHaveLength(4);
    expect(groups[2]).toMatchObject({ type: 'single' });
  });

  it('阈值未达（单条 tool 消息）逐条回落——简单轮零变化', () => {
    const groups = groupMessages([msg({ role: 'user', content: 'q' }), frame(), toolMsg()]);
    expect(groups.every((g) => g.type === 'single')).toBe(true);
    expect(groups).toHaveLength(3);
  });

  it('复审必改①排除条件：reasoning / generatedBy / streaming / 非空 content / child 前缀帧不入组且打断', () => {
    const groups = groupMessages([
      frame(),
      toolMsg(),
      frame(),
      toolMsg(),
      frame({ reasoning: '思考中' }), // 思考帧：不入组、照旧单列（打断在 2-tool 组之后）
      toolMsg(),
    ]);
    // [2-tool 组] 然后 reasoning 帧打断 → 后续单 tool 回落 single
    const types = groups.map((g) => g.type);
    expect(types[0]).toBe('tool-run');
    expect(groups.slice(1).every((g) => g.type === 'single')).toBe(true);
    // streaming 帧非成员（置于两工具之间——打断）
    expect(
      groupMessages([frame(), toolMsg(), frame({ streaming: true }), toolMsg()]).some(
        (g) => g.type === 'tool-run',
      ),
    ).toBe(false);
    // generatedBy 帧非成员（同上打断位）
    expect(
      groupMessages([
        frame(),
        toolMsg(),
        frame({ generatedBy: { keyId: 'k', modelId: 'm' } }),
        toolMsg(),
      ]).some((g) => g.type === 'tool-run'),
    ).toBe(false);
    // child 前缀 tool 消息非成员（置于 2-tool 组之后——打断，后续回落 single）
    const childTool = msg({
      role: 'tool',
      content: '[subagent:researcher-agent]',
      toolResults: [{ toolCallId: 'c1', toolName: 'search', output: 'x' }],
    });
    expect(
      groupMessages([frame(), toolMsg(), frame(), toolMsg(), childTool, toolMsg()]).filter(
        (g) => g.type === 'tool-run',
      ),
    ).toHaveLength(1);
  });

  it('复审必改④主循环集成：batch 消息打断工具轮（run 累积器伪连续不跨段合并）', () => {
    const groups = groupMessages([
      frame(),
      toolMsg(),
      batchMsg('批量进度', 'b1'),
      frame(),
      toolMsg(),
    ]);
    const toolRuns = groups.filter((g) => g.type === 'tool-run');
    expect(toolRuns).toHaveLength(0); // 各段仅 1 tool——被 batch 隔开不得合并成 2-tool 组
    expect(groups.some((g) => g.type === 'batch')).toBe(true);
  });

  it('user / 正文 assistant / report 打断', () => {
    expect(
      groupMessages([
        frame(),
        toolMsg(),
        msg({ role: 'user', content: '等等' }),
        frame(),
        toolMsg(),
      ]).filter((g) => g.type === 'tool-run'),
    ).toHaveLength(0);
    expect(
      groupMessages([
        frame(),
        toolMsg(),
        msg({ role: 'assistant', content: '正文' }),
        frame(),
        toolMsg(),
      ]).filter((g) => g.type === 'tool-run'),
    ).toHaveLength(0);
    // report 消息（batchId + batchKind='report'）不走 batch 分支（end_batch 后同 turn 收尾
    // 盖章——见 lastReportMessageByBatch 注释）、非成员 → 打断工具轮；自身照旧单列
    // （AC1「report 消息不受影响」；CR-09-27-r5-d-dialogue-presentation-7 补实断言）。
    const reportMsg = msg({
      role: 'assistant',
      content: '批量报告正文',
      batchId: 'b1',
      batchKind: 'report',
    });
    const withReport = groupMessages([frame(), toolMsg(), reportMsg, frame(), toolMsg()]);
    expect(withReport.filter((g) => g.type === 'tool-run')).toHaveLength(0);
    expect(withReport.some((g) => g.type === 'single' && g.message === reportMsg)).toBe(true);
  });
});

describe('工作台 v2 — groupTurns（轮次级过程调用行聚合）', () => {
  it('将同一轮中的思考、工具调用、工具结果、子代理组与正文聚合到单个 turn', () => {
    const blocks = groupTurns([
      msg({ role: 'user', content: '检查第一章' }),
      msg({
        role: 'assistant',
        content: '',
        reasoning: '先检索大纲与草稿',
        toolCalls: [{ id: 'c1', name: 'search', arguments: '{}' }],
      }),
      msg({
        role: 'tool',
        content: '',
        toolResults: [{ toolCallId: 'c1', toolName: 'search', output: 'ok' }],
      }),
      msg({ role: 'assistant', content: '[subagent:researcher] 检索条目 1' }),
      msg({
        role: 'tool',
        content: '[subagent:researcher]',
        toolResults: [{ toolCallId: 'c2', toolName: 'read_file', output: 'x' }],
      }),
      msg({ role: 'assistant', content: '第一章节奏稳健。' }),
    ]);

    expect(blocks).toHaveLength(2);
    expect(blocks[0]?.type).toBe('user');
    const turn = blocks[1];
    expect(turn?.type).toBe('turn');
    if (turn?.type === 'turn') {
      expect(turn.steps.map((s) => s.type)).toEqual(['reasoning', 'tool-result', 'children']);
      expect(turn.prose).toHaveLength(1);
      expect(turn.prose[0]?.content).toBe('第一章节奏稳健。');
    }
  });

  it('一轮对话多次调用 ask_author 或输出多段正文时，按作者选择节点与正文边界切分 turn（后续步骤不倒流到对话最开头）', () => {
    const blocks = groupTurns([
      msg({ role: 'user', content: '第2章和第1章承接有问题' }),
      msg({
        role: 'assistant',
        content: '',
        reasoning: '先查大纲',
        toolCalls: [{ id: 'c1', name: 'search', arguments: '{}' }],
      }),
      msg({
        role: 'tool',
        content: '',
        toolResults: [{ toolCallId: 'c1', toolName: 'search', output: 'ok' }],
      }),
      msg({
        role: 'assistant',
        content: '我发现两章之间有 3 个断层。',
        toolCalls: [{ id: 'ask1', name: 'ask_author', arguments: '{}' }],
      }),
      msg({
        role: 'tool',
        content: '',
        toolResults: [
          { toolCallId: 'ask1', toolName: 'ask_author', output: '作者选择了候选 0：方案 A' },
        ],
      }),
      msg({
        role: 'assistant',
        content: '',
        reasoning: '根据作者选择的方案 A 继续查维基',
        toolCalls: [{ id: 'c2', name: 'search', arguments: '{}' }],
      }),
      msg({
        role: 'tool',
        content: '',
        toolResults: [{ toolCallId: 'c2', toolName: 'search', output: 'ok2' }],
      }),
      msg({ role: 'assistant', content: '已按方案 A 梳理完毕。' }),
    ]);

    expect(blocks.map((b) => b.type)).toEqual(['user', 'turn', 'turn', 'turn']);
    const turn1 = blocks[1] as Extract<(typeof blocks)[number], { type: 'turn' }>;
    const askTurn = blocks[2] as Extract<(typeof blocks)[number], { type: 'turn' }>;
    const turn2 = blocks[3] as Extract<(typeof blocks)[number], { type: 'turn' }>;

    expect(turn1.steps.map((s) => s.type)).toEqual(['reasoning', 'tool-result']);
    expect(turn1.prose.map((p) => p.content)).toEqual(['我发现两章之间有 3 个断层。']);

    expect(askTurn.steps).toHaveLength(1);
    expect(askTurn.steps[0]?.type).toBe('tool-result');
    expect(askTurn.prose).toHaveLength(0);

    expect(turn2.steps.map((s) => s.type)).toEqual(['reasoning', 'tool-result']);
    expect(turn2.prose.map((p) => p.content)).toEqual(['已按方案 A 梳理完毕。']);
  });
});
