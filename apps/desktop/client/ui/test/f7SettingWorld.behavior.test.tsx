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
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorldOverview, WorldSubjectRow } from '@closure/shared-contracts';
import { SettingPage } from '../src/features/setting/SettingPage';
import { WorldStatePanel } from '../src/features/world-state/WorldStatePanel';
import { useAppStore } from '../src/shared/store/appStore';
import type { WorldViewState } from '../src/shared/store/worldStateSlice';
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
    expect(useAppStore.getState().settingView.selectedCardId).toBe('protagonist');

    // 返回列表：单面态关，选中保留（store 不清写——列表行高亮上下文在）。
    fireEvent.click(container.querySelector('[data-setting-back]')!);
    expect(isDetailOpen()).toBe(false);
    expect(useAppStore.getState().settingView.selectedCardId).toBe('protagonist');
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
    expect(useAppStore.getState().settingView.typeFilter).toBe('location');
    expect(useAppStore.getState().settingView.selectedCardId).toBe('school');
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

  it('cssLock：窄窗单面性质锁（容器查询挂 page 容器 + 返回钮宽屏隐藏 + 单列成对显隐）', () => {
    // jsdom 不支持容器查询（零布局）——性质按 toastLayerLock 谱锁 CSS 源面：
    // ① 容器查询挂在 .setting-page 之下（named inline-size container 先行）；② .setting-back 容器外隐藏；
    // ③ 单列 + 左右面显隐三规则与 is-detail-open 状态类成对；④ 阈值按内容宽（max-width）。
    const here = dirname(fileURLToPath(import.meta.url));
    const css = readFileSync(resolve(here, '../src/features/setting/setting.css'), 'utf8');
    expect(css).toMatch(/\.setting-page\s*\{[^}]*container:\s*setting-page\s*\/\s*inline-size/);
    expect(css).toMatch(/@container\s+setting-page\s*\(max-width:\s*720px\)/);
    const queryBlock = css.slice(css.indexOf('@container setting-page (max-width: 720px)'));
    expect(queryBlock).toMatch(
      /\.setting-layout\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/,
    );
    expect(queryBlock).toMatch(
      /\.setting-layout\.is-detail-open \.setting-left\s*\{[^}]*display:\s*none/,
    );
    expect(queryBlock).toMatch(
      /\.setting-layout:not\(\.is-detail-open\) \.setting-detail\s*\{[^}]*display:\s*none/,
    );
    // 容器查询块之外 .setting-back 恒 display:none（宽屏不可见——可供性不靠在场断言）。
    // W11a（design §16.1，PRD R13.8）：显隐两条规则必须是双类（0,2,0）——单类 .setting-back
    // 与 Fluent Button 的 Griffel 原子类同特异度且注入在后，display:none 被压成 inline-flex。
    const outside = css.slice(0, css.indexOf('@container setting-page (max-width: 720px)'));
    expect(outside).toMatch(/\.setting-detail \.setting-back\s*\{[^}]*display:\s*none/);
    expect(queryBlock).toMatch(/\.setting-detail \.setting-back\s*\{[^}]*display:\s*inline-flex/);
    // 单类显隐规则不得回潮（无前置祖先类的 `.setting-back {`）。
    expect(css).not.toMatch(/(^|[},]\s*)\.setting-back\s*\{/m);
    const tsx = readFileSync(resolve(here, '../src/features/setting/SettingPage.tsx'), 'utf8');
    expect(tsx).toMatch(/data-setting-back/);
    // 返回钮挂在 .setting-detail 之内（双类祖先前提成立）。
    const detailIdx = tsx.indexOf('className="setting-detail"');
    const backIdx = tsx.indexOf('className="setting-back"');
    expect(detailIdx).toBeGreaterThan(-1);
    expect(backIdx).toBeGreaterThan(detailIdx);
  });

  it('W11b cssLock：宿主内边距归零（只限设定页）+ 字段网格固定列数 + 组标题无 CSS 箭头字符 + 卡表单无字面 px 字号', () => {
    // jsdom 不加载样式表、无 :has / 容器查询——按源面锁性质（与上条同谱）。
    const here = dirname(fileURLToPath(import.meta.url));
    const css = readFileSync(resolve(here, '../src/features/setting/setting.css'), 'utf8');
    // ① 设定页自管外边距：宿主 32px 内边距只对直接承载本页的宿主归零（:has 限定）。
    expect(css).toMatch(
      /\.workspace-panel-content:has\(>\s*\.setting-page\)\s*\{[^}]*padding:\s*0/,
    );
    // ② 标签条（Fluent TabList 宿主）布局声明双类压过 Griffel。
    expect(css).toMatch(/\.setting-left \.setting-tabs\.setting-tabs\s*\{/);
    // 注释可能提到被禁的旧写法——只锁规则体。
    const form = readFileSync(
      resolve(here, '../src/features/setting/formCardForm.css'),
      'utf8',
    ).replace(/\/\*[\s\S]*?\*\//g, '');
    // ③ 字段网格：窄 1 列 / ≥560px 固定 2 列，不再 auto-fill 随宽度漂移列数。
    expect(form).not.toMatch(/auto-fill/);
    expect(form).toMatch(
      /@container card-form-body \(min-width: 560px\)\s*\{\s*\.card-form-fields\s*\{[^}]*repeat\(2,/,
    );
    // ④ 组折叠指示走 chevron 图标，不再用伪元素 ▸/▾ 字符。
    expect(form).not.toMatch(/content:\s*'\s*[▸▾]/);
    // ⑤ 字号走 token（无字面 px 字号，12px 地板 = --fontSizeBase200）。
    expect(form).not.toMatch(/font-size:\s*\d+px/);
    // ⑥ 卡头钉在详情滚动面顶部（sticky + z 阶梯 token）。
    expect(form).toMatch(
      /\.card-form-head\s*\{[^}]*position:\s*sticky[^}]*z-index:\s*var\(--z-sticky\)/,
    );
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

// ── [D-16] 世界面板：搜索无命中恢复 ──

describe('F7 世界面板恢复动作（§9 [D-14]/[D-16]）', () => {
  it('主体搜索无命中 → 清除搜索恢复列表（零 IPC）', () => {
    seedWorld();
    const { container } = render(<WorldStatePanel />);

    // W11d：主体搜索在「主体」分段（工具条分段切换；搜索作用于当前分段）。
    fireEvent.click(screen.getByRole('tab', { name: '主体' }));
    fireEvent.change(screen.getByPlaceholderText('搜索主体…'), {
      target: { value: '不存在的名字' },
    });
    // CR-8：无匹配文案插值当前搜索词（§9 表达当前范围），非泛化提示。
    expect(screen.getByText('没有匹配「不存在的名字」的主体')).toBeInTheDocument();
    expect(container.querySelector('[data-world-clear-search]')).not.toBeNull();

    fireEvent.click(container.querySelector('[data-world-clear-search]')!);
    expect(container.querySelector('[data-world-no-match]')).toBeNull();
    expect(container.querySelectorAll('.world-subject-row').length).toBeGreaterThan(0);
    // 恢复动作是纯本地：overview 桥零新增调用。
    expect(worldOverviewSpy).not.toHaveBeenCalled();
  });

  it('L3 轴全关过滤空 → 重置过滤：重开全轴 + 清路径钻取（零 IPC）', async () => {
    seedSubjectView({
      worldView: {
        ...DEFAULT_WORLD_VIEW,
        view: 'subject' as const,
        selectedSubjectId: 'character:shen-yan',
        axisOn: {
          physical: false,
          cognitive: false,
          emotional: false,
          relational: false,
          factional: false,
        },
        pathFilter: '/mood',
      },
    });
    render(<WorldStatePanel />);

    // 路径钻取 + 轴全关双过滤空 → 恢复动作在场。
    expect(await screen.findByText('当前轴过滤下没有可显示的变更。')).toBeInTheDocument();
    expect(screen.getByText('只看：')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '重置过滤' }));

    const view = useAppStore.getState().worldView;
    expect(view.pathFilter).toBeNull();
    expect(Object.values(view.axisOn).every(Boolean)).toBe(true);
    // 全轴恢复 → patch 行回场（/mood 行可见；W11d 路径人话化，原文在 data-world-patch-path）。
    await waitFor(() => {
      expect(document.querySelector('[data-world-patch-path="/mood"]')).not.toBeNull();
    });
    expect(worldOverviewSpy).not.toHaveBeenCalled();
  });

  it('L2 轴过滤空 → 重置过滤重开全轴（零 IPC）', () => {
    seedWorld({
      worldView: {
        ...DEFAULT_WORLD_VIEW,
        view: 'slice' as const,
        viewT: 1,
        axisOn: {
          physical: false,
          cognitive: false,
          emotional: false,
          relational: false,
          factional: false,
        },
      },
      worldSliceDetail: {
        anchor: OVERVIEW.anchors[0],
        groups: [{ subject: OVERVIEW.subjects[0], patches: SUBJECT_DETAIL.patches }],
      },
      worldSliceDetailT: 1,
    });
    render(<WorldStatePanel />);

    expect(screen.getByText('当前轴过滤下没有可显示的变更。')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '重置过滤' }));
    expect(Object.values(useAppStore.getState().worldView.axisOn).every(Boolean)).toBe(true);
    expect(worldOverviewSpy).not.toHaveBeenCalled();
  });
});

// ── [D-15] world→设定卡链接 ──

describe('F7 world→设定卡链接（[D-15]）', () => {
  it('sourceCardId 精确命中在库卡：可点 → setActivePage("setting") + selectSettingCard', async () => {
    seedSubjectView();
    render(<WorldStatePanel />);

    const link = await screen.findByRole('button', { name: '打开设定卡' });
    expect(link.getAttribute('data-world-open-setting-card')).toBe('protagonist');
    expect((link as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(link);
    expect(useAppStore.getState().activePage).toBe('setting');
    expect(useAppStore.getState().settingView.selectedCardId).toBe('protagonist');
  });

  it('sourceCardId 不在当前卡集（卡已删）：置灰 + 缺卡 tooltip，点击无效', async () => {
    seedSubjectView({
      worldView: {
        ...DEFAULT_WORLD_VIEW,
        view: 'subject' as const,
        selectedSubjectId: 'character:ghost-ref',
      },
      worldSubjectDetail: { patches: [] },
      worldSubjectDetailSubjectId: 'character:ghost-ref',
    });
    render(<WorldStatePanel />);

    const link = await screen.findByRole('button', { name: '打开设定卡' });
    expect(link.getAttribute('data-world-open-setting-card')).toBe('deleted-card');
    expect((link as HTMLButtonElement).disabled).toBe(true);
    // CR-6：缺卡原因升级为可见文本（title 单载键盘/读屏不可达；可用态冗余 title 已去除）。
    expect(screen.getByText('关联的设定卡已不存在')).toBeInTheDocument();
    expect(link.getAttribute('title')).toBeNull();

    fireEvent.click(link);
    expect(useAppStore.getState().activePage).not.toBe('setting');
  });

  it('无 sourceCardId 主体：不渲染入口（leave unlinked subjects in world history only）', async () => {
    seedSubjectView({
      worldView: {
        ...DEFAULT_WORLD_VIEW,
        view: 'subject' as const,
        selectedSubjectId: 'group:crew',
      },
      worldSubjectDetail: { patches: [] },
      worldSubjectDetailSubjectId: 'group:crew',
    });
    render(<WorldStatePanel />);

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
    render(<WorldStatePanel />);

    const link = await screen.findByRole('button', { name: '打开设定卡' });
    fireEvent.click(link);
    expect(useAppStore.getState().activePage).toBe('setting');
    expect(useAppStore.getState().settingDetailOpenPending).toBe(true);

    // 设定页挂载（窄窗单面下 detailOpenNarrow 是其组件局部态）——消费请求翻详情面。
    const setting = render(<SettingPage />);
    expect(
      setting.container.querySelector('.setting-layout')!.classList.contains('is-detail-open'),
    ).toBe(true);
    expect(useAppStore.getState().settingDetailOpenPending).toBe(false);

    // 消费即清：后续普通 remount（SideNav 切回设定页）不再误开详情面；选中卡保留在表单。
    setting.unmount();
    const again = render(<SettingPage />);
    expect(
      again.container.querySelector('.setting-layout')!.classList.contains('is-detail-open'),
    ).toBe(false);
    expect(again.container.querySelector('.card-form')).not.toBeNull();
  });
});
