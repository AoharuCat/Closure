import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentMessages } from '../src/features/agent-panel/AgentMessages';
import { useAppStore } from '../src/shared/store/appStore';

// ─────────────────────────────────────────────────────────────────────────────
// F4 / U-503（§7.6 新会话空态）：项目阶段感知分支。
//
// 旧实现恒出「人物/世界观/爆点」构思三 chip——已有作品的项目再被当冷启动引导。
// 修复按已核实数据分支（输入面 mirror F2 OverviewPage 投影：documentHydrated +
// 章节数 + 大纲非空）。红线：loading 态中性文案零 chip（不虚构阶段）；章节数是
// 真实进度；chip 仍走 sendAgentMessage(预填) 普通消息通道（零新机制）。
// ─────────────────────────────────────────────────────────────────────────────

const sendAgentMessage = vi.fn(async () => true);

function seedStore(overrides: Record<string, unknown> = {}) {
  useAppStore.setState({
    resolvedLocale: 'en-US',
    agentMessages: [],
    activeSessionRunning: false,
    agentRunStates: {},
    agentError: null,
    agentSessionId: 'session-1',
    sendAgentMessage,
    truncateAgentMessages: vi.fn(async () => ({ ok: true })),
    projectDocumentHydrated: true,
    novelChapters: [],
    creativeFields: {},
    ...overrides,
  } as any);
}

describe('AgentMessages phase-aware empty state (F4 U-503 §7.6)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    sendAgentMessage.mockClear();
    localStorage.clear();
    (window as any).closureDesktop = { agent: { abortAgentRun: vi.fn() } };
  });

  afterEach(() => {
    cleanup();
  });

  it('loading (document not hydrated) → neutral title, no chips (never fabricate a phase)', () => {
    seedStore({ projectDocumentHydrated: false });
    render(<AgentMessages messages={[]} loading={false} error={null} />);
    expect(screen.getByText('Loading project…')).toBeInTheDocument();
    expect(document.querySelector('.agent-empty-chip')).toBeNull();
  });

  it('manuscript (chapters exist) → continue invitation + real chapter count + chips send real messages', async () => {
    seedStore({
      novelChapters: [
        { id: 'ch1', title: 'Chapter 1', sortOrder: 1 },
        { id: 'ch2', title: 'Chapter 2', sortOrder: 2 },
        { id: 'ch3', title: 'Chapter 3', sortOrder: 3 },
      ],
    });
    render(<AgentMessages messages={[]} loading={false} error={null} />);
    expect(screen.getByText('Continue this work')).toBeInTheDocument();
    expect(screen.getByText('3 chapters written')).toBeInTheDocument();
    const chips = screen.getAllByRole('button');
    const continueChip = chips.find((c) => c.textContent === 'Continue with the next chapter');
    expect(continueChip).toBeTruthy();
    await userEvent.click(continueChip!);
    expect(sendAgentMessage).toHaveBeenCalledWith('Continue with the next chapter');
  });

  it('outline ready (no chapters) → outline invitation chips', () => {
    seedStore({ creativeFields: { outline: { phases: [{ title: 'Act 1' }] } } });
    render(<AgentMessages messages={[]} loading={false} error={null} />);
    expect(screen.getByText('Outline ready')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Draft the first chapter' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Discuss an outline change' })).toBeInTheDocument();
  });

  it('no content at all → existing brainstorm guidance unchanged (three starter chips)', () => {
    seedStore();
    render(<AgentMessages messages={[]} loading={false} error={null} />);
    expect(screen.getByText('What do you want to write?')).toBeInTheDocument();
    const empty = document.querySelector('.agent-messages-empty') as HTMLElement;
    const chips = within(empty).getAllByRole('button');
    expect(chips).toHaveLength(3);
  });

  it('non-empty message list → empty state never renders (existing condition preserved)', () => {
    seedStore({ novelChapters: [{ id: 'ch1', title: 'Chapter 1', sortOrder: 1 }] });
    const messages = [
      { id: 'm1', role: 'user' as const, content: 'hello', contentLength: 5, createdAt: 1 },
    ] as any;
    render(<AgentMessages messages={messages} loading={false} error={null} />);
    expect(document.querySelector('.agent-messages-empty')).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// CR-09-27-fluent2-workbench-12（F4 三层 CR）：outline 投影判定收紧。
// 旧实现：任意有限数字(含 0)/非空对象即算「有大纲」——estimated_chapters=0 这类
// 未填默认值把无大纲项目误标成 outline 阶段；creativeFields 形状经裸 cast 不设防。
// 新契约（对齐 F2 OverviewPage 同族「空值不算」语义并收窄数字档）：
// - 数字须有限**且非零**才算；boolean false / 空串 / 空数组 / 空对象不算；
// - outline/creativeFields 形状异常（字符串/数组/null）→ 结构守卫兜底 brief，不崩。
// ─────────────────────────────────────────────────────────────────────────────
describe('AgentMessages outline 判定收紧（CR-09-27-fluent2-workbench-12）', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    sendAgentMessage.mockClear();
    localStorage.clear();
    (window as any).closureDesktop = { agent: { abortAgentRun: vi.fn() } };
  });

  afterEach(() => {
    cleanup();
  });

  it('outline 仅含 0/空值字段 → 不算大纲（brief，防未填默认值误标）', () => {
    seedStore({
      creativeFields: { outline: { estimated_chapters: 0, locked: false, phases: [], meta: {} } },
    });
    render(<AgentMessages messages={[]} loading={false} error={null} />);
    expect(screen.getByText('What do you want to write?')).toBeInTheDocument();
    expect(document.querySelector('.agent-empty-chip')).not.toBeNull(); // brief 三 chip
  });

  it('数字非零/布尔真仍算大纲内容（CR-shell-12 已有类型轴保留）', () => {
    seedStore({ creativeFields: { outline: { estimated_chapters: 12 } } });
    render(<AgentMessages messages={[]} loading={false} error={null} />);
    expect(screen.getByText('Outline ready')).toBeInTheDocument();

    cleanup();
    seedStore({ creativeFields: { outline: { locked: true } } });
    render(<AgentMessages messages={[]} loading={false} error={null} />);
    expect(screen.getByText('Outline ready')).toBeInTheDocument();
  });

  it('真实内容与 0 字段混合 → 仍判 outline（收紧不误伤）', () => {
    seedStore({
      creativeFields: { outline: { phases: [{ title: 'Act 1' }], estimated_chapters: 0 } },
    });
    render(<AgentMessages messages={[]} loading={false} error={null} />);
    expect(screen.getByText('Outline ready')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Draft the first chapter' })).toBeInTheDocument();
  });

  it('outline/creativeFields 形状异常（字符串/数组）→ 守卫兜底 brief，不崩', () => {
    seedStore({ creativeFields: { outline: '三幕式' } });
    render(<AgentMessages messages={[]} loading={false} error={null} />);
    expect(screen.getByText('What do you want to write?')).toBeInTheDocument();

    cleanup();
    seedStore({ creativeFields: ['not', 'an', 'object'] });
    render(<AgentMessages messages={[]} loading={false} error={null} />);
    expect(screen.getByText('What do you want to write?')).toBeInTheDocument();
  });
});
