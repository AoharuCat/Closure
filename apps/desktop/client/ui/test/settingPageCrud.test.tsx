/**
 * 「设定」页 B 波集成测试（task 08-30-asset-cards-visualization）。
 *
 * 覆盖（dispatch B1-B9）：
 * - **onSave 落盘契约**：CardForm 编辑 → updateField('asset_cards') 收到 raw 直改数组——
 *   目标卡替换、垃圾元素（null/数字）**原样保留**（守卫产物写回会静默删盘上垃圾——
 *   formCardOps CRUD 投影契约的正测）；
 * - 新建（工具栏 8 类菜单 → 骨架卡 append + 选中）；
 * - 删除（全局确认框：取消不删、确认删 + selectedCardId 显式清写 null → 右列空态）；
 * - locked 三态（横幅/只读/禁建；解锁走既有 toggleFieldLock IPC 调用面）；
 * - 文档点击开文件 tab（readFile + openFile 既有通道）；
 * - 总览跳转（人物/地点统计块可点 → setActivePage('setting') + 类型过滤预选）；
 * - 标签中文化冒烟：真 i18n（本文件**不 mock** useI18n，resolvedLocale 钉 zh-CN）——
 *   表单/徽标渲染中文人话非键名（AC7）。
 *
 * mock 形态照 spec/ui/testing.md：真实 useAppStore + 两步落种（先 currentProject 触发
 * projectSubscription reset、后落数据——worldStatePanelL1 谱）+ data-* 测试锚。git API
 * mock 仅为 OverviewPage 渲染（overviewMetaPersistence 谱）。
 */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/shared/api/git', () => ({
  gitIsRepo: vi.fn(async () => false),
  gitLog: vi.fn(async () => []),
  gitCreateNode: vi.fn(async () => undefined),
  gitStatusCount: vi.fn(async () => 0),
}));

import { SettingPage } from '../src/features/setting/SettingPage';
import { OverviewPage } from '../src/features/overview/OverviewPage';
import { useAppStore } from '../src/shared/store/appStore';
import { useConfirmStore } from '../src/shared/store/confirmStore';
import { useToastStore } from '../src/shared/store/toastStore';

const PROTAGONIST = {
  id: 'protagonist',
  type: 'character',
  name: '琉璃月',
  status: 'draft',
  summary: '远古地球「长兔耳族」最后幸存者',
  secrets: { surface: '普通转学生', truth: '全星际最稀有的远古长兔耳族最后幸存者' },
  basics: { gender: '女' },
  personality: { coreTraits: ['警觉', '独立'], surface: '冷淡寡言的转学生' },
  tags: [],
};
const HEROINE = {
  id: 'heroine-two',
  type: 'character',
  name: '铃鹿雪',
  status: 'draft',
  summary: '同桌',
  tags: [],
};

const DEFAULT_VIEW = {
  selectedCardId: null as string | null,
  tab: 'cards' as const,
  typeFilter: 'all' as const,
};

function seedState(cards: unknown, overrides: Record<string, unknown> = {}) {
  useAppStore.setState({
    currentProject: { projectId: 'p1', name: 'P1', path: '/proj-1', type: 'novel' },
    resolvedLocale: 'zh-CN', // 真 i18n 中文渲染（AC7 冒烟）
    activePage: 'overview',
    mainView: 'page',
    agentPanelOpen: false,
  } as any);
  useAppStore.setState({
    creativeFields: { asset_cards: cards },
    fieldMetadata: {},
    novelChapters: [],
    projectWordCount: 0,
    openFiles: [],
    settingView: { ...DEFAULT_VIEW, ...((overrides.settingView as object) ?? {}) },
    settingViewHydratedPath: '/proj-1',
    ...Object.fromEntries(Object.entries(overrides).filter(([k]) => k !== 'settingView')),
  } as any);
}

beforeEach(() => {
  localStorage.clear();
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
    settingView: { ...DEFAULT_VIEW },
    settingViewHydratedPath: null,
    openFiles: [],
    activeFilePath: null,
  } as any);
  useConfirmStore.getState().resolveConfirm(false); // 挂起确认兜底清态
  delete (window as any).closureDesktop;
});

describe('onSave 落盘契约（B1 + dispatch 契约 2：垃圾元素保留）', () => {
  it('表单编辑 → updateField 收到 raw 直改数组：目标卡替换、垃圾/兄弟卡原样保留', () => {
    const cards = [PROTAGONIST, HEROINE, null, 42];
    seedState(cards);
    const { container } = render(<SettingPage />);

    // 选中 protagonist → 卡头 name（名称）改值 blur。
    fireEvent.click(container.querySelector('[data-setting-card-id="protagonist"]')!);
    const nameInput = container.querySelector('.card-form-name') as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: '琉璃月（真名）' } });
    fireEvent.blur(nameInput);

    const next = useAppStore.getState().creativeFields.asset_cards as unknown[];
    expect(next).toHaveLength(4);
    expect((next[0] as { name: string }).name).toBe('琉璃月（真名）');
    expect((next[0] as { id: string }).id).toBe('protagonist');
    // 🔑 垃圾元素保留（raw 直改——守卫产物写回会静默删除盘上垃圾）。
    expect(next[2]).toBeNull();
    expect(next[3]).toBe(42);
    // 兄弟卡不动（引用原对象）。
    expect(next[1]).toBe(HEROINE);
  });

  it('CR P17：卡名清空/纯空白 blur —— 回显旧名，不落盘不改头显', () => {
    seedState([PROTAGONIST]);
    const { container } = render(<SettingPage />);
    fireEvent.click(container.querySelector('[data-setting-card-id="protagonist"]')!);
    const nameInput = container.querySelector('.card-form-name') as HTMLInputElement;

    fireEvent.change(nameInput, { target: { value: '' } });
    fireEvent.blur(nameInput);
    expect(nameInput.value).toBe('琉璃月'); // 回显旧值
    expect(
      (useAppStore.getState().creativeFields.asset_cards as Array<{ name: string }>)[0].name,
    ).toBe('琉璃月'); // 不落盘

    fireEvent.change(nameInput, { target: { value: '   ' } });
    fireEvent.blur(nameInput);
    expect(nameInput.value).toBe('琉璃月');
    expect(
      (useAppStore.getState().creativeFields.asset_cards as Array<{ name: string }>)[0].name,
    ).toBe('琉璃月');
  });

  it('CR P19 × CR-2：表单滞留编辑时卡已被删——stale 选择视同未选，编辑面退场、迟到编辑零落盘（不 append 复活）', () => {
    seedState([PROTAGONIST, HEROINE]);
    const { container } = render(<SettingPage />);
    fireEvent.click(container.querySelector('[data-setting-card-id="protagonist"]')!);
    expect(container.querySelector('.card-form')).not.toBeNull();

    // 模拟 agent 删卡：store 数据翻新为只剩 HEROINE（selectedCardId 滞留 'protagonist'）。
    act(() => {
      useAppStore.setState({ creativeFields: { asset_cards: [HEROINE] } } as any);
    });

    // CR-2：stale id 视同未选——编辑面退场（迟到 blur 无输入面可发生），不静默把
    // HEROINE 冒充成选中继续编辑。零落盘；「replaceCardById 无匹配不 append」的投影
    // 守卫另见 settingFormEngine P19 单测（ops 级，UI 不再触达该路径）。
    expect(container.querySelector('.card-form')).toBeNull();
    expect(container.querySelector('.setting-selecthint')).not.toBeNull();
    const next = useAppStore.getState().creativeFields.asset_cards as Array<{ id: string }>;
    expect(next).toHaveLength(1);
    expect(next[0].id).toBe('heroine-two');
  });

  it('status 离散即存走同一投影（change 即存不待 blur）', () => {
    seedState([PROTAGONIST]);
    const { container } = render(<SettingPage />);
    fireEvent.click(container.querySelector('[data-setting-card-id="protagonist"]')!);

    fireEvent.change(screen.getByRole('combobox', { name: '状态' }), {
      target: { value: 'active' },
    });

    const next = useAppStore.getState().creativeFields.asset_cards as Array<{ status: string }>;
    expect(next[0].status).toBe('active');
  });

  it('CR P13：tier 为 null（yaml 空值）——未标钮 aria-checked=true（三态不再零选中）', () => {
    seedState([{ ...PROTAGONIST, tier: null }]);
    const { container } = render(<SettingPage />);
    fireEvent.click(container.querySelector('[data-setting-card-id="protagonist"]')!);

    const radios = container.querySelectorAll('.card-form-tier [role="radio"]');
    expect(radios).toHaveLength(3);
    expect(radios[0].getAttribute('aria-checked')).toBe('true'); // 未标（含 null 判定）
    expect(radios[1].getAttribute('aria-checked')).toBe('false');
    expect(radios[2].getAttribute('aria-checked')).toBe('false');
    // 未标 + 结构默认 core：核心钮带「默认」角标。
    expect(radios[1].textContent).toContain('默认');
  });

  it('CR P7：卡内 relationships 只读占位——逐条摘要 + 后置说明，不做编辑', () => {
    const card = {
      ...PROTAGONIST,
      relationships: [
        { targetId: 'heroine-two', relationType: 'romance', label: '同桌→CP' },
        { targetId: 'little-sister', relationType: 'family' },
        'garbage-entry', // 元素级防御：非对象边丢弃不炸
      ],
    };
    seedState([card, HEROINE]);
    const { container } = render(<SettingPage />);
    fireEvent.click(container.querySelector('[data-setting-card-id="protagonist"]')!);

    const sect = container.querySelector('.card-form-sect-relationships') as HTMLElement;
    expect(sect).not.toBeNull();
    expect(sect.querySelector('.card-form-sect-header')?.textContent).toContain('关系');
    const items = sect.querySelectorAll('.card-form-rel-item');
    expect(items).toHaveLength(2); // 垃圾边丢弃
    // W11b：在库目标显示卡名（id 进 title），不在库目标回落 id 原文。
    expect(items[0].textContent).toContain('铃鹿雪');
    expect(items[0].querySelector('.card-form-rel-target')?.getAttribute('title')).toBe(
      'heroine-two',
    );
    expect(items[0].textContent).toContain('romance');
    expect(items[0].textContent).toContain('同桌→CP');
    expect(items[1].textContent).toContain('little-sister');
    expect(sect.querySelector('.card-form-rel-hint')?.textContent).toContain('图形化视图'); // 「后置」语义文案（zh 真渲染）

    // W11b：点目标卡名 = 选中那张卡（详情切到目标卡）；不在库目标不可点。
    expect(within(sect).queryByRole('button', { name: 'little-sister' })).toBeNull();
    fireEvent.click(within(sect).getByRole('button', { name: '铃鹿雪' }));
    expect(useAppStore.getState().settingView.selectedCardId).toBe('heroine-two');
    expect((container.querySelector('.card-form-name') as HTMLInputElement).value).toBe('铃鹿雪');
  });

  it('CR P7 对照：无关系的非人物卡不渲染关系区；人物卡仅保留人物图入口而不渲染空关系列表', () => {
    const locationCard = {
      id: 'loc-empty',
      type: 'location',
      name: '空港',
      status: 'draft',
      tags: [],
    };
    seedState([PROTAGONIST, locationCard]);
    const { container } = render(<SettingPage />);

    fireEvent.click(container.querySelector('[data-setting-card-id="loc-empty"]')!);
    expect(container.querySelector('.card-form-sect-relationships')).toBeNull();

    fireEvent.click(container.querySelector('[data-setting-card-id="protagonist"]')!);
    expect(container.querySelector('.card-form-sect-relationships')).not.toBeNull();
    expect(container.querySelector('.card-form-rel-list')).toBeNull();
  });
});

describe('新建（B3：8 类菜单 → 骨架卡 append + 选中）', () => {
  it('工具栏新建 → 8 类菜单 → 选人物：骨架卡（card- id/draft/未命名）append + 选中进表单', async () => {
    seedState([PROTAGONIST, HEROINE]);
    const { container } = render(<SettingPage />);

    // F7：菜单迁共享 Fluent Menu（portal 挂 document.body——[D-9]），查询走 document。
    fireEvent.click(container.querySelector('[data-setting-new-card]')!);
    await screen.findByRole('menu');
    expect(document.querySelectorAll('[data-new-card-type]')).toHaveLength(8);
    fireEvent.click(document.querySelector('[data-new-card-type="character"]')!);

    const next = useAppStore.getState().creativeFields.asset_cards as Array<{
      id: string;
      type: string;
      name: string;
      status: string;
    }>;
    expect(next).toHaveLength(3);
    const skeleton = next[2];
    expect(skeleton.id).toMatch(/^card-[a-z0-9]{6}$/);
    expect(skeleton.type).toBe('character');
    expect(skeleton.name).toBe('未命名'); // i18n 骨架名（zh）
    expect(skeleton.status).toBe('draft');
    expect(useAppStore.getState().settingView.selectedCardId).toBe(skeleton.id);
    // 选中跟随：右列 CardForm 切到新卡（key=card.id 清草稿血缘）。
    const nameInput = container.querySelector('.card-form-name') as HTMLInputElement;
    expect(nameInput.value).toBe('未命名');
  });

  it('新建骨架 id 与现存 id 不撞车（重摇）', async () => {
    // 占满 6 位 base36 常见撞车位不现实——此测守 contract：id 前缀 + 长度 + 唯一性。
    const cards = [PROTAGONIST];
    seedState(cards);
    const { container } = render(<SettingPage />);
    fireEvent.click(container.querySelector('[data-setting-new-card]')!);
    await screen.findByRole('menu');
    fireEvent.click(document.querySelector('[data-new-card-type="rule"]')!);
    const next = useAppStore.getState().creativeFields.asset_cards as Array<{ id: string }>;
    expect(new Set(next.map((c) => c.id)).size).toBe(next.length);
  });
});

describe('删除（B3：确认框 + 显式清写选中）', () => {
  it('确认框显卡名；取消不删；确认后数组落盘 + selectedCardId 显式 null + 右列空态', async () => {
    seedState([PROTAGONIST, HEROINE]);
    const { container } = render(<SettingPage />);
    fireEvent.click(container.querySelector('[data-setting-card-id="protagonist"]')!);

    // 删除（W11b：卡头「⋯」菜单项）→ 全局确认框（App 级 ConfirmDialog 的 store 面）。
    const openDelete = async () => {
      fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
      fireEvent.click(await screen.findByRole('menuitem', { name: '删除这张卡' }));
    };
    await openDelete();
    const confirmState = useConfirmStore.getState();
    expect(confirmState.confirmOpen).toBe(true);
    expect(confirmState.confirmOptions?.message).toContain('琉璃月'); // deleteConfirm {name} 插值
    expect(confirmState.confirmOptions?.variant).toBe('danger');

    // 取消 → 不删。
    act(() => {
      useConfirmStore.getState().resolveConfirm(false);
    });
    expect((useAppStore.getState().creativeFields.asset_cards as unknown[]).length).toBe(2);

    // 再删 → 确认 → 数组 -1 + 选中显式清写 null + 右列空态提示。
    await openDelete();
    await act(async () => {
      useConfirmStore.getState().resolveConfirm(true);
    });
    const next = useAppStore.getState().creativeFields.asset_cards as Array<{ id: string }>;
    expect(next.map((c) => c.id)).toEqual(['heroine-two']);
    expect(useAppStore.getState().settingView.selectedCardId).toBeNull();
    expect(container.querySelector('.setting-selecthint')).not.toBeNull();
    expect(container.querySelector('.card-form')).toBeNull();
  });
});

describe('locked（B4：field 级锁三态）', () => {
  const LOCKED_META = {
    asset_cards: { version: 1, source: 'user', locked: true, dependsOn: [], stale: false },
  };

  it('未锁：无横幅，表单可编辑，新建可点（对照态）', () => {
    seedState([PROTAGONIST]);
    const { container } = render(<SettingPage />);
    fireEvent.click(container.querySelector('[data-setting-card-id="protagonist"]')!);

    expect(container.querySelector('[data-setting-locked]')).toBeNull();
    expect((container.querySelector('.card-form-name') as HTMLInputElement).disabled).toBe(false);
    expect((container.querySelector('[data-setting-new-card]') as HTMLButtonElement).disabled).toBe(
      false,
    );
  });

  it('已锁：横幅 + 表单只读 + 删除钮隐藏 + 新建禁用', async () => {
    seedState([PROTAGONIST]);
    useAppStore.setState({ fieldMetadata: LOCKED_META } as any);
    const { container } = render(<SettingPage />);
    fireEvent.click(container.querySelector('[data-setting-card-id="protagonist"]')!);

    const banner = container.querySelector('[data-setting-locked]');
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain('设定卡已被锁定'); // 真 zh 文案（非键名）
    expect((container.querySelector('.card-form-name') as HTMLInputElement).readOnly).toBe(true);
    // W11b：删除收进「⋯」菜单——只读时菜单里没有删除项。
    expect(screen.queryByRole('button', { name: '删除这张卡' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
    await screen.findByRole('menuitem', { name: '复制 id' });
    expect(screen.queryByRole('menuitem', { name: '删除这张卡' })).toBeNull();
    expect((container.querySelector('[data-setting-new-card]') as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it('解锁钮走既有 toggleFieldLock IPC 调用面（PatchReviewPanel 字段锁同通道）', () => {
    seedState([PROTAGONIST]);
    useAppStore.setState({ fieldMetadata: LOCKED_META } as any);
    const toggleIpc = vi.fn(async () => null);
    (window as any).closureDesktop = { setting: { toggleFieldLock: toggleIpc } };
    const { container } = render(<SettingPage />);

    fireEvent.click(screen.getByRole('button', { name: '解锁' }));

    // IPC 入参（projectPath, 'asset_cards'）+ 乐观翻转 → 横幅退场、恢复可编辑。
    expect(toggleIpc).toHaveBeenCalledWith('/proj-1', 'asset_cards');
    expect(container.querySelector('[data-setting-locked]')).toBeNull();
    fireEvent.click(container.querySelector('[data-setting-card-id="protagonist"]')!);
    expect((container.querySelector('.card-form-name') as HTMLInputElement).disabled).toBe(false);
  });

  it('W11b 页头锁定开关：未锁时可锁定、锁定后同一开关可解锁（与横幅「解锁」同通道），按下态 = 已锁定', () => {
    seedState([PROTAGONIST]);
    useAppStore.setState({
      fieldMetadata: {
        asset_cards: { version: 3, source: 'agent', locked: false, dependsOn: [], stale: false },
      },
    } as any);
    const toggleIpc = vi.fn(async () => null);
    (window as any).closureDesktop = { setting: { toggleFieldLock: toggleIpc } };
    const { container } = render(<SettingPage />);

    // 版本 / 来源（fieldMetadata 在场时出现；文案复用 creative.field.*）。
    expect(container.querySelector('[data-setting-field-version]')?.textContent).toBe('版本 3');
    expect(container.querySelector('[data-setting-field-source]')?.textContent).toBe(
      '上次修改：AI 落盘',
    );

    const lockToggle = screen.getByRole('button', { name: '锁定' });
    expect(lockToggle).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(lockToggle);
    expect(toggleIpc).toHaveBeenCalledWith('/proj-1', 'asset_cards');
    expect(screen.getByRole('button', { name: '锁定' })).toHaveAttribute('aria-pressed', 'true');
    expect(container.querySelector('[data-setting-locked]')).not.toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '锁定' }));
    expect(toggleIpc).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('button', { name: '锁定' })).toHaveAttribute('aria-pressed', 'false');
    expect(container.querySelector('[data-setting-locked]')).toBeNull();
  });

  it('W11b 无 fieldMetadata（新项目未落盘）：不渲染版本 / 来源空壳，锁定开关照常在', () => {
    seedState([PROTAGONIST]);
    const { container } = render(<SettingPage />);
    expect(container.querySelector('[data-setting-field-version]')).toBeNull();
    expect(container.querySelector('[data-setting-field-source]')).toBeNull();
    expect(container.querySelector('[data-setting-lock-toggle]')).not.toBeNull();
  });
});

describe('W11b 页头 / 新建流', () => {
  it('来源说明进标题旁 ⓘ（不再另起说明段落）；ⓘ 有可访问名', () => {
    seedState([PROTAGONIST]);
    const { container } = render(<SettingPage />);
    expect(container.querySelector('.setting-scope-hint')).toBeNull();
    expect(screen.getByRole('button', { name: '关于本页' })).toBeInTheDocument();
  });

  it('停在文档标签时新建卡：回到卡片标签 + 详情面打开新卡（窄窗不再停在列表面）', async () => {
    seedState([PROTAGONIST], { settingView: { tab: 'docs' } });
    (window as any).closureDesktop = {
      fs: {
        readDirectory: vi.fn(async () => [{ name: 'style.md', path: '/style.md', isDir: false }]),
      },
    };
    const { container } = render(<SettingPage />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(useAppStore.getState().settingView.tab).toBe('docs');

    fireEvent.click(container.querySelector('[data-setting-new-card]')!);
    await screen.findByRole('menu');
    fireEvent.click(document.querySelector('[data-new-card-type="lore"]')!);

    expect(useAppStore.getState().settingView.tab).toBe('cards');
    expect(container.querySelector('.setting-layout')!.classList.contains('is-detail-open')).toBe(
      true,
    );
    expect((container.querySelector('.card-form-name') as HTMLInputElement).value).toBe('未命名');
  });
});

describe('文档区块（B7 点击开文档；W11a 页内打开；CR P15 读失败兜底）', () => {
  it('点击文档行 → readFile + openFile(activate:false) → 留在设定页，右列详情区嵌入编辑器 + 列表选中态', async () => {
    seedState([PROTAGONIST]);
    const readFile = vi.fn(async () => '# 风格基准');
    (window as any).closureDesktop = {
      fs: {
        readDirectory: vi.fn(async () => [{ name: 'style.md', path: '/style.md', isDir: false }]),
        readFile,
      },
    };
    const { container } = render(<SettingPage />);
    // 读目录 IPC 异步——等一拍让 docs tab 可见性落定。
    await act(async () => {
      await Promise.resolve();
    });
    fireEvent.click(container.querySelector('[data-setting-tab="docs"]')!);
    // docs tab 未开文档：右列 = 选文档提示（不显示卡片详情）。
    expect(container.querySelector('[data-setting-detail="doc"]')).not.toBeNull();
    expect(screen.getByText('在左侧选择一篇设定文档查看与编辑')).toBeInTheDocument();

    fireEvent.click(await screen.findByText('style'));

    await act(async () => {
      await Promise.resolve();
    });
    expect(readFile).toHaveBeenCalledWith('/proj-1/settings/style.md');
    const state = useAppStore.getState();
    // W11a（design §16.2）：不切文件视图、不换激活标签。
    expect(state.activeFilePath).toBeNull();
    expect(state.mainView).not.toBe('files');
    const tab = state.openFiles.find((f) => f.path === '/proj-1/settings/style.md');
    expect(tab?.content).toBe('# 风格基准');
    expect(tab?.name).toBe('style.md');
    // 右列 = 嵌入编辑器（标题 = 文档名）；列表行选中。
    const editor = container.querySelector('[data-embedded-editor="/proj-1/settings/style.md"]');
    expect(editor).not.toBeNull();
    expect(editor?.querySelector('.closure-embedded-editor__title')?.textContent).toBe('style');
    expect(
      container.querySelector('[data-setting-doc="style.md"]')?.getAttribute('data-selected'),
    ).toBe('true');
    // 窄窗单面：打开文档 = 翻详情面。
    expect(container.querySelector('.setting-layout')?.classList.contains('is-detail-open')).toBe(
      true,
    );

    // 切回设定卡 tab → 右列回到卡片区（嵌入编辑器卸下）；再回文档 tab 仍是这篇。
    fireEvent.click(container.querySelector('[data-setting-tab="cards"]')!);
    expect(container.querySelector('[data-embedded-editor]')).toBeNull();
    expect(container.querySelector('[data-setting-detail="card"]')).not.toBeNull();
    fireEvent.click(container.querySelector('[data-setting-tab="docs"]')!);
    expect(
      container.querySelector('[data-embedded-editor="/proj-1/settings/style.md"]'),
    ).not.toBeNull();

    // 返回列表（窄窗）→ 单面态关。
    fireEvent.click(container.querySelector('[data-setting-back]')!);
    expect(container.querySelector('.setting-layout')?.classList.contains('is-detail-open')).toBe(
      false,
    );
  });

  it('CR P13/P15：读失败（null/异常）不开空 tab 不新建 md——错误 toast + tab 不开', async () => {
    for (const readFile of [
      vi.fn(async () => null), // 瞬态失败（文件占用等）
      vi.fn(async () => {
        throw new Error('io');
      }),
    ]) {
      cleanup();
      seedState([PROTAGONIST]);
      (window as any).closureDesktop = {
        fs: {
          readDirectory: vi.fn(async () => [{ name: 'style.md', path: '/style.md', isDir: false }]),
          readFile,
        },
      };
      const { container } = render(<SettingPage />);
      await act(async () => {
        await Promise.resolve();
      });
      fireEvent.click(container.querySelector('[data-setting-tab="docs"]')!);
      fireEvent.click(await screen.findByText('style'));
      await act(async () => {
        await Promise.resolve();
      });

      const state = useAppStore.getState();
      // tab 不开（不落空文件/不新建 md——空 tab 一保存会截断有内容 md）。
      expect(state.openFiles).toHaveLength(0);
      expect(state.activeFilePath).toBeNull();
      expect(state.mainView).toBe('page');
      // 失败反馈：全库 toast 通道（error 级，zh 文案带文件名）。
      const toast = useToastStore.getState().toasts.at(-1);
      expect(toast?.level).toBe('error');
      expect(toast?.message).toContain('style.md');
    }
  });
});

describe('总览跳转（B8：统计块可点 → 设定页；CR P12/P20 修订）', () => {
  it('人物数/地点数统计块可点 → setActivePage("setting") + 类型过滤预选', () => {
    seedState([
      PROTAGONIST,
      HEROINE,
      { id: 'school', type: 'location', name: '星舰学园', status: 'draft' },
    ]);
    render(<OverviewPage />);

    fireEvent.click(document.querySelector('[data-overview-jump="character"]')!);
    expect(useAppStore.getState().activePage).toBe('setting');
    expect(useAppStore.getState().settingView.typeFilter).toBe('character');

    fireEvent.click(document.querySelector('[data-overview-jump="location"]')!);
    expect(useAppStore.getState().activePage).toBe('setting');
    expect(useAppStore.getState().settingView.typeFilter).toBe('location');
  });

  it('CR P20：地点数全来自 legacy world_setting 回退（无 location 卡）——跳转不预选（落 all）', () => {
    seedState([PROTAGONIST], {
      creativeFields: {
        asset_cards: [PROTAGONIST],
        world_setting: { era: '近未来', locations: [{ name: '星舰学园' }, { name: '旧城区' }] },
      },
    });
    render(<OverviewPage />);

    // 地点统计块有数（legacy 回退 = 2），但设定页没有 location 卡。
    const locationBlock = document.querySelector('[data-overview-jump="location"]')!;
    expect(locationBlock.textContent).toContain('2');

    fireEvent.click(locationBlock);
    expect(useAppStore.getState().activePage).toBe('setting');
    // 不预选 location（死过滤静默错位）——显式落 all。
    expect(useAppStore.getState().settingView.typeFilter).toBe('all');
  });

  it('CR P12：Space 键 preventDefault（div 默认滚动）+ 长按 repeat 不连跳', () => {
    seedState([PROTAGONIST]);
    render(<OverviewPage />);
    const block = document.querySelector('[data-overview-jump="character"]')! as HTMLElement;

    const down = (opts: KeyboardEventInit) => {
      const e = new KeyboardEvent('keydown', {
        key: ' ',
        bubbles: true,
        cancelable: true,
        ...opts,
      });
      block.dispatchEvent(e);
      return e;
    };

    const first = down({});
    expect(first.defaultPrevented).toBe(true); // Space 默认页面滚动被拦
    expect(useAppStore.getState().activePage).toBe('setting');

    // repeat 长按：不再触发跳转（activePage 已变，验证 setSettingTypeFilter 不被连发——
    // 经 filter 值稳定性断言）。
    useAppStore.getState().setSettingTypeFilter('golden_finger'); // 打标
    act(() => {
      useAppStore.setState({ activePage: 'overview' } as any);
    });
    down({ repeat: true });
    expect(useAppStore.getState().activePage).toBe('overview'); // repeat 被拦
    expect(useAppStore.getState().settingView.typeFilter).toBe('golden_finger'); // 未被 repeat 改写
  });
});

describe('标签中文化冒烟（B2/AC7：真 t 渲染非键名）', () => {
  it('选中已知卡：组名/字段名/类型徽标/tier/status 全中文人话，零键名露出', () => {
    seedState([PROTAGONIST]);
    const { container } = render(<SettingPage />);
    fireEvent.click(container.querySelector('[data-setting-card-id="protagonist"]')!);

    // 组名（主显组默认展开）：性格 / 秘密；次显折叠头：基本信息 / 卡面信息。
    expect(screen.getByRole('button', { name: '性格' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '秘密' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '基本信息' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '卡面信息' })).toBeInTheDocument();
    // 字段名（主显组内）：核心性格（chips）/ 表层表现 / 核心欲望。
    expect(
      within(document.querySelector('.card-form-sect-secrets') as HTMLElement).getByLabelText(
        '表面',
      ),
    ).toBeInTheDocument();
    expect(
      within(document.querySelector('.card-form-sect-secrets') as HTMLElement).getByLabelText(
        '真相',
      ),
    ).toBeInTheDocument();
    // 卡头：类型徽标「人物」/ status select 现值「草稿」/ tier 未标显「核心（默认）」。
    expect(container.querySelector('.card-form-type-badge')?.textContent).toBe('人物');
    expect(
      (screen.getByRole('combobox', { name: '状态' }) as HTMLSelectElement).selectedOptions[0]
        .textContent,
    ).toBe('草稿');
    const formEl = container.querySelector('.card-form') as HTMLElement;
    expect(within(formEl).getAllByText('默认').length).toBeGreaterThan(0); // 左列行徽标同词——表单内定界
    // 零键名露出（真 t 通道断言——缺键/路由错会显 settingPage.* 裸键）。
    expect(container.textContent).not.toContain('settingPage.field.');
    expect(container.textContent).not.toContain('settingPage.group.');
  });
});

describe('S5：creativeFields.relationship_graph 唯一权威与八类卡关系面', () => {
  const EIGHT_CARDS = [
    {
      ...PROTAGONIST,
      identity: { subjectId: 'subj-protagonist', aliases: ['月儿'] },
      authorProfile: { domain: 'initial' },
      legacyFields: [{ path: 'basics.oldRank', value: 'S' }],
      // 旧兼容字段故意与 graph 分歧，验证不作为主展示权威且不覆写
      relationships: [{ targetId: 'heroine-two', relationType: 'rivalry', label: '旧分歧边' }],
    },
    HEROINE,
    { id: 'card-loc', type: 'location', name: '星舰学园', status: 'draft', tags: [] },
    { id: 'card-prop', type: 'prop', name: '折跃怀表', status: 'draft', tags: [] },
    { id: 'card-org', type: 'organization', name: '白银议会', status: 'draft', tags: [] },
    { id: 'card-rule', type: 'rule', name: '跃迁守恒律', status: 'draft', tags: [] },
    { id: 'card-motif', type: 'visual_motif', name: '银白月弧', status: 'draft', tags: [] },
    { id: 'card-lore', type: 'lore', name: '远古迁徙史', status: 'draft', tags: [] },
    { id: 'card-gf', type: 'golden_finger', name: '小动物亲和', status: 'draft', tags: [] },
  ];

  const RELATIONSHIP_GRAPH = {
    nodes: [
      { id: 'n-char', assetCardId: 'protagonist', label: '琉璃月', type: 'character' },
      { id: 'n-heroine', assetCardId: 'heroine-two', label: '铃鹿雪', type: 'character' },
      { id: 'n-loc', assetCardId: 'card-loc', label: '星舰学园', type: 'location' },
      { id: 'n-prop', assetCardId: 'card-prop', label: '折跃怀表', type: 'prop' },
      { id: 'n-org', assetCardId: 'card-org', label: '白银议会', type: 'organization' },
      { id: 'n-rule', assetCardId: 'card-rule', label: '跃迁守恒律', type: 'rule' },
      { id: 'n-motif', assetCardId: 'card-motif', label: '银白月弧', type: 'visual_motif' },
      { id: 'n-lore', assetCardId: 'card-lore', label: '远古迁徙史', type: 'lore' },
      { id: 'n-gf', assetCardId: 'card-gf', label: '小动物亲和', type: 'golden_finger' },
      {
        id: 'n-unlinked',
        assetCardId: 'missing-card-id',
        label: '未入库神秘节点',
        type: 'character',
      },
    ],
    edges: [
      // 出向 custom + 原标签 + established + directed + subjective
      {
        id: 'e-char-prop',
        from: 'n-char',
        to: 'n-prop',
        relationType: 'custom',
        originalRelationType: '贴身信物',
        label: '母亲遗留',
        actuality: 'established',
        direction: 'directed',
        assertionKind: 'subjective',
        perspectiveCardId: 'protagonist',
      },
      // 入向 unknown 方向（location -> protagonist）：必须显入向 ← 且标「方向：未定」，绝不猜为双向
      {
        id: 'e-loc-char',
        from: 'n-loc',
        to: 'n-char',
        relationType: 'organization',
        label: '就读学籍',
        actuality: 'planned',
        direction: 'unknown',
        assertionKind: 'objective',
      },
      // 明确 symmetric 关系（org <-> rule）
      {
        id: 'e-org-rule',
        from: 'n-org',
        to: 'n-rule',
        relationType: 'alliance',
        actuality: 'established',
        direction: 'symmetric',
        assertionKind: 'objective',
      },
      // 其余类型覆盖（motif -> lore, lore -> gf）
      {
        id: 'e-motif-lore',
        from: 'n-motif',
        to: 'n-lore',
        relationType: 'alliance',
        actuality: 'unknown',
        direction: 'directed',
        assertionKind: 'unknown',
      },
      {
        id: 'e-lore-gf',
        from: 'n-lore',
        to: 'n-gf',
        relationType: 'custom',
        originalRelationType: '血脉觉醒源',
        actuality: 'planned',
        direction: 'directed',
        assertionKind: 'objective',
      },
      // 缺失目标节点缺口（protagonist -> missing-node）
      {
        id: 'e-missing-node',
        from: 'n-char',
        to: 'n-ghost-node',
        relationType: 'family',
      },
      // 缺失目标设定卡缺口（protagonist -> n-unlinked）
      {
        id: 'e-unlinked-card',
        from: 'n-char',
        to: 'n-unlinked',
        relationType: 'romance',
      },
    ],
    unresolvedRelations: [
      {
        path: '/asset_cards/protagonist/relationships/0',
        value: { targetId: 'card-org', relationType: 'rivalry', label: '白银议会待确认分部' },
        reason: 'unresolved-target',
      },
    ],
  };

  it('从 creativeFields.relationship_graph 读取关系并覆盖全部 8 类卡；分别展示方向/custom原标签/actuality/direction/assertionKind/缺口/冲突', () => {
    seedState(EIGHT_CARDS, {
      creativeFields: {
        asset_cards: EIGHT_CARDS,
        relationship_graph: RELATIONSHIP_GRAPH,
      },
    });
    const { container } = render(<SettingPage />);

    // 1. 选中 protagonist（character）：验证出向 custom 原标签、入向 unknown 方向、缺口与冲突记录
    fireEvent.click(container.querySelector('[data-setting-card-id="protagonist"]')!);
    const sect = container.querySelector('.card-form-sect-relationships') as HTMLElement;
    expect(sect).not.toBeNull();
    expect(sect.querySelector('[data-rel-source]')?.getAttribute('data-rel-source')).toBe(
      'relationship-graph',
    );

    const outItem = sect.querySelector('[data-rel-edge-id="e-char-prop"]') as HTMLElement;
    expect(outItem).not.toBeNull();
    expect(outItem.getAttribute('data-rel-orientation')).toBe('outbound');
    expect(outItem.textContent).toContain('折跃怀表');
    expect(outItem.textContent).toContain('自定义');
    expect(outItem.textContent).toContain('贴身信物'); // originalRelationType 原标签
    expect(outItem.textContent).toContain('实态：已确立'); // actuality: established
    expect(outItem.textContent).toContain('方向：单向'); // direction: directed
    expect(outItem.textContent).toContain('断言：主观（视角：琉璃月）'); // assertionKind: subjective + perspective

    const inItem = sect.querySelector('[data-rel-edge-id="e-loc-char"]') as HTMLElement;
    expect(inItem).not.toBeNull();
    expect(inItem.getAttribute('data-rel-orientation')).toBe('inbound');
    expect(inItem.textContent).toContain('入向 ←');
    expect(inItem.textContent).toContain('星舰学园');
    expect(inItem.textContent).toContain('实态：计划中'); // actuality: planned
    expect(inItem.textContent).toContain('方向：未定'); // direction: unknown 不猜为双向
    expect(inItem.textContent).toContain('断言：客观'); // assertionKind: objective

    // 缺失端点明确缺口而非丢边
    expect(sect.querySelector('[data-rel-endpoint-gap="missing-node"]')?.textContent).toContain(
      '缺失节点端点',
    );
    expect(sect.querySelector('[data-rel-endpoint-gap="missing-card"]')?.textContent).toContain(
      '缺失目标设定卡',
    );

    // 冲突记录（unresolvedRelations）
    const conflictBox = sect.querySelector('[data-card-form-rel-conflicts]') as HTMLElement;
    expect(conflictBox).not.toBeNull();
    expect(conflictBox.textContent).toContain('白银议会待确认分部');

    // 2. 验证其余 7 类设定卡均可渲染各自的关系图投影，且人物图入口仅在 character 卡出现
    for (const cardId of [
      'card-loc',
      'card-prop',
      'card-org',
      'card-rule',
      'card-motif',
      'card-lore',
      'card-gf',
    ]) {
      fireEvent.click(container.querySelector(`[data-setting-card-id="${cardId}"]`)!);
      const cardRelSect = container.querySelector('.card-form-sect-relationships') as HTMLElement;
      expect(cardRelSect).not.toBeNull();
      expect(cardRelSect.querySelector('[data-rel-source]')?.getAttribute('data-rel-source')).toBe(
        'relationship-graph',
      );
      expect(cardRelSect.querySelectorAll('.card-form-rel-item').length).toBeGreaterThan(0);
    }
  });

  it('保存卡片时不把派生关系塞回待保存 card，且完整保留 identity / authorProfile / legacyFields', () => {
    seedState(EIGHT_CARDS, {
      creativeFields: {
        asset_cards: EIGHT_CARDS,
        relationship_graph: RELATIONSHIP_GRAPH,
      },
    });
    const { container } = render(<SettingPage />);
    fireEvent.click(container.querySelector('[data-setting-card-id="protagonist"]')!);

    // 修改卡名触发 onSave
    const nameInput = container.querySelector('.card-form-name') as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: '琉璃月·改' } });
    fireEvent.blur(nameInput);

    const savedCards = useAppStore.getState().creativeFields.asset_cards as Array<
      Record<string, unknown>
    >;
    const savedProtagonist = savedCards.find((c) => c.id === 'protagonist')!;
    expect(savedProtagonist.name).toBe('琉璃月·改');
    // identity / authorProfile / legacyFields 完整保留
    expect(savedProtagonist.identity).toEqual({ subjectId: 'subj-protagonist', aliases: ['月儿'] });
    expect(savedProtagonist.authorProfile).toEqual({ domain: 'initial' });
    expect(savedProtagonist.legacyFields).toEqual([{ path: 'basics.oldRank', value: 'S' }]);
    // 派生关系绝不塞回待保存 card（原 card.relationships 未被改写为 graph 的 4 条边）
    expect(savedProtagonist.relationships).toEqual([
      { targetId: 'heroine-two', relationType: 'rivalry', label: '旧分歧边' },
    ]);
  });

  it('S5 continuation：card-relations 八类卡关系作者编辑（新增/更新/删除/撤销）与 unknown 对账恢复（不盲目换 operationId 重写）', async () => {
    seedState(EIGHT_CARDS, {
      creativeFields: {
        asset_cards: EIGHT_CARDS,
        relationship_graph: RELATIONSHIP_GRAPH,
      },
    });

    const currentSnapshot = {
      status: 'ready' as const,
      projectId: 'p1',
      context: {
        projectId: 'p1',
        mode: 'authored' as const,
        horizonRef: 'author',
        storyTimeRef: 'author',
        povRef: 'author',
        sourceRevision: 'src-rev-7',
        projectionRevision: 'proj-rev-7',
        semanticRevision: 7,
      },
      fieldLocked: false,
      cardsLocked: false,
      cards: EIGHT_CARDS.map((c) => ({
        id: c.id,
        name: c.name,
        type: c.type as any,
        status: c.status as any,
      })),
      graph: structuredClone(RELATIONSHIP_GRAPH) as any,
    };

    const readCardRelations = vi.fn(async () => structuredClone(currentSnapshot));
    const applyCardRelation = vi.fn(async (cmd: any) => {
      if (cmd.delta.op === 'add-relation') {
        currentSnapshot.context.semanticRevision += 1;
        currentSnapshot.graph.edges.push({
          id: cmd.delta.edgeId,
          from: 'n-prop',
          to: 'n-org',
          relationType: cmd.delta.relation.relationType,
          originalRelationType: cmd.delta.relation.originalRelationType ?? undefined,
          label: cmd.delta.relation.label ?? undefined,
          actuality: cmd.delta.relation.actuality,
          direction: cmd.delta.relation.direction,
          assertionKind: cmd.delta.relation.assertionKind,
          perspectiveCardId: cmd.delta.relation.perspectiveCardId ?? undefined,
        });
        return {
          status: 'applied' as const,
          operationId: cmd.operationId,
          semanticRevision: currentSnapshot.context.semanticRevision,
          undoToken: 'undo-token-add-1',
        };
      }
      // 模拟未知传输状态（unknown outcome），验证 UI 保留同一 operationId 并通过对账恢复
      return {
        status: 'unknown' as const,
        operationId: cmd.operationId,
        semanticRevision: currentSnapshot.context.semanticRevision,
        message: 'transport-interrupted',
      };
    });
    const undoCardRelation = vi.fn(async (cmd: any) => ({
      status: 'applied' as const,
      operationId: cmd.operationId,
      semanticRevision: ++currentSnapshot.context.semanticRevision,
    }));
    const reconcileCardRelation = vi.fn(async ({ operationId }: { operationId: string }) => ({
      status: 'applied' as const,
      operationId,
      semanticRevision: ++currentSnapshot.context.semanticRevision,
      undoToken: 'undo-token-reconciled',
    }));

    (window as any).closureDesktop = {
      characterGraph: {
        readCardRelations,
        applyCardRelation,
        undoCardRelation,
        reconcileCardRelation,
      },
    };

    const { container } = render(<SettingPage />);
    await act(async () => {
      await Promise.resolve();
    });

    // 选中非角色卡（prop：折跃怀表），验证八类卡均可发起作者关系编辑
    fireEvent.click(container.querySelector('[data-setting-card-id="card-prop"]')!);
    const openAddBtn = container.querySelector('[data-card-rel-open-add]') as HTMLButtonElement;
    expect(openAddBtn).not.toBeNull();
    expect(openAddBtn.disabled).toBe(false);
    fireEvent.click(openAddBtn);

    fireEvent.change(container.querySelector('[data-card-rel-draft-target]')!, {
      target: { value: 'card-org' },
    });
    fireEvent.change(container.querySelector('[data-card-rel-draft-type]')!, {
      target: { value: 'custom' },
    });
    fireEvent.change(container.querySelector('[data-card-rel-draft-original-type]')!, {
      target: { value: '封印保管方' },
    });
    fireEvent.change(container.querySelector('[data-card-rel-draft-actuality]')!, {
      target: { value: 'planned' },
    });
    fireEvent.change(container.querySelector('[data-card-rel-draft-direction]')!, {
      target: { value: 'symmetric' },
    });
    fireEvent.change(container.querySelector('[data-card-rel-draft-assertion]')!, {
      target: { value: 'subjective' },
    });
    fireEvent.change(container.querySelector('[data-card-rel-draft-perspective]')!, {
      target: { value: 'protagonist' },
    });
    fireEvent.change(container.querySelector('[data-card-rel-draft-label]')!, {
      target: { value: '议会秘库封存' },
    });

    await act(async () => {
      fireEvent.submit(container.querySelector('[data-card-rel-add-form]')!);
    });

    expect(applyCardRelation).toHaveBeenCalledTimes(1);
    const sentAdd = applyCardRelation.mock.calls[0][0];
    expect(sentAdd.surface).toBe('card-relations');
    expect(sentAdd.expectedSemanticRevision).toBe(7);
    expect(sentAdd.authority).toEqual({ kind: 'user', actionId: sentAdd.operationId });
    expect(sentAdd.delta).toMatchObject({
      op: 'add-relation',
      fromCardId: 'card-prop',
      toCardId: 'card-org',
      relation: {
        relationType: 'custom',
        originalRelationType: '封印保管方',
        label: '议会秘库封存',
        actuality: 'planned',
        direction: 'symmetric',
        assertionKind: 'subjective',
        perspectiveCardId: 'protagonist',
      },
    });

    // 验证撤销可用，且触发删除时若返回 unknown，UI 保留原 operationId 并要求 reconcile
    expect(container.querySelector('[data-card-rel-undo]')).not.toBeNull();
    const removeBtn = container.querySelector(
      '[data-card-rel-remove="e-char-prop"]',
    ) as HTMLButtonElement;
    await act(async () => {
      fireEvent.click(removeBtn);
    });

    const unknownBanner = container.querySelector(
      '[data-card-rel-unresolved="unknown"]',
    ) as HTMLElement;
    expect(unknownBanner).not.toBeNull();
    const pendingOpId = unknownBanner.getAttribute('data-card-rel-operation-id')!;
    expect(pendingOpId).toBe(applyCardRelation.mock.calls[1][0].operationId);

    // 点击对账确认，传入完全相同的 operationId
    await act(async () => {
      fireEvent.click(container.querySelector('[data-card-rel-reconcile]')!);
    });
    expect(reconcileCardRelation).toHaveBeenCalledWith({
      projectId: 'p1',
      operationId: pendingOpId,
    });
    expect(container.querySelector('[data-card-rel-unresolved]')).toBeNull();
  });

  it('S5 D2.1/AC10：八类卡通用 readCardTemporalState（无关系节点照常查询、CARD_TEMPORAL_STATE_LIMITS、partial/unavailable/replace+remove/evidence 导航与重渲染不循环）', async () => {
    seedState(EIGHT_CARDS, {
      creativeFields: {
        asset_cards: EIGHT_CARDS,
        relationship_graph: RELATIONSHIP_GRAPH,
        scene_graph: {
          nodes: [
            { id: 'sc-1', episodeId: 'ep-1', presentationOrder: { chapter: 1, indexInChapter: 0 } },
          ],
          edges: [],
        },
        episode_outlines: [{ id: 'ep-1', index: 1, title: '第一章 初遇' }],
      },
      novelChapters: [
        {
          id: 'ch-1',
          sortOrder: 1,
          title: '第一章 初遇',
          sections: [{ id: 'sec-1', title: '一', contentFile: 'chapters/ch-1.md' }],
        },
      ],
    });

    const worldOverview = vi.fn(async () => ({
      subjects: [],
      anchors: [{ t: 10, label: '学园入学礼', patchCount: 1 }],
    }));
    const worldSubjectDetail = vi.fn(async () => ({
      subjectId: 'subj-protagonist',
      patches: [
        {
          id: 'patch-1',
          subjectId: 'subj-protagonist',
          storyTime: 10,
          axis: 'cognitive',
          op: 'replace',
          path: '/status/location',
          value: '星舰学园礼堂',
          source: 'derived',
          summary: '琉璃月进入星舰学园礼堂',
          evidenceSceneId: 'sc-1',
        },
      ],
    }));

    const actualOrdinalDomainRef = {
      workId: 'w-1',
      domainId: 'main-timeline',
      revision: 3,
      registrationSource: {
        work: { namespace: 'project' as const, workId: 'w-1' },
        domain: 'project-document' as const,
        sourceId: 'project.yaml',
        clock: 'project-document-version' as const,
        revision: 'doc-rev-1',
        contentHash: 'sha256:abc',
      },
    };

    const selectedContext = {
      projectId: 'p1',
      mode: 'history' as const,
      horizonRef: 'h-1',
      storyTimeRef: 't-actual-1',
      povRef: 'vp-reader',
      sourceRevision: 'src-rev-1',
      projectionRevision: 'proj-rev-1',
      semanticRevision: 1,
    };

    const readCharacterGraphSelectionOptions = vi.fn(async () => ({
      projectId: 'p1',
      mode: 'history' as const,
      sourceRevision: 'src-rev-1',
      optionsRevision: 'opt-rev-1',
      horizons: [
        {
          id: 'h-1',
          episodeId: 'ep-1',
          chapterId: 'ch-1',
          ordinal: 1,
          boundary: 'through-published-episode' as const,
        },
      ],
      selectedHorizonId: 'h-1',
      times: [
        {
          id: 't-actual-1',
          kind: 'actual-ordinal' as const,
          ordinalDomainRef: actualOrdinalDomainRef,
          point: '100',
        },
        {
          id: 't-legacy-1',
          kind: 'legacy-record-order' as const,
          ceiling: 10,
        },
      ],
      viewpoints: [{ id: 'vp-reader', kind: 'reader' as const }],
      actualStoryTime: {
        status: 'available' as const,
      },
      unavailable: [],
    }));

    const selectCharacterGraphContext = vi.fn(async () => ({
      status: 'available' as const,
      projectId: 'p1',
      context: selectedContext,
      options: { horizons: [], times: [], viewpoints: [] },
    }));

    const readCardTemporalState = vi.fn(async (req: any) => {
      if (req.cardId === 'card-rule') {
        const earlyCostAssertion = {
          id: 'assert-early-actual',
          subjectId: 'subj-rule',
          subjectType: 'rule',
          domain: 'world-fact' as const,
          time: {
            domain: { workId: 'w-1', domainId: 'main-timeline', revision: 3 },
            original: { rawText: '星历20', precision: 'ordinal' as const },
            value: { kind: 'exact' as const, tick: '20', quantum: '1' },
            basisRefs: [],
            source: {} as any,
          },
          patch: {
            id: 'p-rep-early',
            subjectId: 'subj-rule',
            // 故意让旧版记录序 storyTime (99) 晚于后续断言 (10)，且字符串 '20' 按字典序晚于 '100'，
            // 用于验证 UI 严格保留后端给出的 field.history 原生顺序，绝不按 storyTime 或字典序重排
            storyTime: 99,
            axis: 'physical' as const,
            op: 'replace' as const,
            path: '/penalty/cost',
            value: '短暂眩晕',
            source: 'derived' as const,
            summary: '初次跃迁仅表现为短暂眩晕',
          },
          evidence: {} as any,
          participants: [],
          direction: 'unknown' as const,
          contradicts: [],
          generation: 1,
          recipeId: 'r-1',
        };
        const latestCostAssertion = {
          id: 'assert-replace-1',
          subjectId: 'subj-rule',
          subjectType: 'rule',
          domain: 'world-fact' as const,
          time: {
            domain: { workId: 'w-1', domainId: 'main-timeline', revision: 3 },
            original: { rawText: '星历100', precision: 'ordinal' as const },
            value: { kind: 'exact' as const, tick: '100', quantum: '1' },
            basisRefs: [],
            source: {} as any,
          },
          patch: {
            id: 'p-rep-1',
            subjectId: 'subj-rule',
            storyTime: 10,
            axis: 'physical' as const,
            op: 'replace' as const,
            path: '/penalty/cost',
            value: '记忆磨损',
            source: 'derived' as const,
            summary: '连续跃迁代价确认为记忆磨损',
          },
          evidence: {} as any,
          participants: [],
          direction: 'unknown' as const,
          contradicts: [],
          generation: 1,
          recipeId: 'r-1',
        };
        // 无任何关系图节点的非角色卡（rule）：照常返回 partial 实际状态（含有序 field.history、顶层记录集合与 evidenceOnly + gaps）
        return {
          requestId: req.requestId,
          context: req.context,
          work: { sourceReads: 2, nodes: 0, edges: 0 },
          status: 'partial' as const,
          scope: {
            workId: 'w-1',
            h: {
              kind: 'chapter-bounded' as const,
              targetEpisodeId: 'ep-1',
              targetChapterId: 'ch-1',
              targetOrdinal: 1,
              includeTargetPreEdit: false,
              includeTargetPublished: true,
            },
            t: {
              kind: 'actual-ordinal-bound' as const,
              ordinalDomainRef: actualOrdinalDomainRef,
              point: '100',
            },
            pov: { kind: 'reader' as const },
          },
          identity: {
            cardId: 'card-rule',
            cardType: 'rule' as const,
            subjectId: 'subj-rule',
            subjectType: 'rule',
          },
          fields: [
            {
              subjectId: 'subj-rule',
              domain: 'world-fact' as const,
              path: '/penalty/cost',
              state: { penalty: { cost: '记忆磨损' } },
              history: [earlyCostAssertion, latestCostAssertion],
              conflicts: [],
              issueCount: 0,
            },
          ],
          history: [
            latestCostAssertion,
            earlyCostAssertion,
            {
              id: 'assert-remove-1',
              subjectId: 'subj-rule',
              subjectType: 'rule',
              domain: 'world-fact' as const,
              patch: {
                id: 'p-rem-1',
                subjectId: 'subj-rule',
                storyTime: 12,
                axis: 'physical' as const,
                op: 'remove' as const,
                path: '/penalty/cooldown',
                source: 'derived' as const,
                summary: '移除旧冷却传言',
              },
              evidence: {} as any,
              participants: [],
              direction: 'unknown' as const,
              contradicts: ['assert-replace-1'],
              generation: 1,
              recipeId: 'r-1',
            },
          ],
          evidenceOnly: [
            {
              id: 'assert-ev-only-1',
              subjectId: 'subj-rule',
              subjectType: 'rule',
              domain: 'world-fact' as const,
              patch: {
                id: 'p-ev-1',
                subjectId: 'subj-rule',
                storyTime: 15,
                axis: 'cognitive' as const,
                op: 'replace' as const,
                path: '/rumor/origin',
                value: '古遗迹铭文',
                source: 'derived' as const,
              },
              evidence: {} as any,
              participants: [],
              direction: 'unknown' as const,
              contradicts: [],
              generation: 1,
              recipeId: 'r-1',
            },
          ],
          evidence: [
            {
              assertionId: 'assert-replace-1',
              evidence: {
                id: 'ev-rule-1',
                sourceRef: 'src-1',
                sourceRevision: 'src-rev-1',
                qualificationKey: 'qk-1',
                role: 'support' as const,
                status: 'current' as const,
                navigationRef: 'nav-handle-1',
                excerpt: '第三次折跃后，她的童年记忆彻底消散。',
              },
            },
          ],
          gaps: ['card-history-truncated'],
          truncated: true,
        };
      }
      return {
        requestId: req.requestId,
        context: req.context,
        work: { sourceReads: 1, nodes: 0, edges: 0 },
        status: 'unavailable' as const,
        reason: 'actual-time-required',
      };
    });

    const readCharacterGraphCharacters = vi.fn(async () => ({
      projectId: 'p1',
      characters: [
        {
          nodeId: 'n-char',
          card: { id: 'protagonist', name: '琉璃月', type: 'character' as const },
        },
      ],
      unmappedCharacters: [],
    }));

    const queryCharacterGraph = vi.fn(async ({ requestId }: { requestId: string }) => ({
      requestId,
      context: selectedContext,
      completeness: 'complete' as const,
      nodes: [],
      edges: [],
    }));

    const cancelCharacterGraphRead = vi.fn(async () => undefined);

    (window as any).closureDesktop = {
      world: { worldOverview, worldSubjectDetail },
      characterGraph: {
        readCharacterGraphSelectionOptions,
        selectCharacterGraphContext,
        readCardTemporalState,
        readCharacterGraphCharacters,
        queryCharacterGraph,
        cancelCharacterGraphRead,
      },
    };

    const { container, rerender } = render(<SettingPage />);

    // 1. 选中无任何关系图节点的非角色卡（card-rule）：
    //    确认通用 readCardTemporalState 照常执行（不依赖图节点映射），且携带真实 GraphContext 与 CARD_TEMPORAL_STATE_LIMITS
    await act(async () => {
      fireEvent.click(container.querySelector('[data-setting-card-id="card-rule"]')!);
    });
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(readCardTemporalState).toHaveBeenCalledWith(
      expect.objectContaining({
        context: selectedContext,
        cardId: 'card-rule',
        budget: { maxWork: 1200, maxAssertions: 128, maxTokens: 16000 },
      }),
    );
    expect(container.querySelector('[data-card-temporal-state-status="partial"]')).not.toBeNull();
    expect(container.querySelector('[data-card-temporal-state-incomplete-warning]')).not.toBeNull();
    expect(container.querySelector('[data-card-temporal-state-truncated="true"]')).not.toBeNull();
    expect(
      container.querySelector('[data-card-temporal-state-gap="card-history-truncated"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-card-temporal-field-path="/penalty/cost"]'),
    ).not.toBeNull();
    // 确认各字段下的 field.history 严格保持后端给出的原生实际时间顺序，且渲染真实字符串 tick，绝不按 storyTime (99 vs 10) 重排
    const fieldHistoryItems = Array.from(
      container.querySelectorAll(
        '[data-card-temporal-field-history-list="/penalty/cost"] [data-card-temporal-assertion]',
      ),
    );
    expect(fieldHistoryItems.map((el) => el.getAttribute('data-card-temporal-assertion'))).toEqual([
      'assert-early-actual',
      'assert-replace-1',
    ]);
    const fieldHistoryTimes = Array.from(
      container.querySelectorAll(
        '[data-card-temporal-field-history-list="/penalty/cost"] [data-card-temporal-assertion-time]',
      ),
    );
    expect(
      fieldHistoryTimes.map((el) => el.getAttribute('data-card-temporal-assertion-time')),
    ).toEqual(['main-timeline@r3:20', 'main-timeline@r3:100']);
    // 确认顶层 history 作为已核验断言记录集合展示（含无跨域全序保证说明），且 replace / remove / evidenceOnly 与导航按钮正常渲染
    expect(container.querySelector('[data-card-temporal-state-records]')).not.toBeNull();
    expect(container.querySelector('[data-card-temporal-state-records-notice]')).not.toBeNull();
    expect(container.querySelector('[data-card-temporal-assertion-op="replace"]')).not.toBeNull();
    expect(container.querySelector('[data-card-temporal-assertion-op="remove"]')).not.toBeNull();
    expect(container.querySelector('[data-card-temporal-state-evidence-only]')).not.toBeNull();
    const openEvBtn = container.querySelector(
      '[data-card-temporal-open-evidence="ev-rule-1"]',
    ) as HTMLButtonElement;
    expect(openEvBtn).not.toBeNull();
    expect(openEvBtn.disabled).toBe(false);

    // 2. 选中角色卡（protagonist）：验证 actual-time-required 真实呈现，且角色图查询仅使用已核实的 'n-char'
    await act(async () => {
      fireEvent.click(container.querySelector('[data-setting-card-id="protagonist"]')!);
    });
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(
      container.querySelector('[data-card-temporal-state-unavailable="actual-time-required"]'),
    ).not.toBeNull();
    expect(readCharacterGraphCharacters).toHaveBeenCalledTimes(1);
    expect(queryCharacterGraph).toHaveBeenCalledTimes(1);
    expect(queryCharacterGraph.mock.calls[0][0].focusNodeIds).toEqual(['n-char']);

    // 3. 触发无关重渲染，确认 readCardTemporalState 与 queryCharacterGraph 均不会再次触发
    const callsBeforeRerender = readCardTemporalState.mock.calls.length;
    rerender(<SettingPage />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(readCardTemporalState.mock.calls.length).toBe(callsBeforeRerender);
    expect(queryCharacterGraph).toHaveBeenCalledTimes(1);
  });
});
