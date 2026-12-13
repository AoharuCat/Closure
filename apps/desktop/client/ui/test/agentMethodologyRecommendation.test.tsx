/**
 * 9.5 LLM 动态选方法论（task 09-24-e9-5 W3 / design §4）：MethodologyPicker 推荐区行为面。
 *
 * 覆盖面（implement W3 测试清单）：
 * ① 推荐区渲染——成功推荐置顶（分组列表上方）：标题 + name + reason + 启动钮 + 拉取
 *    projectPath 透传；
 * ② 推荐条目点击走既有 handleStart——组装 `@skill <name>` 普通消息（零新启动机械）+
 *    onClose 回聊天面；
 * ③ 滤失效条目——item.name ∉ 当前方法论分组（已删/停用）不渲染；全滤空 → 无推荐区零占位；
 * ④ 拉取 null（未判定/降级 D6）→ 无推荐区零占位；
 * ⑤ 竞态守卫——切项目后 stale 拉取晚 resolve 被丢弃（alive 旗，spec ui/testing 竞态纪律）；
 * ⑥ 拉取失败（IPC rejection）→ 零占位不崩（推荐是增行面，无错误态设计）；
 * ⑦ AC7 红线负断言——推荐在场时分组列表序 === 无推荐时列表序（对拍：推荐只增行不重排）。
 *
 * mock 缝：vi.mock shared/api/agent 的 getMethodologyRecommendation（组件消费 shared/api
 * 层——spec ui/module-structure IPC 边界，不直连 window.orisonDesktop；importActual
 * spread 保 listAgentSkills 等其余面真实，mirror agentCreationModeToggle.test.tsx 范式）。
 */
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MethodologyPicker } from '../src/features/agent-panel/MethodologyPicker';
import { useAppStore } from '../src/shared/store/appStore';
import type { AgentSkillInfo, MethodologyRecommendationPayload } from '../src/shared/api/agent';

const { recBridge } = vi.hoisted(() => ({ recBridge: vi.fn() }));

vi.mock('../src/shared/api/agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/agent')>();
  return { ...actual, getMethodologyRecommendation: recBridge };
});

function skill(partial: Partial<AgentSkillInfo> & { name: string }): AgentSkillInfo {
  return { location: `I:/p/${partial.name}`, format: 'directory', capabilities: [], ...partial };
}

function payload(items: { name: string; reason: string }[]): MethodologyRecommendationPayload {
  return { fingerprint: 'fp-test', items, generatedAt: 1 };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/** 分组列表内的 name 渲染序（不含推荐区——推荐条目复用同 name class，须 scope 隔离）。 */
function listNamesInOrder(): string[] {
  const list = document.querySelector('.agent-methodology-list');
  expect(list).not.toBeNull();
  return [...list!.querySelectorAll('.agent-methodology-name')].map((el) => el.textContent);
}

describe('MethodologyPicker 推荐区（9.5 W3）', () => {
  let sendAgentMessage: ReturnType<typeof vi.fn>;
  const onClose = vi.fn();

  beforeEach(() => {
    sendAgentMessage = vi.fn().mockResolvedValue(true);
    recBridge.mockReset();
    recBridge.mockResolvedValue(null); // 缺省 null（未判定/降级）——个别用例覆写
    useAppStore.setState({
      currentProject: {
        projectId: 'p1',
        name: 'Cold City',
        path: 'I:/echo/project',
        type: 'novel',
      },
      resolvedLocale: 'en-US',
      agentSkills: [],
      agentSkillError: null,
      sendAgentMessage,
      loadAgentSkills: vi.fn().mockResolvedValue(undefined),
      activeSessionRunning: false,
      agentViewReadonly: false,
      agentSessionId: 'selected-session',
    } as any);
    onClose.mockClear();
  });

  afterEach(() => {
    cleanup();
    recBridge.mockReset();
  });

  it('有成功推荐 → 顶部推荐区渲染（标题 + name + reason + 启动钮），位于分组列表上方；拉取透传 projectPath', async () => {
    recBridge.mockResolvedValue(
      payload([
        { name: 'four-causes-method', reason: '灵感刚记下，先立故事根基' },
        { name: 'six-step-method', reason: '场景结构空，适合六步法起步' },
      ]),
    );
    useAppStore.setState({
      agentSkills: [
        skill({ name: 'six-step-method', kind: 'methodology', source: 'bundled' }),
        skill({ name: 'four-causes-method', kind: 'methodology', source: 'bundled' }),
      ],
    } as any);

    render(<MethodologyPicker onClose={onClose} />);

    // reason 到场 = 拉取已落（推荐区是异步面——findByText 等待）。
    expect(await screen.findByText('灵感刚记下，先立故事根基')).toBeInTheDocument();
    expect(screen.getByText('Recommended')).toBeInTheDocument();
    // 推荐条目 name 与分组列表条目各渲染一份（推荐区 + 列表）。
    expect(
      within(document.querySelector('.agent-methodology-recommendation')!).getByText(
        'Story foundations',
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Story foundations' })).toBeInTheDocument();
    // 拉取缝：projectPath 透传（IPC 单参契约）。
    expect(recBridge.mock.calls.map((call) => call[0])).toContain('I:/echo/project');

    // 位置锚：推荐区在分组列表容器之前（design §4 置顶）。
    const rec = document.querySelector('.agent-methodology-recommendation');
    const list = document.querySelector('.agent-methodology-list');
    expect(rec).not.toBeNull();
    expect(list).not.toBeNull();
    expect(rec!.compareDocumentPosition(list!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('推荐条目点击走既有 handleStart——组装 `@skill <name>` 普通消息 + onClose（零新启动机械）', async () => {
    recBridge.mockResolvedValue(payload([{ name: 'four-causes-method', reason: '先立故事根基' }]));
    useAppStore.setState({
      agentSkills: [skill({ name: 'four-causes-method', kind: 'methodology', source: 'bundled' })],
    } as any);

    render(<MethodologyPicker onClose={onClose} />);

    expect(await screen.findByText('先立故事根基')).toBeInTheDocument();
    // 推荐区内的启动钮（scope 到推荐条目——与列表启动钮区分）。
    const recItem = document.querySelector('.agent-methodology-recommendation-item')!;
    const start = within(recItem).getByRole('button', { name: 'Start' });
    await waitFor(() => expect(start).not.toBeDisabled()); // 挂载刷新期解禁后可点
    await userEvent.click(start);

    expect(sendAgentMessage).toHaveBeenCalledTimes(1);
    expect(sendAgentMessage).toHaveBeenCalledWith('@skill four-causes-method');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('滤失效条目：推荐 name ∉ 当前方法论分组（已删/停用）不渲染；在场条目照常渲染', async () => {
    recBridge.mockResolvedValue(
      payload([
        { name: 'deleted-method', reason: '已删方法论的理由' },
        { name: 'six-step-method', reason: '在场方法论的理由' },
      ]),
    );
    useAppStore.setState({
      agentSkills: [skill({ name: 'six-step-method', kind: 'methodology' })],
    } as any);

    render(<MethodologyPicker onClose={onClose} />);

    expect(await screen.findByText('在场方法论的理由')).toBeInTheDocument();
    expect(screen.queryByText('已删方法论的理由')).not.toBeInTheDocument();
  });

  it('推荐全滤空 → 无推荐区零占位（列表照常渲染）', async () => {
    recBridge.mockResolvedValue(payload([{ name: 'deleted-method', reason: '不在场' }]));
    useAppStore.setState({
      agentSkills: [skill({ name: 'six-step-method', kind: 'methodology' })],
    } as any);

    render(<MethodologyPicker onClose={onClose} />);

    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Six-step scene design' })).toBeInTheDocument(),
    );
    expect(document.querySelector('.agent-methodology-recommendation')).toBeNull();
    expect(screen.queryByText('Recommended')).not.toBeInTheDocument();
  });

  it('拉取返回 null（未判定/降级——D6 UI 只暴露成功态）→ 无推荐区零占位', async () => {
    useAppStore.setState({
      agentSkills: [skill({ name: 'six-step-method', kind: 'methodology' })],
    } as any);

    render(<MethodologyPicker onClose={onClose} />);

    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Six-step scene design' })).toBeInTheDocument(),
    );
    expect(recBridge).toHaveBeenCalled();
    expect(document.querySelector('.agent-methodology-recommendation')).toBeNull();
    expect(screen.queryByText('Recommended')).not.toBeInTheDocument();
  });

  it('拉取失败（IPC rejection）→ 零占位不崩（推荐是增行面，无错误态设计）', async () => {
    recBridge.mockRejectedValue(new Error('IPC boom'));
    useAppStore.setState({
      agentSkills: [skill({ name: 'six-step-method', kind: 'methodology' })],
    } as any);

    render(<MethodologyPicker onClose={onClose} />);

    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Six-step scene design' })).toBeInTheDocument(),
    );
    expect(document.querySelector('.agent-methodology-recommendation')).toBeNull();
    // 列表面不受推荐拉取失败影响。
    expect(screen.getByText('Start')).toBeEnabled();
  });

  it('竞态守卫：切项目后 stale 拉取晚 resolve 被丢弃（alive 旗），新项目载荷才渲染', async () => {
    useAppStore.setState({
      agentSkills: [skill({ name: 'm1', kind: 'methodology' })],
    } as any);

    const stale = createDeferred<MethodologyRecommendationPayload>();
    const fresh = createDeferred<MethodologyRecommendationPayload | null>();
    recBridge
      .mockImplementationOnce(() => stale.promise)
      .mockImplementationOnce(() => fresh.promise);

    render(<MethodologyPicker onClose={onClose} />);
    expect(recBridge).toHaveBeenCalledWith('I:/echo/project', 'selected-session');

    // 切项目（store 变更 → 组件重渲染 → effect 重跑，旧 alive 旗失效）。
    await act(async () => {
      useAppStore.setState({
        currentProject: { projectId: 'p2', name: 'Other', path: 'I:/other/project', type: 'novel' },
      } as any);
    });
    expect(recBridge).toHaveBeenCalledWith('I:/other/project', undefined); // project switch clears the old session locator

    // stale 旧项目推荐晚到 → 丢弃（不渲染）。
    await act(async () => {
      stale.resolve(payload([{ name: 'm1', reason: 'stale 旧项目推荐' }]));
    });
    expect(screen.queryByText('stale 旧项目推荐')).not.toBeInTheDocument();

    await act(async () => {
      fresh.resolve(null);
    });
    expect(document.querySelector('.agent-methodology-recommendation')).toBeNull();
  });

  it('AC7 红线负断言：推荐在场时分组列表序 === 无推荐时列表序（对拍——推荐只增行不重排）', async () => {
    useAppStore.setState({
      agentSkills: [
        skill({ name: 'zulu-method', kind: 'methodology' }),
        skill({ name: 'alpha-method', kind: 'methodology' }),
        skill({ name: 'mid-method', kind: 'methodology' }),
      ],
    } as any);

    // 基线：无推荐（拉取 null）。groupAgentSkills localeCompare 排序锚。
    const { unmount } = render(<MethodologyPicker onClose={onClose} />);
    await waitFor(() => expect(screen.getByText('zulu-method')).toBeInTheDocument());
    const baseline = listNamesInOrder();
    expect(baseline).toEqual(['alpha-method', 'mid-method', 'zulu-method']);
    unmount();

    // 有推荐（推荐序与列表序刻意不同：zulu 在前）——列表序不变（推荐不重排不禁选）。
    recBridge.mockResolvedValue(
      payload([
        { name: 'zulu-method', reason: '判定优先推 zulu' },
        { name: 'alpha-method', reason: '次选' },
      ]),
    );
    render(<MethodologyPicker onClose={onClose} />);
    expect(await screen.findByText('判定优先推 zulu')).toBeInTheDocument();
    expect(listNamesInOrder()).toEqual(baseline);
  });

  it('CR-7 元素级防线：载荷含坏元素（null / 非 string name / reason 缺席）→ 逐个滤出不崩，好条目照常渲染', async () => {
    // 组件测试的 vi.mock 旁路了 api 层过滤——本用例正是 memo 旁第二道防线的钉面（api 层
    // CR-7 过滤与组件防线双保险，mirror listAgentSkills CR-1 哲学）。
    recBridge.mockResolvedValue({
      fingerprint: 'fp-bad-elements',
      items: [
        null,
        { name: 'six-step-method', reason: '好条目的理由' },
        { name: 12345, reason: 'name 非字符串' },
        { name: 'ok-but-no-reason', reason: undefined },
      ],
      generatedAt: 1,
    } as unknown as MethodologyRecommendationPayload);
    useAppStore.setState({
      agentSkills: [skill({ name: 'six-step-method', kind: 'methodology' })],
    } as any);

    render(<MethodologyPicker onClose={onClose} />);

    // 好条目照常渲染，坏条目零渲染——不崩不白屏。
    expect(await screen.findByText('好条目的理由')).toBeInTheDocument();
    const recItems = document.querySelectorAll('.agent-methodology-recommendation-item');
    expect(recItems).toHaveLength(1);
    expect(screen.queryByText('name 非字符串')).not.toBeInTheDocument();
  });

  it('readonly history view requests saved recommendations without a maintenance session locator', async () => {
    useAppStore.setState({ agentViewReadonly: true } as any);
    render(<MethodologyPicker onClose={onClose} />);
    await waitFor(() => expect(recBridge).toHaveBeenCalledWith('I:/echo/project', undefined));
  });

  it('selected-session change discards an old late response and threads the new locator', async () => {
    const old = createDeferred<MethodologyRecommendationPayload | null>();
    recBridge
      .mockReturnValueOnce(old.promise)
      .mockResolvedValue(payload([{ name: 'four-causes-method', reason: 'new source' }]));
    useAppStore.setState({
      agentSkills: [skill({ name: 'four-causes-method', kind: 'methodology' })],
    } as any);
    render(<MethodologyPicker onClose={onClose} />);
    await waitFor(() =>
      expect(recBridge).toHaveBeenCalledWith('I:/echo/project', 'selected-session'),
    );
    act(() => useAppStore.setState({ agentSessionId: 'new-session' } as any));
    expect(await screen.findByText('new source')).toBeInTheDocument();
    await act(async () =>
      old.resolve(payload([{ name: 'four-causes-method', reason: 'old source' }])),
    );
    expect(screen.queryByText('old source')).not.toBeInTheDocument();
    expect(recBridge).toHaveBeenCalledWith('I:/echo/project', 'new-session');
  });
});
