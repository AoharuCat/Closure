/**
 * 9.1 灵感入口 W1：方法论选择面（MethodologyPicker）+ CR 批守卫 + CR-12 listSkills typed 载荷。
 *
 * 覆盖面（implement W1 测试清单 + CR 批）：
 * ① 选择面渲染——groupAgentSkills 分组消费（methodology 组渲染 + appliesTo/produces 展示
 *    不过滤〔D6 红线〕；非 methodology skill 不出现在选择面）
 * ② 三态来源徽章（project/bundled/external → agent.skillSource* label；缺省来源无徽章）
 * ③ 空态缺省（零方法论 → 引导文案，无开始钮）
 * ④ 选定发送链——组装 `@skill <name>` 普通消息走 sendAgentMessage（mirror 空态 chip 形态）
 *    + onClose 回聊天面
 * ⑤ run 中禁用（sendAgentMessage 运行中静默 no-op——不显式禁用 = 点击假死纪律）
 * ⑥ AgentPanel 动作区入口（header 钮开选择面 / 再点回聊天）
 * ⑦ CR-12：api.listAgentSkills typed 数组透传（信封兜底已删）+ 契约字段结构锚
 * ⑧ i18n 双 locale 键守卫（缺键回落裸键名 = 漏登即红，mirror agentSkillGrouping 先例）
 * ⑨ CR-1：api 层非数组形态（错误对象/undefined）降级空表——groupAgentSkills spread 防线
 * ⑩ CR-2 三态：发送失败（false）不关面板留选择面 / agentSkillError 错误态（标题+原始报错+
 *    重试钮，替代空态引导）/ 挂载刷新期 start 禁用（组件本地 refreshing 包 load promise）
 * ⑪ CR-4：含空白名条目 start 禁用 + title 说明（parseSkillInvocation `[^\s]+` 截断防线）
 */
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentPanel } from '../src/features/agent-panel/AgentPanel';
import { MethodologyPicker } from '../src/features/agent-panel/MethodologyPicker';
import {
  BUILTIN_SKILL_NAME_KEYS,
  methodologyDisplayName,
  methodologySearchAliases,
} from '../src/features/agent-panel/methodologyPresentation';
import { useAppStore } from '../src/shared/store/appStore';
import { translate } from '../src/shared/i18n/useI18n';
import type { AgentSkillInfo } from '../src/shared/api/agent';

function skill(partial: Partial<AgentSkillInfo> & { name: string }): AgentSkillInfo {
  return { location: `I:/p/${partial.name}`, format: 'directory', capabilities: [], ...partial };
}

const PICKER_I18N_KEYS = [
  'agent.methodologyPickerOpen',
  'agent.methodologyPickerTitle',
  'agent.methodologyPickerHint',
  'agent.methodologyPickerEmpty',
  'agent.methodologyPickerEmptyHint',
  'agent.methodologySkillAppliesTo',
  'agent.methodologySkillProduces',
  'agent.methodologyPickerStart',
  'agent.methodologyPickerSendFailed',
  'agent.methodologyPickerErrorTitle',
  'agent.methodologyPickerRetry',
  'agent.methodologyPickerNameWhitespace',
  // 9.5 W3：推荐区新键族（标题 + 判定依据行——先验非门禁措辞）。
  'agent.methodologyRecommendationTitle',
  'agent.methodologyRecommendationBasis',
  // P2 Skill UI：全量 16 条内置译名 + 更多技能分区 + 自动补全键族。
  'agent.skillGroupOther',
  'agent.skillDetails',
  'agent.skillStartSelected',
  'agent.skillAutocompleteLabel',
  'agent.skillAutocompleteTitle',
  'agent.skillAutocompleteHint',
  ...Object.values(BUILTIN_SKILL_NAME_KEYS),
] as const;

describe('MethodologyPicker（9.1 W1 选择面）', () => {
  let sendAgentMessage: ReturnType<typeof vi.fn>;
  let loadAgentSkills: ReturnType<typeof vi.fn>;
  const onClose = vi.fn();

  beforeEach(() => {
    vi.restoreAllMocks();
    sendAgentMessage = vi.fn().mockResolvedValue(true);
    loadAgentSkills = vi.fn().mockResolvedValue(undefined);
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
      loadAgentSkills,
      activeSessionRunning: false,
      agentViewReadonly: false,
    } as any);
    onClose.mockClear();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('renders both methodologies and more skills & custom groups with shared search, metadata, and launch', async () => {
    useAppStore.setState({
      agentSkills: [
        skill({
          name: 'search-boost-fast',
          source: 'bundled',
          description: 'Fast parallel fact check',
        }),
        skill({
          name: 'zeta-skill',
          source: 'project',
          description: 'Custom project helper',
        }),
        skill({
          name: 'six-step-method',
          kind: 'methodology',
          source: 'bundled',
          description: 'Scene design questioning',
          appliesTo: '新场景起步/场景设计',
          produces: 'scene-design',
        }),
        skill({ name: 'arc-design-method', kind: 'methodology', source: 'project' }),
      ],
    } as any);

    render(<MethodologyPicker onClose={onClose} />);

    // 两个分组均呈现：方法论组 + 更多技能与自定义组（内置非方法论译名不裸露英文 ID）。
    expect(screen.getByText('Methodologies')).toBeInTheDocument();
    expect(screen.getByText('More skills & custom')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Six-step scene design' }));
    await userEvent.click(screen.getByRole('button', { name: 'Skill identifier' }));
    expect(screen.getByText('six-step-method')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'arc-design-method' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Fast Parallel Research' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'zeta-skill' })).toBeInTheDocument();
    expect(screen.getAllByText('Scene design questioning')).toHaveLength(2);
    // appliesTo / produces 元数据展示。
    expect(screen.getByText('新场景起步/场景设计')).toBeInTheDocument();
    expect(screen.getByText('scene-design')).toBeInTheDocument();

    // 共享搜索过滤：搜索「zeta」仅保留更多技能组，方法论组自动隐藏。
    const searchInput = screen.getByRole('textbox', { name: 'Search methods, uses or outputs' });
    await userEvent.type(searchInput, 'zeta');
    expect(screen.queryByText('Methodologies')).not.toBeInTheDocument();
    expect(screen.getByText('More skills & custom')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'zeta-skill' })).toBeInTheDocument();

    // 从「更多技能与自定义」一键启动走同一 @skill <name> 通道。
    const startBtn = screen.getByRole('button', { name: 'Start' });
    await waitFor(() => expect(startBtn).not.toBeDisabled());
    await userEvent.click(startBtn);
    expect(sendAgentMessage).toHaveBeenCalledWith('@skill zeta-skill');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('hides More skills & custom section when others group is empty', () => {
    useAppStore.setState({
      agentSkills: [skill({ name: 'six-step-method', kind: 'methodology', source: 'bundled' })],
    } as any);

    render(<MethodologyPicker onClose={onClose} />);

    expect(screen.getByText('Methodologies')).toBeInTheDocument();
    expect(screen.queryByText('More skills & custom')).not.toBeInTheDocument();
  });

  it('renders three-state source badges (project/bundled/external); unknown source renders no badge', () => {
    useAppStore.setState({
      agentSkills: [
        skill({ name: 'm-project', kind: 'methodology', source: 'project' }),
        skill({ name: 'm-bundled', kind: 'methodology', source: 'bundled' }),
        skill({ name: 'm-external', kind: 'methodology', source: 'external' }),
        skill({ name: 'm-unknown', kind: 'methodology' }),
      ],
    } as any);

    render(<MethodologyPicker onClose={onClose} />);

    expect(screen.getByText('Project skill')).toBeInTheDocument();
    expect(screen.getByText('Bundled skill')).toBeInTheDocument();
    expect(screen.getByText('External skill')).toBeInTheDocument();
    // 缺省来源（m-unknown）→ agentSkillSourceBadgeKey 返 null → 恰好三个徽章，无第四个。
    const badges = document.querySelectorAll('.agent-methodology-badge');
    expect(badges).toHaveLength(3);
  });

  it('empty state: both methodologies and others empty → guide copy, no start buttons', async () => {
    useAppStore.setState({ agentSkills: [] } as any);

    render(<MethodologyPicker onClose={onClose} />);

    expect(await screen.findByText('No methodologies available yet.')).toBeInTheDocument();
    expect(screen.getByText(/Place a SKILL.md with kind: methodology/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Start' })).not.toBeInTheDocument();
  });

  it('renders More skills & custom when only non-methodology skills exist (not empty state)', async () => {
    useAppStore.setState({
      agentSkills: [
        skill({ name: 'cold-start-backbone', source: 'bundled', description: 'Backbone setup' }),
      ],
    } as any);

    render(<MethodologyPicker onClose={onClose} />);

    expect(screen.queryByText('No methodologies available yet.')).not.toBeInTheDocument();
    expect(screen.queryByText('Methodologies')).not.toBeInTheDocument();
    expect(screen.getByText('More skills & custom')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cold Start · Backbone' })).toBeInTheDocument();
  });

  it('resolves localized display names for all 16 built-in skills and falls back to raw name for custom skills', () => {
    const expected: Array<[string, string, string]> = [
      ['desire-emotion-method', '角色欲望与情绪', 'Character desire and emotion'],
      ['four-causes-method', '故事整体设计', 'Story foundations'],
      ['information-gap-method', '信息差与伏笔', 'Information gaps and foreshadowing'],
      ['six-step-method', '六步法场景设计', 'Six-step scene design'],
      ['character-architect', '角色架构师', 'Character Architect'],
      ['world-system-architect', '世界系统架构师', 'World System Architect'],
      ['anti-collapse-guardrails-method', '防写崩护栏法', 'Anti-Collapse Guardrails'],
      ['cold-start-thorough', '冷启动·深谋远虑', 'Cold Start · Thorough'],
      ['cold-start-backbone', '冷启动·骨架先行', 'Cold Start · Backbone'],
      ['cold-start-lightweight', '冷启动·轻装上阵', 'Cold Start · Lightweight'],
      ['search-boost-fast', '快速并行考据', 'Fast Parallel Research'],
      ['search-boost-complex', '深度多波考据', 'Deep Multi-Wave Research'],
      ['character-naming', '角色与世界命名师', 'Character & World Namer'],
      [
        'narrative-depth-architect',
        '宏大叙事与深层母题架构师',
        'Narrative Depth & Theme Architect',
      ],
      [
        'scene-storycraft-director',
        '叙事演出与群像调度导演',
        'Scene Storycraft & Ensemble Director',
      ],
      [
        'character-craft-architect',
        '角色魂骨与白描架构师',
        'Character Soul & Visual Prose Architect',
      ],
    ];

    expect(Object.keys(BUILTIN_SKILL_NAME_KEYS)).toHaveLength(16);
    for (const [id, zh, en] of expected) {
      expect(methodologyDisplayName(id, (k) => translate('zh-CN', k))).toBe(zh);
      expect(methodologyDisplayName(id, (k) => translate('en-US', k))).toBe(en);
    }
    expect(methodologySearchAliases('character-naming')).toContain('起名');
    expect(methodologySearchAliases('character-naming')).toContain('二游命名');
    expect(methodologySearchAliases('character-naming')).toContain('Character Naming');
    expect(methodologySearchAliases('narrative-depth-architect')).toContain('宏大叙事');
    expect(methodologySearchAliases('narrative-depth-architect')).toContain('同源悖论');
    expect(methodologySearchAliases('narrative-depth-architect')).toContain('明日方舟');
    expect(methodologySearchAliases('narrative-depth-architect')).toContain('二游');
    expect(methodologySearchAliases('narrative-depth-architect')).toContain(
      'Narrative Depth Architect',
    );
    expect(methodologySearchAliases('scene-storycraft-director')).toContain('叙事演出');
    expect(methodologySearchAliases('scene-storycraft-director')).toContain('去摄像头化');
    expect(methodologySearchAliases('scene-storycraft-director')).toContain('萨赫蛋糕');
    expect(methodologySearchAliases('scene-storycraft-director')).toContain(
      'Scene Storycraft Director',
    );
    expect(methodologySearchAliases('character-craft-architect')).toContain('角色设计');
    expect(methodologySearchAliases('character-craft-architect')).toContain('剥洋葱');
    expect(methodologySearchAliases('character-craft-architect')).toContain('白描');
    expect(methodologySearchAliases('character-craft-architect')).toContain('三锚点');
    expect(methodologySearchAliases('character-craft-architect')).toContain('待机微动作');
    expect(methodologySearchAliases('character-craft-architect')).toContain('异能同构');
    expect(methodologySearchAliases('character-craft-architect')).toContain('主角镜像');
    expect(methodologySearchAliases('character-craft-architect')).toContain('对照组');
    expect(methodologySearchAliases('character-craft-architect')).toContain('二次元角色');
    expect(methodologySearchAliases('character-craft-architect')).toContain(
      'Character Craft Architect',
    );
    expect(methodologyDisplayName('my-custom-skill', (k) => translate('zh-CN', k))).toBe(
      'my-custom-skill',
    );
    expect(methodologyDisplayName('toString', (k) => translate('en-US', k))).toBe('toString');
  });

  it('matches twin narrative & character craft skills by Chinese and domain aliases in MethodologyPicker search', async () => {
    useAppStore.setState({
      agentSkills: [
        skill({ name: 'narrative-depth-architect', kind: 'methodology', source: 'bundled' }),
        skill({ name: 'scene-storycraft-director', kind: 'methodology', source: 'bundled' }),
        skill({ name: 'character-craft-architect', kind: 'methodology', source: 'bundled' }),
      ],
    } as any);

    render(<MethodologyPicker onClose={onClose} />);

    const searchInput = screen.getByRole('textbox', { name: 'Search methods, uses or outputs' });
    await userEvent.type(searchInput, '明日方舟');
    expect(
      screen.getByRole('button', { name: 'Narrative Depth & Theme Architect' }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Scene Storycraft & Ensemble Director' }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Character Soul & Visual Prose Architect' }),
    ).not.toBeInTheDocument();

    await userEvent.clear(searchInput);
    await userEvent.type(searchInput, '去摄像头化');
    expect(
      screen.getByRole('button', { name: 'Scene Storycraft & Ensemble Director' }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Narrative Depth & Theme Architect' }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Character Soul & Visual Prose Architect' }),
    ).not.toBeInTheDocument();

    await userEvent.clear(searchInput);
    await userEvent.type(searchInput, '待机微动作');
    expect(
      screen.getByRole('button', { name: 'Character Soul & Visual Prose Architect' }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Narrative Depth & Theme Architect' }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Scene Storycraft & Ensemble Director' }),
    ).not.toBeInTheDocument();
  });

  it('start assembles `@skill <name>` normal message via sendAgentMessage and returns to chat (mirror empty chip)', async () => {
    useAppStore.setState({
      agentSkills: [skill({ name: 'six-step-method', kind: 'methodology', source: 'bundled' })],
    } as any);

    render(<MethodologyPicker onClose={onClose} />);

    // CR-2 刷新竞态：挂载刷新期 start 禁用——等载荷落 store 解禁后再点。
    const start = screen.getByRole('button', { name: 'Start' });
    await waitFor(() => expect(start).not.toBeDisabled());
    await userEvent.click(start);

    // 组装形态断言：@skill + 单空格 + 精确名（parseSkillInvocation 既有解析的最小合形输入）。
    expect(sendAgentMessage).toHaveBeenCalledTimes(1);
    expect(sendAgentMessage).toHaveBeenCalledWith('@skill six-step-method');
    // 回聊天面看预载与第一问。
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('CR-2 发送失败守卫：sendAgentMessage 返 false → 不关面板留在选择面（成功才 onClose）', async () => {
    sendAgentMessage = vi.fn().mockResolvedValue(false);
    useAppStore.setState({
      agentSkills: [skill({ name: 'six-step-method', kind: 'methodology', source: 'bundled' })],
      sendAgentMessage,
    } as any);

    render(<MethodologyPicker onClose={onClose} />);

    const start = screen.getByRole('button', { name: 'Start' });
    await waitFor(() => expect(start).not.toBeDisabled());
    await userEvent.click(start);

    // 发送尝试了（false = run 抢占/检视态 no-op），但面板不关——用户丢选择语境 = 体验断崖。
    expect(sendAgentMessage).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    // 仍留在选择面：条目还在文档里。
    expect(screen.getByRole('button', { name: 'Six-step scene design' })).toBeInTheDocument();
  });

  it('CR-2 错误态：agentSkillError 非空渲染错误态（标题 + 原始报错 + 重试钮），不落空态引导', async () => {
    loadAgentSkills = vi.fn().mockResolvedValue(undefined);
    useAppStore.setState({ agentSkillError: 'IPC boom', agentSkills: [], loadAgentSkills } as any);

    render(<MethodologyPicker onClose={onClose} />);

    expect(screen.getByText('Failed to load the methodology list.')).toBeInTheDocument();
    expect(screen.getByText('IPC boom')).toBeInTheDocument();
    // 降级如实告知：错误态 ≠ 「真的没有」空态——空态引导文案不得出现。
    expect(screen.queryByText('No methodologies available yet.')).not.toBeInTheDocument();

    const retry = screen.getByRole('button', { name: 'Retry' });
    await userEvent.click(retry);
    expect(loadAgentSkills).toHaveBeenCalledTimes(2); // mount 刷新 1 + 重试 1
  });

  it('CR-2 刷新竞态：挂载刷新期间 start 禁用（组件本地 refreshing），载荷落 store 后解禁', async () => {
    let resolveLoad!: () => void;
    loadAgentSkills = vi.fn().mockImplementation(
      () =>
        new Promise<void>((res) => {
          resolveLoad = res;
        }),
    );
    useAppStore.setState({
      agentSkills: [skill({ name: 'm1', kind: 'methodology' })],
      loadAgentSkills,
    } as any);

    render(<MethodologyPicker onClose={onClose} />);

    // 同步首帧：刷新未落 → 禁用（旧空表上可点 = 假动作）。
    const start = screen.getByRole('button', { name: 'Start' });
    expect(start).toBeDisabled();
    resolveLoad();
    await waitFor(() => expect(start).not.toBeDisabled());
  });

  it('CR-4 空白名守卫：含空白名条目 start 禁用 + title 说明（parseSkillInvocation 截断防线）', async () => {
    useAppStore.setState({
      agentSkills: [
        skill({ name: 'clean-method', kind: 'methodology' }),
        skill({ name: 'two word method', kind: 'methodology' }),
      ],
    } as any);

    render(<MethodologyPicker onClose={onClose} />);

    const starts = screen.getAllByRole('button', { name: 'Start' });
    expect(starts).toHaveLength(2);
    // 空白名条目：禁用 + title 换成守卫说明（名称本身展示不受影响）。
    const blocked = screen.getByTitle(
      'Name contains spaces; starting from here is not supported',
    ) as HTMLButtonElement;
    expect(blocked.disabled).toBe(true);
    // 正常名条目照常可启（刷新解禁后）。
    const clean = starts.find((b) => b !== blocked) as HTMLButtonElement;
    await waitFor(() => expect(clean).not.toBeDisabled());

    await userEvent.click(blocked);
    expect(sendAgentMessage).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('start disabled while a run is active (silent no-op guard made visible)', async () => {
    useAppStore.setState({
      agentSkills: [skill({ name: 'm1', kind: 'methodology' })],
      activeSessionRunning: true,
    } as any);

    render(<MethodologyPicker onClose={onClose} />);

    const start = screen.getByRole('button', { name: 'Start' }) as HTMLButtonElement;
    expect(start.disabled).toBe(true);
    await userEvent.click(start);
    expect(sendAgentMessage).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('refreshes the skill list on mount (stale store entry re-pulls)', () => {
    render(<MethodologyPicker onClose={onClose} />);
    expect(loadAgentSkills).toHaveBeenCalled();
  });

  it('switches to collapsible Accordion on narrow screens (<660px)', async () => {
    let observerCallback: ResizeObserverCallback | null = null;
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(cb: ResizeObserverCallback) {
          observerCallback = cb;
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    useAppStore.setState({
      agentSkills: [
        skill({
          name: 'six-step-method',
          kind: 'methodology',
          source: 'bundled',
          description: 'Scene design questioning',
          appliesTo: '新场景起步',
          produces: 'scene-design',
        }),
      ],
    } as any);

    const { container } = render(<MethodologyPicker onClose={onClose} />);
    expect(container.querySelector('.wb-method-acc')).toBeNull();

    // 模拟窄屏容器宽度 360px (<660px)
    await waitFor(() => expect(observerCallback).not.toBeNull());
    const { act } = await import('@testing-library/react');
    act(() => {
      observerCallback!(
        [{ contentRect: { width: 360 } } as ResizeObserverEntry],
        {} as ResizeObserver,
      );
    });
    expect(container.querySelector('.wb-method-acc')).not.toBeNull();
    vi.unstubAllGlobals();
  });
});

describe('AgentPanel 方法论入口（动作区 header 钮）', () => {
  let loadAgentSkills: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.restoreAllMocks();
    loadAgentSkills = vi.fn().mockResolvedValue(undefined);
    useAppStore.setState({
      currentProject: {
        projectId: 'p1',
        name: 'Cold City',
        path: 'I:/echo/project',
        type: 'novel',
      },
      resolvedLocale: 'en-US',
      agentMessages: [],
      activeSessionRunning: false,
      agentRunStates: {},
      agentError: null,
      agentSessionId: 'session-1',
      agentSkills: [
        skill({
          name: 'six-step-method',
          kind: 'methodology',
          source: 'bundled',
          description: 'Scene design',
        }),
      ],
      agentSkillError: null,
      loadAgentSkills,
      skillPackages: [],
      skillPackagesLoading: false,
      loadSkillPackages: vi.fn().mockResolvedValue(undefined),
      toggleSkillPackage: vi.fn().mockResolvedValue(undefined),
      toggleSkill: vi.fn().mockResolvedValue(undefined),
    } as any);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  // 09-29 UI 美化 W3（design §7.2）：入口从头部一级钮迁入「更多操作」溢出菜单。
  async function openMethodologyFromOverflow() {
    if (!screen.queryByRole('menu')) {
      await userEvent.click(screen.getByRole('button', { name: 'More actions' }));
    }
    await screen.findByRole('menu');
    await userEvent.click(screen.getByRole('menuitem', { name: /Methodology library/i }));
  }

  it('header overflow entry opens the picker view; choosing it again returns to chat', async () => {
    render(<AgentPanel />);

    await openMethodologyFromOverflow();
    expect(screen.getByRole('button', { name: 'Six-step scene design' })).toBeInTheDocument();

    await openMethodologyFromOverflow();
    expect(screen.queryByRole('button', { name: 'Six-step scene design' })).not.toBeInTheDocument();
  });

  it('picker start from panel entry sends the @skill message through the store action', async () => {
    const sendAgentMessage = vi.fn().mockResolvedValue(true);
    useAppStore.setState({ sendAgentMessage } as any);

    render(<AgentPanel />);
    await openMethodologyFromOverflow();
    // CR-2 刷新竞态：挂载刷新期 start 禁用——解禁后再点。
    const start = screen.getByRole('button', { name: 'Start' });
    await waitFor(() => expect(start).not.toBeDisabled());
    await userEvent.click(start);

    expect(sendAgentMessage).toHaveBeenCalledWith('@skill six-step-method');
  });
});

describe('listSkills typed 载荷（9.1 W1 CR-12 收紧）', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('api.listAgentSkills passes the typed array through verbatim (envelope fallback removed)', async () => {
    const payload = [
      skill({
        name: 'six-step-method',
        kind: 'methodology',
        source: 'bundled',
        appliesTo: '场景设计',
        produces: 'scene-design',
        capabilities: ['questioning'],
      }),
    ];
    const bridge = vi.fn().mockResolvedValue(payload);
    vi.stubGlobal('closureDesktop', { agent: { listAgentSkills: bridge } });

    // `const api = window.orisonDesktop` 在模块加载期捕获——重置注册表后动态 import，
    // 让新实例捕获 stub 后的桥（mirror 测试纪律：真实现产出真载荷再断言）。
    vi.resetModules();
    const { listAgentSkills } = await import('../src/shared/api/agent');

    const result = await listAgentSkills('I:/echo/project');

    expect(bridge).toHaveBeenCalledWith('I:/echo/project');
    expect(result).toEqual(payload);
    // 契约字段结构锚（typed 载荷全字段在位——kind/appliesTo/produces/source/capabilities）。
    expect(result[0].kind).toBe('methodology');
    expect(result[0].appliesTo).toBe('场景设计');
    expect(result[0].produces).toBe('scene-design');
    expect(result[0].source).toBe('bundled');
    expect(result[0].capabilities).toEqual(['questioning']);
  });

  it('CR-1：非数组形态（错误对象）降级空表——groupAgentSkills spread 防线收在 api 层', async () => {
    vi.stubGlobal('closureDesktop', {
      agent: { listAgentSkills: vi.fn().mockResolvedValue({ error: 'boom' }) },
    });
    vi.resetModules();
    const { listAgentSkills } = await import('../src/shared/api/agent');

    await expect(listAgentSkills('I:/echo/project')).resolves.toEqual([]);
  });

  it('CR-1：非数组形态（undefined）降级空表', async () => {
    vi.stubGlobal('closureDesktop', {
      agent: { listAgentSkills: vi.fn().mockResolvedValue(undefined) },
    });
    vi.resetModules();
    const { listAgentSkills } = await import('../src/shared/api/agent');

    await expect(listAgentSkills('I:/echo/project')).resolves.toEqual([]);
  });
});

describe('getMethodologyRecommendation 载荷（9.5 W3 typed 拉取）', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('成功载荷 verbatim 透传（fingerprint/items/generatedAt——无信封）', async () => {
    const payload = {
      fingerprint: 'fp-1',
      items: [{ name: 'four-causes-method', reason: '先立故事根基' }],
      generatedAt: 7,
    };
    const bridge = vi.fn().mockResolvedValue(payload);
    vi.stubGlobal('closureDesktop', { agent: { getMethodologyRecommendation: bridge } });
    // `const api = window.orisonDesktop` 模块加载期捕获——resetModules 后动态 import 捕获
    // stub 桥（mirror listAgentSkills 用例同款纪律）。
    vi.resetModules();
    const { getMethodologyRecommendation } = await import('../src/shared/api/agent');

    await expect(getMethodologyRecommendation('I:/echo/project')).resolves.toEqual(payload);
    expect(bridge).toHaveBeenCalledWith('I:/echo/project');
  });

  it('null（未判定过/判定降级——D6 UI 只暴露成功态）→ null 透传', async () => {
    vi.stubGlobal('closureDesktop', {
      agent: { getMethodologyRecommendation: vi.fn().mockResolvedValue(null) },
    });
    vi.resetModules();
    const { getMethodologyRecommendation } = await import('../src/shared/api/agent');

    await expect(getMethodologyRecommendation('I:/echo/project')).resolves.toBeNull();
  });

  it('契约外形态（items 非数组）降级 null——推荐位零占位而非崩（mirror CR-1 防线）', async () => {
    vi.stubGlobal('closureDesktop', {
      agent: {
        getMethodologyRecommendation: vi
          .fn()
          .mockResolvedValue({ fingerprint: 'fp', items: 'oops' }),
      },
    });
    vi.resetModules();
    const { getMethodologyRecommendation } = await import('../src/shared/api/agent');

    await expect(getMethodologyRecommendation('I:/echo/project')).resolves.toBeNull();
  });

  it('契约外形态（undefined）降级 null', async () => {
    vi.stubGlobal('closureDesktop', {
      agent: { getMethodologyRecommendation: vi.fn().mockResolvedValue(undefined) },
    });
    vi.resetModules();
    const { getMethodologyRecommendation } = await import('../src/shared/api/agent');

    await expect(getMethodologyRecommendation('I:/echo/project')).resolves.toBeNull();
  });
});

describe('方法论选择面 i18n 键守卫', () => {
  for (const locale of ['zh-CN', 'en-US'] as const) {
    it(`${locale}：选择面新键族全有 label（非裸键名、非空）`, () => {
      for (const key of PICKER_I18N_KEYS) {
        const label = translate(locale, key);
        // 缺键回落裸键名（translate 的 fallback 契约）——等于键即漏登。
        expect(label, `${locale} 缺 ${key}`).not.toBe(key);
        expect(label.trim().length, `${locale} ${key} label 不得为空白`).toBeGreaterThan(0);
      }
    });
  }
});
