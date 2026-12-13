/**
 * dogfood R2 #29：说话者标签分化——绘画/派发并流时 UI 无法区分 Leader 与 Sub Agent
 * （全员「Agent」+ 子代理叠重复徽章）。修后：leader 气泡显 Leader；子代理气泡显
 * 「子代理 · 具体名称」，名称随 locale 翻译（roleLabel 词表，词表外回落原文 id）。
 * 覆盖：标签分化 / 角色名翻译 / 词表外回落 / tool 消息徽章翻译 / 组头翻译。
 */
import { cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentMessages } from '../src/features/agent-panel/AgentMessages';
import { parseCouncilMemberRole, roleLabel } from '../src/features/agent-panel/toolMeta';
import { useAppStore } from '../src/shared/store/appStore';
import type { AgentMessage } from '../src/shared/store/agentSlice';

vi.mock('../src/shared/i18n/useI18n', () => ({
  useI18n: (locale: string) => ({
    t: (key: string, vars?: Record<string, string | number>) => {
      // 轻量翻译桩：只翻本测试断言用到的键（真 i18n 加载链由其他测试覆盖）。
      const dict: Record<string, string> = {
        'agent.leader': 'Leader',
        'agent.title': '可露希尔',
        'agent.subAgent': '子代理',
        'agent.childSubagent': '子代理',
        'agent.childSkill': '技能',
        'agent.role.story-planner-agent': '故事规划师',
        'agent.role.search-boost-searcher-agent': '联网研究员',
        'agent.councilSeatRole': '角色：{role}',
        'agent.councilSeatModel': '模型：{model}',
        'agent.errorContextWindowOverflow':
          '当前会话上下文已超出模型窗口上限，请点击「压缩上下文」或开启「新建对话」后继续。',
        'agent.errorWriteEffectUnknown':
          '上一步写入操作的状态尚未确认完成，系统已暂停本次请求以避免重复写入；请先核对设定或正文是否已保存，再继续对话。',
        'agent.errorAdmissionTurnCancelled':
          '当前对话或关联主对话已取消或切换，本次模型请求已自动中止；如需继续，请重新发起请求。',
        'agent.errorModelAdmissionDenied':
          '本次模型请求未通过运行准入校验，请稍后重试；若反复出现，可尝试重新发起对话或检查模型设置。',
      };
      if (key in dict) {
        return Object.entries(vars ?? {}).reduce(
          (acc, [k, v]) => acc.replaceAll(`{${k}}`, String(v)),
          dict[key],
        );
      }
      return Object.keys(vars ?? {}).length ? key : key;
    },
    tArray: () => [],
    ready: true,
  }),
  detectSystemLocale: () => 'zh-CN',
  availableLocales: ['zh-CN', 'en-US'],
}));

function msg(
  partial: Partial<AgentMessage> & { id: string; role: AgentMessage['role'] },
): AgentMessage {
  return { content: '', createdAt: 1700000000, ...partial } as AgentMessage;
}

beforeEach(() => {
  useAppStore.setState({
    resolvedLocale: 'zh-CN',
    activeSessionRunning: false,
    agentRunStates: {},
    agentSessionId: 'session-1',
    sendAgentMessage: vi.fn(),
    truncateAgentMessages: vi.fn(),
  } as never);
});

afterEach(() => {
  cleanup();
});

describe('说话者标签分化（R2 #29）', () => {
  // 09-29 UI 美化 W3（R4.2）：leader 身份行显示助手名（可露希尔），「Leader」角色说明留在 title。
  it('leader 气泡显助手名（title=Leader）；子代理气泡显「子代理 · 具体名称」且不叠重复徽章', () => {
    const messages = [
      msg({ id: 'u1', role: 'user', content: '画一下' }),
      msg({ id: 'a1', role: 'assistant', content: '我来安排。' }),
      msg({ id: 'a2', role: 'assistant', content: '[subagent:story-planner-agent] 结构草案已出' }),
    ];
    const { container } = render(
      <AgentMessages messages={messages} loading={false} error={null} />,
    );
    const labels = Array.from(container.querySelectorAll('.agent-msg-label'));
    expect(labels[1]?.textContent).toBe('可露希尔');
    expect(labels[1]?.getAttribute('title')).toBe('Leader');
    expect(labels[2]?.textContent).toContain('子代理 · 故事规划师');
    expect(labels[2]?.classList.contains('agent-msg-label--child')).toBe(true);
    // assistant 消息不再叠 ChildBadge（身份并入标签行，去重）。
    expect(container.querySelectorAll('.agent-child-badge')).toHaveLength(0);
  });

  it('词表外角色回落原文 id；单条 skill 收口进 ChildExecutionGroup 不逃逸到顶层', () => {
    const messages = [
      msg({ id: 'a1', role: 'assistant', content: '[subagent:researcher] 报告完成' }),
      msg({ id: 'a2', role: 'assistant', content: '[skill:story:d1] 技法步骤完成' }),
    ];
    const { container } = render(
      <AgentMessages messages={messages} loading={false} error={null} />,
    );
    const labels = Array.from(container.querySelectorAll('.agent-msg-label'));
    expect(labels[0]?.textContent).toContain('子代理 · researcher');
    // Wave 15：单条 [skill:story:d1] 收口进 ChildExecutionGroup，不再逃逸到顶层平铺。
    expect(container.querySelector('.agent-child-group-label')?.textContent).toContain(
      '技能 · story',
    );
  });

  it('tool 消息徽章照旧（无标签行可挂）且角色名经词表翻译', () => {
    const messages = [
      msg({
        id: 't1',
        role: 'tool',
        content: '[subagent:story-planner-agent]',
        toolResults: [{ toolCallId: 'c1', toolName: 'search', output: 'ok' }] as never,
      }),
    ];
    const { container } = render(
      <AgentMessages messages={messages} loading={false} error={null} />,
    );
    expect(container.querySelector('.agent-child-badge')?.textContent).toContain(
      '子代理 · 故事规划师',
    );
  });

  it('roleLabel 纯函数：词表内翻译 / 词表外回落', () => {
    const t = (key: string) => (key === 'agent.role.story-planner-agent' ? '故事规划师' : key);
    expect(roleLabel('story-planner-agent', t)).toBe('故事规划师');
    expect(roleLabel('researcher', t)).toBe('researcher');
    // 缺翻译（t 回落键本身）→ 回落原文 id。
    const rawT = (key: string) => key;
    expect(roleLabel('story-planner-agent', rawT)).toBe('story-planner-agent');
  });

  it('roleLabel 模型后缀角色（9.8 W3 D9）：base 过词表翻译，`·modelId` 后缀原样保留', () => {
    const t = (key: string) => (key === 'agent.role.council-member-agent' ? '议会成员' : key);
    expect(roleLabel('council-member-agent·glm-5.3', t)).toBe('议会成员·glm-5.3');
    // 词表外 base → 原文 id + 后缀保真。
    expect(roleLabel('unknown-agent·deepseek-chat', t)).toBe('unknown-agent·deepseek-chat');
    // 无后缀不受影响。
    expect(roleLabel('council-member-agent', t)).toBe('议会成员');
  });

  it('parseCouncilMemberRole 与议会席位卡片：解析三段式 role·modelId·perspective 并默认展开展示角色与模型徽标', () => {
    expect(parseCouncilMemberRole('story-planner-agent')).toBeNull();
    expect(parseCouncilMemberRole('council-member-agent')).toEqual({
      isCouncil: true,
      modelId: undefined,
      perspective: undefined,
    });
    expect(parseCouncilMemberRole('council-member-agent·glm-5.3·反派立场审视者')).toEqual({
      isCouncil: true,
      modelId: 'glm-5.3',
      perspective: '反派立场审视者',
    });

    const messages = [
      msg({ id: 'u1', role: 'user', content: '讨论反派动机' }),
      msg({
        id: 'c1',
        role: 'assistant',
        settledHistory: true,
        content:
          '[subagent:council-member-agent·glm-5.3·反派立场审视者] 反派并非单纯作恶，而是被旧规则逼入绝境。',
      }),
    ];
    const { container } = render(
      <AgentMessages messages={messages} loading={false} error={null} />,
    );
    const councilCard = container.querySelector('.agent-child-group--council');
    expect(councilCard).toBeTruthy();
    expect(councilCard?.querySelector('.agent-council-seat-badge--role')?.textContent).toContain(
      '反派立场审视者',
    );
    expect(councilCard?.querySelector('.agent-council-seat-badge--model')?.textContent).toContain(
      'glm-5.3',
    );
    // 默认展开，正文直接可见
    expect(councilCard?.textContent).toContain('反派并非单纯作恶');
  });

  it('U2-A 回归：search-boost-searcher-agent 大小写均本地化为「联网研究员」，LCM 上下文溢出错误显示友好中文提示', () => {
    const t = (key: string) =>
      key === 'agent.role.search-boost-searcher-agent' ? '联网研究员' : key;
    expect(roleLabel('search-boost-searcher-agent', t)).toBe('联网研究员');
    expect(roleLabel('SEARCH-BOOST-SEARCHER-AGENT', t)).toBe('联网研究员');

    const messages = [
      msg({ id: 'u1', role: 'user', content: '查一下赛马娘设定' }),
      msg({
        id: 'a1',
        role: 'assistant',
        content: '[subagent:search-boost-searcher-agent] 已整理资料',
      }),
    ];
    const { container, rerender } = render(
      <AgentMessages
        messages={messages}
        loading={false}
        error="lcm view overflow: context exceeds 128000 tokens"
      />,
    );
    expect(container.querySelector('.agent-msg-label--child')?.textContent).toContain(
      '子代理 · 联网研究员',
    );
    expect(container.querySelector('.agent-message-error-text')?.textContent).toContain(
      '当前会话上下文已超出模型窗口上限',
    );
    expect(container.querySelector('.agent-message-error-text')?.textContent).not.toContain(
      'lcm view overflow',
    );

    rerender(
      <AgentMessages
        messages={messages}
        loading={false}
        error="model request admission denied: budget exceeded"
      />,
    );
    expect(container.querySelector('.agent-message-error-text')?.textContent).toContain(
      '本次模型请求未通过运行准入校验',
    );
    expect(container.querySelector('.agent-message-error-text')?.textContent).not.toContain(
      '压缩上下文',
    );
    expect(container.querySelector('.agent-message-error-text')?.textContent).not.toContain(
      'model request admission denied',
    );

    rerender(
      <AgentMessages
        messages={messages}
        loading={false}
        error="model request admission denied: run-budget-native-operation-tool-effect-unknown"
      />,
    );
    expect(container.querySelector('.agent-message-error-text')?.textContent).toContain(
      '上一步写入操作的状态尚未确认完成',
    );
    expect(container.querySelector('.agent-message-error-text')?.textContent).not.toContain(
      '压缩上下文',
    );
  });
});
