/**
 * WorldStatePanel L1 总览渲染测试（dogfood R2 #92，task 08-29-world-state-panel S4；W11d
 * 分段重设计 task 09-29 design §16.7）。
 *
 * 覆盖：工具条分段「时点 / 主体」（切换 / 持久化 / 方向键）、「时点」分段（脊柱降序 / 行内容
 * 人话化 / 轴点 / 活跃主体条 / 时点搜索）、「主体」分段（type 分组 / 组内活跃排序 / 分组收起
 * 持久化 / 搜索即时过滤 / 返回后选中态）、**本地过滤零 IPC**（交互质量不变式）、三态（加载
 * 骨架/空态/错误重试/刷新失败细条）、提取中细条、导航动作落 store、zh/en i18n 齐平。
 *
 * 形态照 spec/ui/testing.md：真实 useAppStore + seed state（LintPanel 谱）+
 * 文件级 mock 桥（hand-made vi.fn，beforeEach mockClear——vitest 4 单 spy 纪律）。
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorldOverview, WorldSubjectRow } from '@closure/shared-contracts';
import { WorldStatePanel } from '../src/features/world-state/WorldStatePanel';
import { useAppStore } from '../src/shared/store/appStore';
import type { WorldViewState } from '../src/shared/store/worldStateSlice';

// ── 文件级单 mock 桥（零 spyOn——挂自建 vi.fn；beforeEach 清计数）──
const worldOverviewSpy = vi.fn(async (): Promise<WorldOverview> => OVERVIEW);

function installBridge() {
  (window as any).closureDesktop = {
    world: {
      worldOverview: worldOverviewSpy,
      worldSliceDetail: vi.fn(async () => ({ anchor: {}, groups: [] })),
      worldSubjectDetail: vi.fn(async () => ({ patches: [] })),
      onWorldChanged: vi.fn(() => () => {}),
    },
  };
}

// ── fixtures ──

function subjectRow(id: string, overrides: Partial<WorldSubjectRow> = {}): WorldSubjectRow {
  const [type, ...rest] = id.split(':');
  return {
    id,
    type,
    name: rest.join(':'),
    firstSeenStoryTime: 1,
    patchCount: 2,
    lastStoryTime: 3,
    axes: ['physical'],
    ...overrides,
  };
}

const SUBJECTS: WorldSubjectRow[] = [
  subjectRow('character:shen-yan', {
    name: '沈砚',
    lastStoryTime: 3,
    axes: ['physical', 'cognitive', 'emotional'],
  }),
  subjectRow('character:miya', {
    name: '米娅',
    lastStoryTime: 3,
    axes: ['cognitive', 'emotional'],
  }),
  subjectRow('character:lao-wei', { name: '老魏', lastStoryTime: 1 }),
  subjectRow('group:archaeology-team', { name: '考古队', lastStoryTime: 2 }),
  subjectRow('item:cryo-pod-01', { name: '休眠舱', lastStoryTime: null, patchCount: 0, axes: [] }),
];

const OVERVIEW: WorldOverview = {
  subjects: SUBJECTS,
  anchors: [
    {
      t: 1,
      label: '唤醒当日',
      epRange: 'ep1-01..05',
      title: '荒野舱醒',
      subjectCount: 5,
      patchCount: 16,
      axisCounts: { physical: 7, cognitive: 6, emotional: 3, relational: 0, factional: 0 },
    },
    {
      t: 3,
      label: '入学首日',
      epRange: 'ep1-13..20',
      title: '陌生教室',
      subjectCount: 2,
      patchCount: 5,
      axisCounts: { physical: 2, cognitive: 2, emotional: 1, relational: 0, factional: 0 },
    },
  ],
  patchTotal: 21,
  latestT: 3,
};

const DEFAULT_VIEW: WorldViewState = {
  view: 'overview',
  viewT: null,
  selectedSubjectId: null,
  asOfT: null,
  pathFilter: null,
  axisOn: { physical: true, cognitive: true, emotional: true, relational: true, factional: true },
  segment: 'time',
  collapsedSubjectTypes: [],
};

function seedState(overrides: Record<string, unknown> = {}) {
  // 两步落种：先落 currentProject（null→path 触发 projectSubscription 的
  // runProjectResets——同步清项目态），再落面板数据。一步合落会被订阅 reset 把
  // worldOverview 等当场抹掉（本文件首测实录）。
  useAppStore.setState({
    currentProject: { projectId: 'p1', name: 'P1', path: '/proj-1', type: 'novel' },
    resolvedLocale: 'zh-CN',
  } as any);
  useAppStore.setState({
    worldView: { ...DEFAULT_VIEW, axisOn: { ...DEFAULT_VIEW.axisOn } },
    worldViewHydratedPath: '/proj-1', // 已水合——挂载 effect 不读 storage（隔离持久化面）
    worldOverview: OVERVIEW,
    worldOverviewLoading: false,
    worldOverviewError: null,
    worldSliceDetail: null,
    worldSliceDetailT: null,
    worldSliceDetailLoading: false,
    worldSliceDetailError: null,
    worldSubjectDetail: null,
    worldSubjectDetailSubjectId: null,
    worldSubjectDetailLoading: false,
    worldSubjectDetailError: null,
    ...overrides,
  } as any);
}

/** 主体列表行名列表（W11d：slug 只在提示里，名称 span 即全文）。 */
function pickerRowNames(container: HTMLElement): (string | null)[] {
  return [...container.querySelectorAll('.world-subject-name')].map(
    (el) => el.childNodes[0].textContent,
  );
}

/** W11d：切到「主体」分段（工具条分段切换）。 */
function openSubjectSegment() {
  fireEvent.click(screen.getByRole('tab', { name: '主体' }));
}

/** 时点脊柱的时点序（data-world-anchor-t，降序 = 现在在上）。 */
function anchorTs(container: HTMLElement): string[] {
  return [...container.querySelectorAll('[data-world-anchor-t]')].map(
    (el) => el.getAttribute('data-world-anchor-t')!,
  );
}

beforeEach(() => {
  worldOverviewSpy.mockClear();
  worldOverviewSpy.mockImplementation(async () => OVERVIEW);
  localStorage.clear();
  installBridge();
});

afterEach(() => {
  cleanup();
  delete (window as any).closureDesktop;
});

describe('L1 世界总览（「时点」分段）', () => {
  it('默认「时点」分段：脊柱降序渲染（现在在上）且行内容齐备（时点人话 / 锚点名 / 章范围 / 变更数 / 轴点 / 场景标题）', () => {
    seedState();
    const { container } = render(<WorldStatePanel />);

    expect(screen.getByRole('tab', { name: '时点' })).toHaveAttribute('aria-selected', 'true');
    expect(anchorTs(container)).toEqual(['3', '1']);

    const row = screen.getByText('入学首日').closest('button');
    expect(row).not.toBeNull();
    // W11d 人话化：「t=3」→「第 3 时点」，原始 t 不露出。
    expect(row!.textContent).toContain('第 3 时点');
    expect(row!.textContent).not.toContain('t=3');
    expect(row!.textContent).toContain('ep1-13..20');
    expect(row!.textContent).toContain('5 项变更');
    expect(row!.textContent).toContain('「陌生教室」');
    // 主体数 · 变更数全文经 Fluent Tooltip 承载（不再落原生 title）。
    expect(row!.getAttribute('title')).toBeNull();
    // 轴点分布：t=3 锚 physical/cognitive/emotional 三轴在场（relational/factional 计 0 不渲染）。
    const meta = row!.querySelector('.world-anchor-meta')!;
    expect(meta.querySelectorAll('.world-axis-dot').length).toBe(3);
    // 行 = PanelRow 形态（共享行样式 + 选中指示条由 data-selected 驱动）。
    expect(row!.classList.contains('closure-panel-row')).toBe(true);
  });

  it('点时点行 → 进入 L2 视图（view=slice + viewT 锚定）；返回后该行标记选中', () => {
    seedState({
      worldSliceDetail: { anchor: OVERVIEW.anchors[1], groups: [] },
      worldSliceDetailT: 3,
    });
    const { container } = render(<WorldStatePanel />);

    fireEvent.click(screen.getByText('入学首日').closest('button')!);

    expect(useAppStore.getState().worldView.view).toBe('slice');
    expect(useAppStore.getState().worldView.viewT).toBe(3);

    // 单一返回钮回到「时点」列表；上次进入的时点行带选中指示（data-selected）。
    fireEvent.click(screen.getByRole('button', { name: '返回' }));
    expect(useAppStore.getState().worldView.view).toBe('overview');
    const selected = container.querySelector('.world-anchor-row[data-selected="true"]');
    expect(selected?.textContent).toContain('入学首日');
  });

  it('新时点滑入动画：同项目出新时点标记一次性入场；跨项目切换清基线不误触（#106）', () => {
    seedState();
    const { container } = render(<WorldStatePanel />);

    // 同项目刷新出新时点 t=5 → 标记滑入（首挂不标、只对「运行中出现」的时点生效）。
    const ANCHOR_T5 = {
      t: 5,
      label: '夜航启程',
      epRange: 'ep1-21..26',
      title: '离港',
      subjectCount: 2,
      patchCount: 4,
      axisCounts: { physical: 2, cognitive: 1, emotional: 1, relational: 0, factional: 0 },
    };
    act(() => {
      useAppStore.setState({
        worldOverview: { ...OVERVIEW, anchors: [...OVERVIEW.anchors, ANCHOR_T5], latestT: 5 },
      } as any);
    });
    // W11d：入场类名改 closure- 前缀（受「动画效果」开关的减少动态总闸覆盖）。
    const fresh = container.querySelector('.world-anchor.closure-world-fresh');
    expect(fresh).not.toBeNull();
    expect(fresh!.getAttribute('data-world-anchor-t')).toBe('5');

    // 切项目（reset 清 overview → 新项目 overview 落地）：基线已清，新项目锚点全按首装
    // 处理，不标 fresh（旧项目 t 集不得把新项目锚点判成「新」）。
    act(() => {
      useAppStore.setState({
        currentProject: { projectId: 'p2', name: 'P2', path: '/proj-2', type: 'novel' },
      } as any);
    });
    act(() => {
      useAppStore.setState({
        worldOverview: { ...OVERVIEW, anchors: [ANCHOR_T5, ...OVERVIEW.anchors], latestT: 5 },
      } as any);
    });
    expect(container.querySelector('.world-anchor.closure-world-fresh')).toBeNull();
  });

  it('活跃主体条：最近时点窗口内的主体成 chips，点击直达 L3', () => {
    seedState();
    render(<WorldStatePanel />);

    // latestT=3：沈砚/米娅（last=3）在窗口内；老魏（last=1）、休眠舱（null）不在。
    expect(screen.getByRole('button', { name: '沈砚' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '米娅' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '老魏' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '米娅' }));

    expect(useAppStore.getState().worldView.view).toBe('subject');
    expect(useAppStore.getState().worldView.selectedSubjectId).toBe('character:miya');
  });

  it('搜索作用于「时点」分段：按锚点名 / 场景标题 / 时点数字过滤，无命中可清除——纯本地零 IPC', () => {
    seedState();
    const { container } = render(<WorldStatePanel />);

    const input = screen.getByPlaceholderText('搜索时点…');
    fireEvent.change(input, { target: { value: '荒野' } }); // 场景标题命中 t=1
    expect(anchorTs(container)).toEqual(['1']);
    // 搜索时活跃主体条让位（不与时点结果混排）。
    expect(screen.queryByText('最近在场 / 活跃')).toBeNull();

    fireEvent.change(input, { target: { value: '3' } }); // 时点数字命中 t=3
    expect(anchorTs(container)).toEqual(['3']);

    fireEvent.change(input, { target: { value: '不存在' } });
    expect(screen.getByText('没有匹配「不存在」的时点')).toBeInTheDocument();
    fireEvent.click(container.querySelector('[data-world-clear-search]')!);
    expect(anchorTs(container)).toEqual(['3', '1']);
    expect(worldOverviewSpy).not.toHaveBeenCalled();
  });
});

describe('「主体」分段（全高分组主体列表）', () => {
  it('切分段：Fluent TabList size="small" 选中态 + 分段写入视图态（持久化）；方向键与 Home/End 漫游切换', () => {
    seedState();
    const { container } = render(<WorldStatePanel />);

    const tablist = screen.getByRole('tablist', { name: '世界视图' });
    expect(tablist.classList.contains('fui-TabList')).toBe(true);

    openSubjectSegment();
    expect(useAppStore.getState().worldView.segment).toBe('subject');
    expect(screen.getByRole('tab', { name: '主体' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByPlaceholderText('搜索主体…')).toBeInTheDocument();

    fireEvent.keyDown(screen.getByRole('tab', { name: '主体' }), { key: 'ArrowLeft' });
    expect(useAppStore.getState().worldView.segment).toBe('time');
    expect(screen.getByRole('tab', { name: '时点' })).toHaveFocus();

    fireEvent.keyDown(screen.getByRole('tab', { name: '时点' }), { key: 'End' });
    expect(useAppStore.getState().worldView.segment).toBe('subject');
    expect(screen.getByRole('tab', { name: '主体' })).toHaveFocus();
    expect(container.querySelector('.world-segments')).toBe(tablist);
  });

  it('type 分组 + 组内 lastStoryTime 降序（登记未写沉底）+ 行内容（名 / 最后时点；标识只在 Fluent Tooltip 提示）', () => {
    vi.useFakeTimers();
    try {
      seedState();
      const { container } = render(<WorldStatePanel />);
      openSubjectSegment();

      // 分组头：角色 3 / 群体 1 / 实体 / 物 1（开放 type 的已知展示名）。
      expect(screen.getByText('角色')).toBeInTheDocument();
      expect(screen.getByText('群体')).toBeInTheDocument();
      expect(screen.getByText('实体 / 物')).toBeInTheDocument();

      // 角色组内排序：沈砚(3)=米娅(3) 在前（数据序稳定）、老魏(1) 随后；休眠舱(null) 在 item 组。
      const names = pickerRowNames(container);
      expect(names.indexOf('老魏')).toBeGreaterThan(names.indexOf('沈砚'));
      expect(names).toContain('休眠舱');

      // 行内容：最后时点人话 / 登记未写；slug 不可见，只在 Fluent Tooltip 提示里（无裸 title）。
      expect(container.textContent).toContain('第 1 时点');
      expect(container.textContent).toContain('登记未写');
      expect(container.textContent).not.toContain('shen-yan');
      const shenRow = [...container.querySelectorAll('.world-subject-row')].find((el) =>
        el.textContent?.includes('沈砚'),
      ) as HTMLElement;
      expect(shenRow.getAttribute('title')).toBeNull();
      act(() => {
        fireEvent.focus(shenRow);
        vi.advanceTimersByTime(450);
      });
      const tip = screen.getByRole('tooltip');
      expect(tip.textContent).toContain('character:shen-yan');
      expect(tip.textContent).toContain('最后变化：第 3 时点');
    } finally {
      vi.useRealTimers();
    }
  });

  it('分组收起：组头点击收起该组（行不渲染）+ 收起态写入视图态持久化', () => {
    seedState();
    const { container } = render(<WorldStatePanel />);
    openSubjectSegment();

    const head = screen.getByText('角色').closest('button')!;
    expect(head).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(head);
    expect(head).toHaveAttribute('aria-expanded', 'false');
    expect(pickerRowNames(container)).not.toContain('沈砚');
    expect(useAppStore.getState().worldView.collapsedSubjectTypes).toEqual(['character']);
  });

  it('未登记主体（entity 哨兵行）分组文案——去「哨兵」黑话（#19）', () => {
    const entityRow = subjectRow('entity:orphan-ref', {
      name: 'orphan-ref',
      lastStoryTime: null,
      patchCount: 0,
      axes: [],
    });
    seedState({ worldOverview: { ...OVERVIEW, subjects: [...SUBJECTS, entityRow] } });
    const { container } = render(<WorldStatePanel />);
    openSubjectSegment();

    expect(screen.getByText('未登记主体')).toBeInTheDocument();
    expect(container.textContent).toContain('orphan-ref');
    expect(container.textContent).not.toContain('哨兵');
  });

  it('搜索即时过滤主体（名/id 命中）——纯本地零 IPC；搜索词按分段各自保留', () => {
    seedState();
    const { container } = render(<WorldStatePanel />);
    openSubjectSegment();

    expect(worldOverviewSpy).not.toHaveBeenCalled(); // seeded 数据，挂载不拉
    fireEvent.change(screen.getByPlaceholderText('搜索主体…'), { target: { value: '米娅' } });
    expect(pickerRowNames(container)).toEqual(['米娅']);

    // id 命中：搜 slug 也能找到（name 不同路径）。
    fireEvent.change(screen.getByPlaceholderText('搜索主体…'), { target: { value: 'cryo' } });
    expect(pickerRowNames(container)).toEqual(['休眠舱']);

    // 切回「时点」：主体搜索词不污染时点搜索框。
    fireEvent.click(screen.getByRole('tab', { name: '时点' }));
    expect((screen.getByPlaceholderText('搜索时点…') as HTMLInputElement).value).toBe('');
    expect(worldOverviewSpy).not.toHaveBeenCalled();
  });

  it('搜索无命中显示无匹配文案（CR-8：插值当前搜索词回显范围）', () => {
    seedState();
    render(<WorldStatePanel />);
    openSubjectSegment();

    fireEvent.change(screen.getByPlaceholderText('搜索主体…'), {
      target: { value: '不存在的名字' },
    });

    expect(screen.getByText('没有匹配「不存在的名字」的主体')).toBeInTheDocument();
  });

  it('点主体行 → 直达 L3（头部 = 返回 + 主体名）；返回落回「主体」分段且行标记选中', () => {
    seedState();
    const { container } = render(<WorldStatePanel />);
    openSubjectSegment();

    const row = [...container.querySelectorAll('.world-subject-row')].find((btn) =>
      btn.textContent?.includes('考古队'),
    )!;
    fireEvent.click(row);

    expect(useAppStore.getState().worldView.view).toBe('subject');
    expect(useAppStore.getState().worldView.selectedSubjectId).toBe('group:archaeology-team');
    // L3 头部：单一返回钮 + 当前位置（主体名；原始标识经 Fluent Tooltip 承载，无裸 title）。
    const location = container.querySelector('.world-location')!;
    expect(location.textContent).toBe('考古队');
    expect(location.getAttribute('title')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '返回' }));
    expect(useAppStore.getState().worldView.view).toBe('overview');
    expect(screen.getByRole('tab', { name: '主体' })).toHaveAttribute('aria-selected', 'true');
    const selected = container.querySelector(
      '.world-subject-row[data-selected="true"] .world-subject-name',
    );
    expect(selected?.textContent).toContain('考古队');
  });
});

describe('三态 + 提取中信号', () => {
  it('加载态：overview 未装且 loading → 骨架 status 块', () => {
    seedState({ worldOverview: null, worldOverviewLoading: true });
    render(<WorldStatePanel />);

    expect(screen.getByRole('status', { name: '加载世界状态…' })).toBeInTheDocument();
  });

  it('空态：latestT=null（空库判定键在契约）→「时点」空态；「主体」分段仍列出登记主体', () => {
    seedState({
      worldOverview: {
        ...OVERVIEW,
        anchors: [],
        patchTotal: 0,
        latestT: null,
        subjects: [SUBJECTS[4]],
      },
    });
    render(<WorldStatePanel />);

    expect(screen.getByText('尚未从正文提取世界状态')).toBeInTheDocument();
    expect(screen.queryByText('入学首日')).toBeNull();
    // 主体身份仍在（reset 保身份形态）——「主体」分段照常渲染登记未写主体。
    openSubjectSegment();
    expect(screen.getByText('休眠舱')).toBeInTheDocument();
  });

  it('「主体」分段零主体：单一空态（不叠「无匹配」），空库隐藏全 0 副标题', () => {
    seedState({
      worldOverview: { ...OVERVIEW, anchors: [], patchTotal: 0, latestT: null, subjects: [] },
    });
    const { container } = render(<WorldStatePanel />);
    expect(container.textContent).not.toContain('0 个主体');
    openSubjectSegment();

    expect(screen.getByText('还没有任何主体')).toBeInTheDocument();
    expect(container.querySelector('[data-world-no-match]')).toBeNull();
  });

  it('错误态：展示错误 + 重试钮，重试触发重拉并落地数据', async () => {
    // 挂载即拉的首次请求 reject（catch 落错误态）；重试走第二次调用（成功）。
    worldOverviewSpy
      .mockRejectedValueOnce(new Error('auto fail'))
      .mockImplementation(async () => OVERVIEW);
    seedState({ worldOverview: null });
    render(<WorldStatePanel />);

    expect(await screen.findByText('世界状态加载失败')).toBeInTheDocument();
    expect(screen.getByText('auto fail')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '重试' }));

    await waitFor(() => {
      expect(worldOverviewSpy).toHaveBeenCalledTimes(2);
      expect(worldOverviewSpy).toHaveBeenLastCalledWith({ projectId: 'p1' });
      expect(useAppStore.getState().worldOverview).not.toBeNull();
    });
    expect(screen.getByText('入学首日')).toBeInTheDocument();
  });

  it('有旧数据时刷新失败：不遮数据，列表上方出紧凑错误条 + 重试', () => {
    seedState({ worldOverviewError: '刷新失败' });
    const { container } = render(<WorldStatePanel />);

    expect(screen.getByText('入学首日')).toBeInTheDocument();
    expect(container.querySelector('.world-error-strip')?.textContent).toContain('刷新失败');
  });

  it('extracting 信号 → 「世界提取中…」细条可见（由共享 StatusIndicator running 承载）', () => {
    seedState({ worldOverview: { ...OVERVIEW, extracting: true } });
    const { container } = render(<WorldStatePanel />);

    expect(screen.getByText('世界提取中…')).toBeInTheDocument();
    expect(
      container.querySelector('.world-live-bar .closure-status-indicator[data-status="running"]'),
    ).not.toBeNull();
  });

  it('手动刷新钮 → 强制重拉 overview（force 通路兜底）', async () => {
    seedState();
    render(<WorldStatePanel />);

    fireEvent.click(screen.getByRole('button', { name: '刷新' }));

    await waitFor(() => expect(worldOverviewSpy).toHaveBeenCalledTimes(1));
  });
});

describe('i18n 齐平（zh/en）', () => {
  it('en locale 下同一面板渲染英文文案', () => {
    seedState({ resolvedLocale: 'en-US' });
    render(<WorldStatePanel />);

    expect(screen.getByText('World State')).toBeInTheDocument();
    expect(screen.getByText('Recently present / active')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('Search moments…')).toBeInTheDocument();
    expect(screen.getByText('Moment 3')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Subjects' }));
    expect(screen.getByPlaceholderText('Search subjects…')).toBeInTheDocument();
  });

  it('zh 文案零英文术语露出（标题/计数/时点/主体措辞）', () => {
    seedState();
    const { container } = render(<WorldStatePanel />);

    expect(screen.getByText('世界状态')).toBeInTheDocument();
    expect(screen.getByText('5 个主体 · 21 项变更 · 2 个时点')).toBeInTheDocument();
    expect(screen.getByText('最近在场 / 活跃')).toBeInTheDocument();
    // 原始故事时间不露出（人话「第 N 时点」）。
    expect(container.textContent).not.toMatch(/t=\d/);
  });

  it('停靠态仅首次放宽至 340px；浮层态不扩宽，且用户手动缩窄后经浮层往返不被重置回 340px', () => {
    seedState({ activeSidebarPanel: 'world', projectTreeWidth: 220 });

    // Overlay mount must not leak width into persisted docked projectTreeWidth
    const overlay = render(<WorldStatePanel docked={false} />);
    expect(useAppStore.getState().projectTreeWidth).toBe(220);
    overlay.unmount();

    // First docked presentation widens narrow default 220 -> 340
    const { rerender } = render(<WorldStatePanel docked={true} />);
    expect(useAppStore.getState().projectTreeWidth).toBe(340);

    // User manually resizes docked panel narrower (<320), switches to overlay, then returns docked
    act(() => {
      useAppStore.getState().setProjectTreeWidth(260);
    });
    rerender(<WorldStatePanel docked={false} />);
    rerender(<WorldStatePanel docked={true} />);
    expect(useAppStore.getState().projectTreeWidth).toBe(260);
  });
});
