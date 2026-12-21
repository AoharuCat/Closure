import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OverviewPage } from '../src/features/overview/OverviewPage';
import { useAppStore } from '../src/shared/store/appStore';
import { GENRE_TAXONOMY, filterGenreTaxonomyForContentMode } from '@closure/shared-contracts';
import { translate } from '../src/shared/i18n/useI18n';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';

vi.mock('../src/shared/api/git', () => ({
  gitIsRepo: vi.fn(async () => false),
  gitLog: vi.fn(async () => []),
  gitCreateNode: vi.fn(async () => undefined),
  gitStatusCount: vi.fn(async () => 0),
}));

// E9.4 W1：总览页类型库轴分组选择器。PLAYBOOK_GENRE_QUICK_PICKS 六值硬编码退役后，
// quick-pick 折叠区 = GENRE_TAXONOMY 五轴分组 chips（few 轴排前 / 点击去重追加 /
// 已选高亮含 aliases 归位 / 词表外自由值无轴照常显示——findGenreAxisOfValue miss 合法）。
describe('总览页类型库轴分组选择器（E9.4 W1）', () => {
  const setBrief = (genre_tags: string[]) => {
    useAppStore.setState({
      creativeFields: {
        creative_brief: {
          rawRequirement: '灵感',
          genre_tags,
          commitments: [],
        },
      },
    } as any);
  };

  const readTags = (): string[] =>
    (useAppStore.getState().creativeFields as any).creative_brief.genre_tags;

  // M-P1-27：立项定位与分卷规划盘默认折叠，先展开立项盘再展开类型库轴分组。
  const renderOverview = () => {
    const view = render(<OverviewPage />);
    fireEvent.click(screen.getByTestId('overview-deck-toggle-btn'));
    fireEvent.click(
      screen.getByRole('button', {
        name: translate('en-US', 'overview.contractGenreTagsTaxonomy'),
      }),
    );
    return view;
  };

  beforeEach(() => {
    localStorage.clear();
    useAppStore.setState({
      currentProject: {
        projectId: 'project-a',
        name: 'Project A',
        path: '/project-a',
        type: 'novel',
      },
      creativeFields: {},
      novelChapters: [],
      projectWordCount: 0,
      openFiles: [],
      projectWritingRulesByPath: {},
    } as any);
    (window as any).closureDesktop = {
      project: { saveProjectMeta: vi.fn(async () => undefined) },
      fs: { wordCount: vi.fn(async () => 0) },
    };
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('轴分组渲染：默认全年龄模式渲染非成人词条，R18 专属词条默认隐藏', () => {
    setBrief([]);
    renderOverview();

    const defaultAxes = filterGenreTaxonomyForContentMode({ allowAdult: false });
    for (const axis of defaultAxes) {
      const label = translate(
        'en-US',
        `overview.genreAxis${axis.key[0].toUpperCase()}${axis.key.slice(1)}`,
      );
      expect(screen.getByText(label), `轴 ${axis.key} 标签缺失`).toBeTruthy();
      for (const entry of axis.values) {
        expect(
          screen.getByRole('button', { name: entry.value }),
          `${axis.key}/${entry.value} chip 缺失`,
        ).toBeTruthy();
      }
    }

    const adultEntries = GENRE_TAXONOMY.flatMap((axis) => axis.values.filter((v) => v.adultOnly));
    expect(adultEntries.length).toBeGreaterThan(0);
    for (const adultEntry of adultEntries) {
      expect(
        screen.queryByRole('button', { name: adultEntry.value }),
        `默认全年龄模式下成人词条 ${adultEntry.value} 应隐藏`,
      ).toBeNull();
    }
  });

  it('pickHint=few 轴排前（取向/创作性质先于题材域）', () => {
    setBrief([]);
    const { container } = renderOverview();

    const labels = [...container.querySelectorAll('.overview-contract-quickpick-axis-label')].map(
      (el) => el.textContent,
    );
    expect(labels.indexOf(translate('en-US', 'overview.genreAxisOrientation'))).toBeLessThan(
      labels.indexOf(translate('en-US', 'overview.genreAxisDomain')),
    );
    expect(labels.indexOf(translate('en-US', 'overview.genreAxisCreation'))).toBeLessThan(
      labels.indexOf(translate('en-US', 'overview.genreAxisDomain')),
    );
    // few 两轴在最前两位（few 组内保定义序：orientation → creation）
    expect(labels[0]).toBe(translate('en-US', 'overview.genreAxisOrientation'));
    expect(labels[1]).toBe(translate('en-US', 'overview.genreAxisCreation'));
  });

  it('点击 chip 去重追加 genre_tags；重复点击与已选值点击均 no-op', () => {
    setBrief(['悬疑', '自创脑洞']);
    renderOverview();

    fireEvent.click(screen.getByRole('button', { name: '玄幻' }));
    expect(readTags()).toEqual(['悬疑', '自创脑洞', '玄幻']);

    // 已选值再点（去重 no-op）+ 新增值重复点（追加后不再加）
    fireEvent.click(screen.getByRole('button', { name: '悬疑' }));
    fireEvent.click(screen.getByRole('button', { name: '玄幻' }));
    expect(readTags()).toEqual(['悬疑', '自创脑洞', '玄幻']);
  });

  // CR-8（9.4 CR 批）：值族替换——点击轴 chip 先移除 tags 中该值的同族项（value + 全部 aliases）
  // 再写入 value，防「alias 与 canonical 并存双写」（tags 含旧复合值 玄幻仙侠 时点 仙侠）。
  it('CR-8：点击轴 chip 替换同族 alias（tags 含 玄幻仙侠 点 仙侠 → 移除旧复合值写 canonical，无双写）', () => {
    setBrief(['悬疑', '玄幻仙侠', '衍生']);
    renderOverview();

    fireEvent.click(screen.getByRole('button', { name: '仙侠' }));
    // 玄幻仙侠（同族 alias）被移除，仙侠 canonical 写入；其他轴值（悬疑/衍生）不受影响。
    expect(readTags()).toEqual(['悬疑', '衍生', '仙侠']);
    expect(readTags().filter((t) => t === '玄幻仙侠' || t === '仙侠')).toHaveLength(1);
  });

  it('CR-8：同族 alias 替换不吞其他值；已选 canonical 点击仍 no-op（不重排）', () => {
    setBrief(['都市职场']);
    renderOverview();

    fireEvent.click(screen.getByRole('button', { name: '都市' }));
    expect(readTags()).toEqual(['都市']);
    // canonical 已选再点 → no-op（顺序不变，不因族过滤重排）。
    fireEvent.click(screen.getByRole('button', { name: '都市' }));
    expect(readTags()).toEqual(['都市']);
  });

  // CR-13（9.4 CR 批）：chips 选中语义（cursor default 与可点矛盾的可访问性面）——aria-pressed。
  it('CR-13：已选 chips 带 aria-pressed 选中语义（未选 false / 已选 true）', () => {
    setBrief(['悬疑', '玄幻仙侠']);
    renderOverview();

    const chip = (name: string) => screen.getByRole('button', { name });
    expect(chip('悬疑')).toHaveAttribute('aria-pressed', 'true');
    // 玄幻仙侠（alias）点亮 仙侠 chip → aria-pressed 同步 true（CR-10 值族共享 → 玄幻 同步 true）。
    expect(chip('仙侠')).toHaveAttribute('aria-pressed', 'true');
    expect(chip('玄幻')).toHaveAttribute('aria-pressed', 'true');
    expect(chip('奇幻')).toHaveAttribute('aria-pressed', 'false');
    expect(chip('爽文')).toHaveAttribute('aria-pressed', 'false');
  });

  it('已选高亮：词表值命中 + alias 归位（旧复合值/异称点亮对应词表值）', () => {
    setBrief(['悬疑', '玄幻仙侠', '衍生']);
    const { container } = renderOverview();

    const chip = (name: string) =>
      [...container.querySelectorAll('.overview-contract-quickpick-item')].find(
        (el) => el.textContent === name,
      );
    expect(chip('悬疑')).toHaveAttribute('aria-pressed', 'true');
    // 玄幻仙侠（alias）→ 仙侠 词表值高亮；CR-10 值族共享 alias 后 玄幻 同族 canonical 也点亮
    // （同 playbook-xianxia 复合域的归位展示——两值都属该族）。
    expect(chip('仙侠')).toHaveAttribute('aria-pressed', 'true');
    expect(chip('玄幻')).toHaveAttribute('aria-pressed', 'true');
    // 衍生（alias）→ 同人 词表值高亮
    expect(chip('同人')).toHaveAttribute('aria-pressed', 'true');
    // 邻近未选值不高亮。
    expect(chip('奇幻')).toHaveAttribute('aria-pressed', 'false');
  });

  it('词表外自由值无轴照常显示（inline chips 在场不炸、无轴归属）', () => {
    setBrief(['自创脑洞', '悬疑']);
    const { container } = renderOverview();

    // inline chips 区（overview-contract-chip）照常显示自由值与词表值
    const inlineTexts = [...container.querySelectorAll('.overview-contract-chip')].map((el) =>
      el.textContent?.replace('×', '').trim(),
    );
    expect(inlineTexts).toContain('自创脑洞');
    expect(inlineTexts).toContain('悬疑');
    // 轴分组区不因自由值报错：五轴行全部渲染
    expect(container.querySelectorAll('.overview-contract-quickpick-axis')).toHaveLength(
      GENRE_TAXONOMY.length,
    );
  });

  // Oil UI: visible add controls must retain the original field-update contract.
  it('添加标签按钮拒绝空白、去重并保留创作要求与承诺', async () => {
    const brief = {
      rawRequirement: '保留这段创作要求',
      genre_tags: ['悬疑'],
      commitments: [{ type: 'tone', content: '保留叙事承诺' }],
    };
    useAppStore.setState({ creativeFields: { creative_brief: brief } });
    render(<OverviewPage />);
    fireEvent.click(screen.getByTestId('overview-deck-toggle-btn'));
    const input = screen.getByRole('textbox', { name: 'Add tag' });
    const add = screen.getByRole('button', { name: 'Add tag' });
    expect(add).toBeDisabled();
    fireEvent.change(input, { target: { value: '   ' } });
    expect(add).toBeDisabled();
    fireEvent.change(input, { target: { value: '  自创脑洞  ' } });
    await userEvent.click(add);
    expect(readTags()).toEqual(['悬疑', '自创脑洞']);
    expect(input).toHaveValue('');
    expect(add).toBeDisabled();
    expect(useAppStore.getState().creativeFields.creative_brief).toMatchObject({
      rawRequirement: brief.rawRequirement,
      commitments: brief.commitments,
    });

    fireEvent.change(input, { target: { value: '悬疑' } });
    await userEvent.click(add);
    expect(readTags()).toEqual(['悬疑', '自创脑洞']);
  });

  it('添加规则按钮可用键盘激活，删除只移除指定规则并保留世界字段', async () => {
    useAppStore.setState({
      creativeFields: {
        world_setting: {
          era: '近未来',
          rules: ['保留原世界规则'],
          world_constitution: ['不可逆转时间'],
        },
      },
    });
    const readWorld = () =>
      useAppStore.getState().creativeFields.world_setting as {
        era: string;
        rules: string[];
        world_constitution: string[];
      };
    render(<OverviewPage />);
    fireEvent.click(screen.getByTestId('overview-contract-toggle-btn'));
    fireEvent.click(screen.getByTestId('overview-rule-add-open-btn'));
    const input = screen.getByRole('textbox', { name: 'Add rule' });
    const add = screen.getByTestId('overview-rule-add-submit-btn');
    expect(add).toBeDisabled();
    fireEvent.change(input, { target: { value: '  魔法有代价  ' } });
    add.focus();
    await userEvent.keyboard('{Enter}');
    expect(readWorld()).toEqual({
      era: '近未来',
      rules: ['保留原世界规则'],
      world_constitution: ['不可逆转时间', '魔法有代价'],
    });
    expect(screen.queryByTestId('overview-rule-new-input')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Remove 魔法有代价' }));
    expect(readWorld()).toEqual({
      era: '近未来',
      rules: ['保留原世界规则'],
      world_constitution: ['不可逆转时间'],
    });
  });

  it.each([
    { inputName: 'Add tag', field: 'creative_brief' as const, key: 'genre_tags' as const },
    { inputName: 'Add rule', field: 'world_setting' as const, key: 'world_constitution' as const },
  ])(
    '$inputName：输入法候选 Enter 不提交，完成后 Enter 恰好追加一次',
    ({ inputName, field, key }) => {
      useAppStore.setState({
        creativeFields: {
          creative_brief: { rawRequirement: '灵感', genre_tags: [], commitments: [] },
          world_setting: { world_constitution: [] },
        },
      });
      const readValues = () =>
        (useAppStore.getState().creativeFields[field] as Record<string, string[]>)[key];
      render(<OverviewPage />);
      const isRule = field === 'world_setting';
      if (field === 'creative_brief') {
        fireEvent.click(screen.getByTestId('overview-deck-toggle-btn'));
      } else {
        fireEvent.click(screen.getByTestId('overview-contract-toggle-btn'));
        fireEvent.click(screen.getByTestId('overview-rule-add-open-btn'));
      }
      const input = screen.getByRole('textbox', { name: inputName });
      fireEvent.change(input, { target: { value: '中文候选' } });
      fireEvent.keyDown(input, {
        key: 'Enter',
        code: 'Enter',
        ctrlKey: isRule,
        isComposing: true,
      });
      expect(readValues()).toEqual([]);
      expect(input).toHaveValue('中文候选');
      fireEvent.keyDown(input, {
        key: 'Enter',
        code: 'Enter',
        ctrlKey: isRule,
        isComposing: false,
      });
      expect(readValues()).toEqual(['中文候选']);
      if (isRule) {
        expect(screen.queryByTestId('overview-rule-new-input')).toBeNull();
      } else {
        expect(input).toHaveValue('');
        fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' });
        expect(readValues()).toEqual(['中文候选']);
      }
    },
  );

  it('Fluent 标签的鼠标与 Delete 移除只作用于对应值，键盘焦点交给相邻标签', async () => {
    setBrief(['悬疑', '自由标签', '保留标签']);
    // Fluent's tag focus handoff requires the same provider as the real app.
    render(
      <ClosureFluentProvider>
        <OverviewPage />
      </ClosureFluentProvider>,
    );
    fireEvent.click(screen.getByTestId('overview-deck-toggle-btn'));
    const tags = screen.getByRole('toolbar', {
      name: translate('en-US', 'overview.contractGenreTags'),
    });
    // jsdom has no layout: Tabster otherwise sees every tag as display:none.
    vi.spyOn(document.body, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 1100, 800));
    for (const tag of within(tags).getAllByRole('button')) {
      Object.defineProperty(tag, 'offsetParent', { configurable: true, value: tags });
    }
    await userEvent.click(within(tags).getByRole('button', { name: 'Remove 悬疑' }));
    expect(readTags()).toEqual(['自由标签', '保留标签']);
    const freeTag = within(tags).getByRole('button', { name: 'Remove 自由标签' });
    freeTag.focus();
    await userEvent.keyboard('{Delete}');
    expect(readTags()).toEqual(['保留标签']);
    expect(within(tags).getByRole('button', { name: 'Remove 保留标签' })).toHaveFocus();
  });
});

// ── i18n 穷尽守卫（mirror creativeTabsI18n.test 先例）──
// OverviewPage 以 t(`overview.genreAxis${Key}`) 渲染轴标签，GENRE_TAXONOMY 加轴而
// i18n 漏登时缺键回落裸键名。断言两 locale 每轴都有非空 label。
describe('genre 轴标签 i18n 穷尽守卫', () => {
  const axisLabelKey = (key: string) => `overview.genreAxis${key[0].toUpperCase()}${key.slice(1)}`;

  for (const locale of ['zh-CN', 'en-US']) {
    it(`${locale}：五轴 label 全登记（非裸键名、非空）`, () => {
      expect(GENRE_TAXONOMY.length).toBeGreaterThan(0);
      for (const axis of GENRE_TAXONOMY) {
        const key = axisLabelKey(axis.key);
        const label = translate(locale, key);
        expect(label, `${locale} 缺 ${key}（选择器会显裸键名）`).not.toBe(key);
        expect(label.trim().length, `${locale} ${key} label 不得为空白`).toBeGreaterThan(0);
      }
    });
  }
});
