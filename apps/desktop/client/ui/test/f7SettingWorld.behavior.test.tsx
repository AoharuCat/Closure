/**
 * F7（Fluent 2 设定与世界状态）行为测试——本片新增交互的回归谱（既有 settingPage 与
 * world 测试族之上的增量；设计依据 ui-optimization-proposal §7.10/§9 + review/slice-A.md）。
 *
 * 覆盖：
 * - [D-11] 窄窗单面上下文：选中卡 → 详情面开（is-detail-open）→ 返回列表钮 → 回列表面，
 *   全程选中/类型过滤不动（store 态零改写）；选中卡消失（删除流同路径）→ 自动回列表面。
 * - [D-11] cssLock：窄窗单面是容器查询（content width 口径非 viewport），jsdom 零布局
 *   测不出——按 toastLayerLock 谱对 setting.css 源面锁性质（容器查询在 page 容器、返回钮
 *   宽屏隐藏、单列切换与左右面显隐成对）。
 * - [D-10] 创作摘要先显示：summary 编辑器在长表单分区之前、base 组内不再重复——同字段
 *   恰好一次（getByLabelText 单命中）；blur 提交走既有 commitTextField 通道。
 * - [D-16] 设定页无匹配恢复：清除搜索与筛选（清组件态 search + store filter→all）。
 * - [D-16] 世界面板搜索无命中：清除搜索恢复主体列表（纯本地零 IPC）。
 * - [D-14] 世界面板轴过滤空：重置过滤（L3 = 重开全轴 + 清路径钻取，零 IPC）。
 * - [D-15] world→设定卡链接：sourceCardId 精确命中在库卡才可点（点击 setActivePage('setting')
 *   + selectSettingCard）；卡已删置灰 + 缺卡原因可见文本（CR-6）；无锚主体不渲染入口。
 * - CR-1 跨页详情请求：链接点击后设定页挂载即呈现详情面（requestSettingDetailOpen
 *   瞬态通道），消费即清（重挂载不复开）。
 * - CR-2 stale 选择：持久化 selectedCardId 失效视同未选——右列提示空态、不回落首行、
 *   不回写 store。
 *
 * 形态：真实 useAppStore 两步落种 + 真 i18n（zh-CN，settingPageCrud 谱）+ hand-made vi.fn
 * 桥（spec/ui/testing.md）。Fluent Menu 菜单项经 portal 挂 body——本文件不点菜单，无关。
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorldOverview, WorldSubjectRow } from '@closure/shared-contracts';
import { SettingPage } from '../src/features/setting/SettingPage';
import { WorldSandboxPage } from '../src/features/world-state/WorldSandboxPage';
import { useAppStore } from '../src/shared/store/appStore';
import { useSettingStore } from '../src/shared/store/settingStore';
import { useWorldStateStore, type WorldViewState } from '../src/shared/store/worldStateStore';
import type { AssetCard } from '@closure/shared-contracts';

// ── 设定页 fixtures（settingPage.test 谱的精简形）──

const CARD_A: AssetCard = {
  id: 'protagonist',
  type: 'character',
  name: '琉璃月',
  status: 'draft',
  tags: [],
  relationships: [],
  sourceRefs: [],
  summary: '远古地球「长兔耳族」最后幸存者',
  basics: { gender: '女' },
};

const CARD_B: AssetCard = {
  id: 'school',
  type: 'location',
  name: '星舰学园',
  status: 'active',
  tags: [],
  relationships: [],
  sourceRefs: [],
};

function seedSetting(cards: unknown, overrides: Record<string, unknown> = {}) {
  useAppStore.setState({
    currentProject: { projectId: 'p1', name: 'P1', path: '/proj-1', type: 'novel' },
    resolvedLocale: 'zh-CN',
  } as any);
  useAppStore.setState({
    creativeFields: { asset_cards: cards },
    fieldMetadata: {},
    settingView: { selectedCardId: null, tab: 'cards', typeFilter: 'all' },
    settingViewHydratedPath: '/proj-1',
    agentPanelOpen: false,
    mainView: 'page',
    ...overrides,
  } as any);
}

// ── 世界面板 fixtures（worldStatePanelL1/L2L3 谱的精简形）──
// CR-10：OVERVIEW/subjectRow 声明先于 worldOverviewSpy——原顺序靠箭头函数惰性调用
// 躲开 TDZ 前向引用，模块声明重排即炸；改为正常声明序。

function subjectRow(id: string, overrides: Partial<WorldSubjectRow> = {}): WorldSubjectRow {
  const [type, ...rest] = id.split(':');
  return {
    id,
    type,
    name: rest.join(':'),
    firstSeenStoryTime: 1,
    patchCount: 1,
    lastStoryTime: 1,
    axes: ['physical'],
    ...overrides,
  };
}

const OVERVIEW: WorldOverview = {
  subjects: [
    subjectRow('character:shen-yan', { name: '沈砚', sourceCardId: 'protagonist' }),
    subjectRow('character:ghost-ref', { name: '幽灵引用', sourceCardId: 'deleted-card' }),
    subjectRow('group:crew', { name: '船员', sourceCardId: undefined }),
  ],
  anchors: [
    {
      t: 1,
      label: '唤醒当日',
      subjectCount: 3,
      patchCount: 3,
      axisCounts: { physical: 3, cognitive: 0, emotional: 0, relational: 0, factional: 0 },
    },
  ],
  patchTotal: 3,
  latestT: 1,
};

const worldOverviewSpy = vi.fn(async (): Promise<WorldOverview> => OVERVIEW);

const SUBJECT_DETAIL = {
  patches: [
    {
      id: 'p1',
      sliceId: 'ep:1',
      subjectId: 'character:shen-yan',
      op: 'replace' as const,
      source: 'derived' as const,
      path: '/mood',
      storyTime: 1,
      axis: 'emotional' as const,
      value: '警觉不安',
    },
  ],
};

const DEFAULT_WORLD_VIEW: WorldViewState = {
  view: 'overview',
  viewT: null,
  selectedSubjectId: null,
  asOfT: null,
  pathFilter: null,
  axisOn: { physical: true, cognitive: true, emotional: true, relational: true, factional: true },
  segment: 'time',
  collapsedSubjectTypes: [],
};

function seedWorld(overrides: Record<string, unknown> = {}) {
  useAppStore.setState({
    currentProject: { projectId: 'p1', name: 'P1', path: '/proj-1', type: 'novel' },
    resolvedLocale: 'zh-CN',
  } as any);
  useAppStore.setState({
    creativeFields: { asset_cards: [CARD_A, CARD_B] },
    novelChapters: [],
    worldView: { ...DEFAULT_WORLD_VIEW, axisOn: { ...DEFAULT_WORLD_VIEW.axisOn } },
    worldViewHydratedPath: '/proj-1',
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

function installWorldBridge() {
  (window as any).closureDesktop = {
    world: {
      worldOverview: worldOverviewSpy,
      worldSliceDetail: vi.fn(async () => ({ anchor: {}, groups: [] })),
      worldSubjectDetail: vi.fn(async () => SUBJECT_DETAIL),
      onWorldChanged: vi.fn(() => () => {}),
    },
  };
}

function seedSubjectView(overrides: Record<string, unknown> = {}) {
  seedWorld({
    worldView: {
      ...DEFAULT_WORLD_VIEW,
      view: 'subject',
      selectedSubjectId: 'character:shen-yan',
      axisOn: { ...DEFAULT_WORLD_VIEW.axisOn },
    },
    worldSubjectDetail: SUBJECT_DETAIL,
    worldSubjectDetailSubjectId: 'character:shen-yan',
    ...overrides,
  });
}

beforeEach(() => {
  worldOverviewSpy.mockClear();
  worldOverviewSpy.mockImplementation(async () => OVERVIEW);
  localStorage.clear();
  installWorldBridge();
});

afterEach(() => {
  cleanup();
  useAppStore.setState({
    activePage: 'overview',
    mainView: 'page',
    agentPanelOpen: false,
    currentProject: null,
    creativeFields: {},
    fieldMetadata: {},
    settingView: { selectedCardId: null, tab: 'cards', typeFilter: 'all' },
    settingViewHydratedPath: null,
    settingDetailOpenPending: false,
    worldView: { ...DEFAULT_WORLD_VIEW, axisOn: { ...DEFAULT_WORLD_VIEW.axisOn } },
    worldViewHydratedPath: null,
    worldOverview: null,
    worldOverviewLoading: false,
    worldOverviewError: null,
    openFiles: [],
    activeFilePath: null,
  } as any);
  delete (window as any).closureDesktop;
});

// ── [D-11] 窄窗单面上下文 ──

describe('F7 窄窗单面上下文（AC3 [D-11]）', () => {
  it('选中卡 → 详情面开；返回列表 → 回列表面；选中/过滤全程不动', () => {
    seedSetting([CARD_A, CARD_B]);
    const { container } = render(<SettingPage />);

    const layout = () => container.querySelector('.setting-layout')!;
    const isDetailOpen = () => layout().classList.contains('is-detail-open');

    // 初态：未选（右列提示空态），单面态关。
    expect(isDetailOpen()).toBe(false);
    expect(layout().getAttribute('data-detail-open')).toBeNull();
    expect(container.querySelector('.setting-selecthint')).not.toBeNull();

    // 选中 → 详情面开（jsdom 零布局：单列切换属容器查询，cssLock 面另测；这里锁状态机）。
    fireEvent.click(container.querySelector('[data-setting-card-id="protagonist"]')!);
    expect(isDetailOpen()).toBe(true);
    expect(layout().getAttribute('data-detail-open')).toBe('true');
    expect(useSettingStore.getState().settingView.selectedCardId).toBe('protagonist');

    // 返回列表：单面态关，选中保留（store 不清写——列表行高亮上下文在）。
    fireEvent.click(container.querySelector('[data-setting-back]')!);
    expect(isDetailOpen()).toBe(false);
    expect(useSettingStore.getState().settingView.selectedCardId).toBe('protagonist');
    expect(
      container
        .querySelector('[data-setting-card-id="protagonist"]')
        ?.classList.contains('is-selected'),
    ).toBe(true);

    // 再进详情：过滤先改 → 返回后过滤同样不动。
    fireEvent.click(container.querySelector('[data-setting-filter="location"]')!);
    fireEvent.click(container.querySelector('[data-setting-card-id="school"]')!);
    expect(isDetailOpen()).toBe(true);
    fireEvent.click(container.querySelector('[data-setting-back]')!);
    expect(useSettingStore.getState().settingView.typeFilter).toBe('location');
    expect(useSettingStore.getState().settingView.selectedCardId).toBe('school');
  });

  it('选中卡消失（删除流同路径：store 显式清写 null）→ 自动回列表面', () => {
    seedSetting([CARD_A], {
      settingView: { selectedCardId: 'protagonist', tab: 'cards', typeFilter: 'all' },
    });
    const { container } = render(<SettingPage />);

    // 持久化选中复活详情面态需一次点击（窄窗语义由用户点击驱动；CR-2 后失效 id 视同
    // 未选——详情面态不被派生复活）。
    fireEvent.click(container.querySelector('[data-setting-card-id="protagonist"]')!);
    expect(container.querySelector('.setting-layout')!.classList.contains('is-detail-open')).toBe(
      true,
    );

    // 卡被删（agent patch / 删除确认落盘后）：selectedCardId null → 效应回列表面。
    act(() => {
      useAppStore.setState({
        creativeFields: { asset_cards: [CARD_B] },
        settingView: { selectedCardId: null, tab: 'cards', typeFilter: 'all' },
      } as any);
    });
    expect(container.querySelector('.setting-layout')!.classList.contains('is-detail-open')).toBe(
      false,
    );
    expect(container.querySelector('.setting-selecthint')).not.toBeNull();
  });
});

// ── [D-10] 创作摘要先显示 ──

describe('F7 创作摘要先显示（§7.10 [D-10]）', () => {
  it('summary 编辑器在分区之前；base 组不再含摘要——同字段恰好一次；blur 落盘', () => {
    seedSetting([CARD_A]);
    const { container } = render(<SettingPage />);
    fireEvent.click(container.querySelector('[data-setting-card-id="protagonist"]')!);

    // 恰好一次：整页只有 lead 区一个「摘要」标签控件（base 组内的已上提过滤）。
    const lead = container.querySelector('[data-card-form-lead-summary]')!;
    expect(lead).not.toBeNull();
    const summaryInputs = screen.getAllByLabelText('摘要');
    expect(summaryInputs).toHaveLength(1);
    expect(lead.contains(summaryInputs[0])).toBe(true);

    // 位置：lead 在主显组（性格）按钮之前。
    const personality = screen.getByRole('button', { name: '性格' });
    expect(
      (lead.compareDocumentPosition(personality) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
    ).toBe(true);

    // base 组（卡面信息）展开后无「摘要」行（其余 base 字段照旧）。
    fireEvent.click(screen.getByRole('button', { name: '卡面信息' }));
    expect(
      within(
        container
          .querySelector('[data-card-form-lead-summary]')!
          .closest('.card-form') as HTMLElement,
      ).getAllByLabelText('摘要'),
    ).toHaveLength(1);

    // blur 落盘走既有 commitTextField 通道（raw 直改 + 字段保真）。
    fireEvent.change(summaryInputs[0], { target: { value: '新的摘要' } });
    fireEvent.blur(summaryInputs[0]);
    const next = useAppStore.getState().creativeFields.asset_cards as AssetCard[];
    expect((next[0] as { summary?: string }).summary).toBe('新的摘要');
    expect(next[0].id).toBe('protagonist');
  });

  it('无 summary 的卡：lead 区仍渲染（空值编辑入口），不清空提交 = 删键语义保持', () => {
    seedSetting([CARD_B]);
    const { container } = render(<SettingPage />);
    fireEvent.click(container.querySelector('[data-setting-card-id="school"]')!);
    const lead = container.querySelector('[data-card-form-lead-summary]')!;
    const input = within(lead).getByLabelText('摘要') as HTMLTextAreaElement;
    expect(input.value).toBe('');
  });
});

// ── [D-16] 设定页无匹配恢复 ──

describe('F7 无匹配恢复（§9 [D-16]）', () => {
  it('过滤 + 搜索双无匹配 → 清除动作恢复列表（搜索词与类型过滤双清）', () => {
    seedSetting([CARD_A, CARD_B]);
    const { container } = render(<SettingPage />);

    fireEvent.click(container.querySelector('[data-setting-filter="location"]')!);
    fireEvent.change(screen.getByPlaceholderText('搜索卡名、摘要、标签…'), {
      target: { value: '不存在的词' },
    });
    expect(container.querySelector('[data-setting-no-match]')).not.toBeNull();

    fireEvent.click(container.querySelector('[data-setting-clear-filters]')!);
    expect(useAppStore.getState().settingView.typeFilter).toBe('all');
    expect((screen.getByPlaceholderText('搜索卡名、摘要、标签…') as HTMLInputElement).value).toBe(
      '',
    );
    expect(container.querySelector('[data-setting-no-match]')).toBeNull();
    expect(container.querySelectorAll('.setting-cardrow')).toHaveLength(2);
  });
});

// ── [D-15] world→设定卡链接（已迁至 WorldSandboxPage 变化记录 Tab）──

describe('F7 world→设定卡链接（[D-15]）', () => {
  it('sourceCardId 精确命中在库卡：可点 → setActivePage("setting") + selectSettingCard', async () => {
    seedSubjectView();
    useWorldStateStore.setState({
      worldActiveTab: 'state',
      worldViewHydratedPath: '/proj-1',
      worldView: {
        ...useWorldStateStore.getState().worldView,
        segment: 'subject',
        selectedSubjectId: 'character:shen-yan',
      },
      worldOverview: OVERVIEW,
      worldOverviewProjectId: 'p1',
      worldOverviewLoading: false,
      worldSubjectDetail: SUBJECT_DETAIL,
      worldSubjectDetailSubjectId: 'character:shen-yan',
      worldSubjectDetailProjectId: 'p1',
    });
    render(<WorldSandboxPage />);

    const link = await screen.findByRole('button', { name: '打开设定卡' });
    expect(link.getAttribute('data-world-open-setting-card')).toBe('protagonist');
    expect((link as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(link);
    expect(useAppStore.getState().activePage).toBe('setting');
    expect(useSettingStore.getState().settingView.selectedCardId).toBe('protagonist');
  });

  it('无 sourceCardId 主体：不渲染入口（leave unlinked subjects in world history only）', async () => {
    seedSubjectView({
      worldActiveTab: 'state',
      worldView: {
        ...DEFAULT_WORLD_VIEW,
        view: 'subject' as const,
        segment: 'subject' as const,
        selectedSubjectId: 'group:crew',
      },
      worldSubjectDetail: { patches: [] },
      worldSubjectDetailSubjectId: 'group:crew',
    });
    render(<WorldSandboxPage />);

    await waitFor(() => {
      expect(useAppStore.getState().worldSubjectDetailSubjectId).toBe('group:crew');
    });
    expect(screen.queryByRole('button', { name: '打开设定卡' })).toBeNull();
  });
});

// ── CR 修复波（2026-09-28 三层 CR：CR-1 跨页详情请求 / CR-2 stale 选择语义）──

describe('F7 CR 修复波（CR-1 / CR-2）', () => {
  it('CR-2：stale selectedCardId（卡不在当前数据）视同未选——右列提示空态，不回落首行、不回写', () => {
    seedSetting([CARD_A, CARD_B], {
      settingView: { selectedCardId: 'ghost-card', tab: 'cards', typeFilter: 'all' },
    });
    const { container } = render(<SettingPage />);

    // 不把 rows[0] 冒充成选中：CardForm 不出场、右列未选提示、无行高亮。
    expect(container.querySelector('.card-form')).toBeNull();
    expect(container.querySelector('.setting-selecthint')).not.toBeNull();
    expect(container.querySelectorAll('.setting-cardrow.is-selected')).toHaveLength(0);
    // store 不回写——用户重新点击才落新选中。
    expect(useAppStore.getState().settingView.selectedCardId).toBe('ghost-card');
  });

  it('CR-1：world→设定卡链接点击后，设定页挂载即呈现详情面；请求消费即清（重挂载不复开）', async () => {
    seedSubjectView();
    useWorldStateStore.setState({
      worldActiveTab: 'state',
      worldViewHydratedPath: '/proj-1',
      worldView: {
        ...useWorldStateStore.getState().worldView,
        segment: 'subject',
        selectedSubjectId: 'character:shen-yan',
      },
      worldOverview: OVERVIEW,
      worldOverviewProjectId: 'p1',
      worldOverviewLoading: false,
      worldSubjectDetail: SUBJECT_DETAIL,
      worldSubjectDetailSubjectId: 'character:shen-yan',
      worldSubjectDetailProjectId: 'p1',
    });
    render(<WorldSandboxPage />);

    const link = await screen.findByRole('button', { name: '打开设定卡' });
    fireEvent.click(link);
    expect(useAppStore.getState().activePage).toBe('setting');
    expect(useSettingStore.getState().settingDetailOpenPending).toBe(true);

    // 设定页挂载（窄窗单面下 detailOpenNarrow 是其组件局部态）——消费请求翻详情面。
    const setting = render(<SettingPage />);
    expect(
      setting.container.querySelector('.setting-layout')!.classList.contains('is-detail-open'),
    ).toBe(true);
    expect(useSettingStore.getState().settingDetailOpenPending).toBe(false);

    // 消费即清：后续普通 remount（SideNav 切回设定页）不再误开详情面；选中卡保留在表单。
    setting.unmount();
    const again = render(<SettingPage />);
    expect(
      again.container.querySelector('.setting-layout')!.classList.contains('is-detail-open'),
    ).toBe(false);
    expect(again.container.querySelector('.card-form')).not.toBeNull();
  });
});
