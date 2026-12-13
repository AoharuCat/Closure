import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadYamlDocument as parseYaml } from '../src/shared/utils/yaml';
import {
  createDefaultLeaderPersonaConfig,
  createDefaultWritingRulesConfig,
} from '@closure/shared-contracts';
import { OverviewPage, allocateVolumeChapters } from '../src/features/overview/OverviewPage';
import { NewProjectDialog } from '../src/shared/components/NewProjectDialog';
import { SettingsDialog } from '../src/shared/components/SettingsDialog';
import { LeaderPersonaCardGroup } from '../src/shared/components/settings/LeaderPersonaCardGroup';
import { translate } from '../src/shared/i18n/useI18n';
import {
  buildClosureTemplatePrompt,
  buildNekoLiuliTemplatePrompt,
} from '../src/shared/store/agentSettingsSlice';
import { useAppStore } from '../src/shared/store/appStore';
import { useConfirmStore } from '../src/shared/store/confirmStore';
import { normalizeProjectPathForCompare } from '../src/shared/store/projectRunBusy';
import { useToastStore } from '../src/shared/store/toastStore';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';

vi.mock('../src/shared/api/git', () => ({
  gitIsRepo: vi.fn(async () => false),
  gitLog: vi.fn(async () => []),
  gitCreateNode: vi.fn(async () => undefined),
  gitStatusCount: vi.fn(async () => 0),
}));

const PROJECT_PATH = '/wave3a-project';
const NORM_PROJECT_KEY = normalizeProjectPathForCompare(PROJECT_PATH);

describe('Wave 3A：新建项目尺度、总览立项盘、六大防写崩护栏与主 Agent 对话人设', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
    }));
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );

    useConfirmStore.setState({
      confirmOpen: false,
      confirmOptions: null,
      confirmResolve: null,
    });
    useToastStore.setState({ toasts: [] });

    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: {
        projectId: 'proj-w3a',
        name: '测试网文工程',
        path: PROJECT_PATH,
        type: 'novel',
      },
      projectDocumentHydrated: true,
      creativeFields: {
        creative_brief: {
          rawRequirement: '初始灵感',
          genre_tags: [],
          commitments: [],
        },
        world_setting: {},
        outline: { phases: [] },
        episode_outlines: [],
      },
      fieldMetadata: {},
      novelChapters: [],
      projectWordCount: 0,
      openFiles: [],
      activeFilePath: null,
      activeSessionRunning: false,
      agentRunStates: {},
      globalLeaderPersona: createDefaultLeaderPersonaConfig(),
      projectLeaderPersonaByPath: {},
      leaderPersonaSaveError: null,
      projectWritingRulesByPath: {},
    } as any);

    (window as any).closureDesktop = {
      project: {
        saveProjectMeta: vi.fn(async () => ({ ok: true })),
        createProjectDirectory: vi.fn(async (_parent: string, name: string) => `/projects/${name}`),
        pickProjectDirectory: vi.fn(async () => null),
        pickCoverImage: vi.fn(async () => null),
        copyCoverImage: vi.fn(async () => undefined),
        ensureProjectRegistration: vi.fn(async () => ({ projectId: 'new-p1' })),
      },
      fs: { wordCount: vi.fn(async () => 0) },
      setting: {
        initProjectContentMode: vi.fn(async (_dir: string, mode: 'all_ages' | 'r18') => ({
          ok: true,
          rules: createDefaultWritingRulesConfig({
            bookDistributionProfile: mode === 'r18' ? 'adult_native_r18' : 'public_serialized',
          }),
        })),
      },
    };
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('NewProjectDialog：默认全年龄（public_serialized），选择 R18 时初始化 adult_native_r18 与分级元数据', async () => {
    const openProject = vi.fn(async () => ({ opened: true }));
    const onClose = vi.fn();
    useAppStore.setState({ openProject } as any);

    render(<NewProjectDialog onClose={onClose} />);

    const allAgesRadio = screen.getByRole('radio', { name: /全年龄（常规连载）/ });
    const r18Radio = screen.getByRole('radio', { name: /R18（成人向创作）/ });
    expect(allAgesRadio).toHaveAttribute('aria-checked', 'true');
    expect(r18Radio).toHaveAttribute('aria-checked', 'false');

    await userEvent.click(r18Radio);
    expect(r18Radio).toHaveAttribute('aria-checked', 'true');

    await userEvent.type(screen.getByPlaceholderText('项目名称'), '深渊狂想');
    const createBtn = screen.getByRole('button', { name: '创建' });
    // P1-04: R18 creation requires explicit 18+ adult rail confirmation before enabling Create.
    expect(createBtn).toBeDisabled();
    await userEvent.click(screen.getByTestId('new-project-r18-age-confirm'));
    expect(createBtn).not.toBeDisabled();
    await userEvent.click(createBtn);

    expect((window as any).closureDesktop.setting.initProjectContentMode).toHaveBeenCalledWith(
      '/projects/深渊狂想',
      'r18',
    );
    expect((window as any).closureDesktop.project.saveProjectMeta).toHaveBeenCalledWith(
      '/projects/深渊狂想',
      expect.objectContaining({
        name: '深渊狂想',
        projectContentRating: 'r18',
        contentRating: expect.objectContaining({ sex: 'S4', violence: 'V2', r18: true }),
      }),
    );

    const storedKey = normalizeProjectPathForCompare('/projects/深渊狂想');
    expect(
      useAppStore.getState().projectWritingRulesByPath[storedKey]?.bookDistributionProfile,
    ).toBe('adult_native_r18');
  });

  it('OverviewPage 三模式切换：全年龄 ↔ 双轨直接切换；全年龄 ↔ R18 必弹二次确认且 100% 保留既有章节', async () => {
    const chaptersSnapshot = [
      {
        id: 'ch-1',
        title: '第一章 风起',
        sortOrder: 1,
        sections: [{ contentFile: 'chapters/1.md' }],
      },
      {
        id: 'ch-2',
        title: '第二章 暗涌',
        sortOrder: 2,
        sections: [{ contentFile: 'chapters/2.md' }],
      },
    ];
    useAppStore.setState({ novelChapters: chaptersSnapshot } as any);

    render(
      <ClosureFluentProvider>
        <OverviewPage />
      </ClosureFluentProvider>,
    );
    fireEvent.click(screen.getByTestId('overview-deck-toggle-btn'));

    const publicCard = screen.getByRole('radio', { name: /全年龄 · 大众合规连载/ });
    const dualCard = screen.getByRole('radio', { name: /双轨制 · 主线合规 \+ 解限番外/ });
    const r18Card = screen.getByRole('radio', { name: /原生 R18 · 整书无删减创作/ });
    expect(publicCard).toHaveAttribute('aria-checked', 'true');

    // 同属 all_ages 边界：全年龄 -> 双轨制，无需二次确认弹窗直接生效
    await userEvent.click(dualCard);
    expect(
      useAppStore.getState().projectWritingRulesByPath[NORM_PROJECT_KEY]?.bookDistributionProfile,
    ).toBe('dual_track_hybrid');
    expect(screen.queryByTestId('confirm-content-mode-switch')).toBeNull();

    // 跨档切换：双轨（全年龄底座） -> 原生 R18，弹出二次确认弹窗
    await userEvent.click(r18Card);
    expect(screen.getByTestId('confirm-content-mode-switch')).toBeTruthy();
    expect(screen.getByText(/当前共 2 章/)).toBeTruthy();
    // 未点确认前，store 保持原档位不变
    expect(
      useAppStore.getState().projectWritingRulesByPath[NORM_PROJECT_KEY]?.bookDistributionProfile,
    ).toBe('dual_track_hybrid');

    // 点取消：保持原档位
    await userEvent.click(screen.getByTestId('cancel-content-mode-switch'));
    expect(screen.queryByTestId('confirm-content-mode-switch')).toBeNull();
    expect(
      useAppStore.getState().projectWritingRulesByPath[NORM_PROJECT_KEY]?.bookDistributionProfile,
    ).toBe('dual_track_hybrid');

    // 再次点击 R18 并点确认：执行切换，且已有章节原封不动
    await userEvent.click(r18Card);
    await userEvent.click(screen.getByTestId('confirm-content-mode-switch'));
    expect(
      useAppStore.getState().projectWritingRulesByPath[NORM_PROJECT_KEY]?.bookDistributionProfile,
    ).toBe('adult_native_r18');
    expect(useAppStore.getState().novelChapters).toEqual(chaptersSnapshot);

    // 反向跨档：原生 R18 -> 全年龄大众连载，同样要求二次确认并保留全部章节
    await userEvent.click(publicCard);
    expect(screen.getByTestId('confirm-content-mode-switch')).toBeTruthy();
    await userEvent.click(screen.getByTestId('confirm-content-mode-switch'));
    expect(
      useAppStore.getState().projectWritingRulesByPath[NORM_PROJECT_KEY]?.bookDistributionProfile,
    ).toBe('public_serialized');
    expect(useAppStore.getState().novelChapters).toEqual(chaptersSnapshot);
  });

  it('OverviewPage 五维流派词表联动：public_serialized 隐藏成人词条，R18 与双轨模式完整开放可选', async () => {
    render(
      <ClosureFluentProvider>
        <OverviewPage />
      </ClosureFluentProvider>,
    );
    fireEvent.click(screen.getByTestId('overview-deck-toggle-btn'));

    // 展开类型库轴分组折叠面板
    fireEvent.click(
      screen.getByRole('button', {
        name: translate('zh-CN', 'overview.contractGenreTagsTaxonomy'),
      }),
    );
    expect(screen.queryByRole('button', { name: '禁忌背德' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'ABO信息素' })).toBeNull();
    expect(screen.queryByRole('button', { name: '纯欲高张力' })).toBeNull();

    // 切换到双轨模式后解锁成人专属词条
    await userEvent.click(screen.getByRole('radio', { name: /双轨制 · 主线合规 \+ 解限番外/ }));
    const aboBtn = screen.getByRole('button', { name: 'ABO信息素' });
    expect(aboBtn).toBeTruthy();
    await userEvent.click(aboBtn);
    expect((useAppStore.getState().creativeFields.creative_brief as any).genre_tags).toContain(
      'ABO信息素',
    );
  });

  it('OverviewPage 叙事视角与主角聚焦：使用可反选 ToggleButton（aria-pressed）支持人称/视角模式/主角聚焦切换与备注落盘', async () => {
    render(<OverviewPage />);
    fireEvent.click(screen.getByTestId('overview-deck-toggle-btn'));

    const firstPersonBtn = screen.getByRole('button', { name: '第一人称（我）' });
    const singleLimitedBtn = screen.getByRole('button', { name: '单主限知' });
    const femaleLeadBtn = screen.getByRole('button', { name: '女主视角' });

    expect(firstPersonBtn).toHaveAttribute('aria-pressed', 'false');
    expect(firstPersonBtn.getAttribute('role')).not.toBe('radio');

    await userEvent.click(firstPersonBtn);
    await userEvent.click(singleLimitedBtn);
    await userEvent.click(femaleLeadBtn);

    expect(firstPersonBtn).toHaveAttribute('aria-pressed', 'true');
    expect(singleLimitedBtn).toHaveAttribute('aria-pressed', 'true');
    expect(femaleLeadBtn).toHaveAttribute('aria-pressed', 'true');

    const notesInput = screen.getByRole('textbox', { name: '视角补充备注' });
    fireEvent.change(notesInput, { target: { value: '全程锚定林知夏主观感官，禁上帝视角剧透' } });

    const brief = useAppStore.getState().creativeFields.creative_brief as any;
    expect(brief.rawRequirement).toBe('初始灵感');
    expect(brief.narrative_perspective).toEqual({
      person: 'first_person',
      pov_mode: 'single_limited',
      protagonist_focus: 'female_lead',
      viewpoint_notes: '全程锚定林知夏主观感官，禁上帝视角剧透',
    });

    // 再次点击已选胶囊可取消限定（aria-pressed 回到 false）
    await userEvent.click(firstPersonBtn);
    expect(firstPersonBtn).toHaveAttribute('aria-pressed', 'false');
    expect(
      (useAppStore.getState().creativeFields.creative_brief as any).narrative_perspective.person,
    ).toBeUndefined();
  });

  it('WP-5 总览无障碍与护栏折叠解耦：coverSaveFailed 双语对等、护栏独立折叠头、radiogroup 方向键焦点漫游与沙盒只读守卫', async () => {
    expect(translate('zh-CN', 'creative.coverSaveFailed')).toBe('封面图片保存失败');
    expect(translate('en-US', 'creative.coverSaveFailed')).toBe('Failed to save cover image');

    const { container } = render(
      <ClosureFluentProvider>
        <OverviewPage />
      </ClosureFluentProvider>,
    );
    fireEvent.click(screen.getByTestId('overview-deck-toggle-btn'));

    // 1. Scale radiogroup 支持方向键焦点漫游（ArrowRight 切到双轨模式）
    const scaleGroup = screen.getByRole('radiogroup', {
      name: translate('zh-CN', 'overviewSetup.scaleSectionTitle'),
    });
    const publicRadio = within(scaleGroup).getByRole('radio', { name: /全年龄 · 大众合规连载/ });
    publicRadio.focus();
    fireEvent.keyDown(scaleGroup, { key: 'ArrowRight' });
    const dualRadio = within(scaleGroup).getByRole('radio', {
      name: /双轨制 · 主线合规 \+ 解限番外/,
    });
    expect(document.activeElement).toBe(dualRadio);
    await act(async () => {
      await Promise.resolve();
    });
    expect(
      useAppStore.getState().projectWritingRulesByPath[NORM_PROJECT_KEY]?.bookDistributionProfile,
    ).toBe('dual_track_hybrid');

    // 2. WorldGuardrailsSection 默认外层+子卡全部折叠，展开后折叠头与启用 Switch 解耦，套用预设保持折叠并给反馈
    const guardrailsToggleBtn = screen.getByTestId('guardrails-section-toggle-btn');
    expect(guardrailsToggleBtn).toHaveAttribute('aria-expanded', 'false');
    expect(
      container.querySelector('[data-guardrail-disclosure="rationalAntagonistAndAntiSycophancy"]'),
    ).toBeNull();

    await userEvent.click(guardrailsToggleBtn);
    expect(guardrailsToggleBtn).toHaveAttribute('aria-expanded', 'true');

    const disclosureA = container.querySelector<HTMLButtonElement>(
      '[data-guardrail-disclosure="rationalAntagonistAndAntiSycophancy"]',
    )!;
    expect(disclosureA).toBeTruthy();
    expect(disclosureA).toHaveAttribute('aria-expanded', 'false');

    // 点击折叠头：展开详情但护栏 Switch 仍保持未启用
    await userEvent.click(disclosureA);
    expect(disclosureA).toHaveAttribute('aria-expanded', 'true');
    expect(
      container.querySelector('#guardrail-body-rationalAntagonistAndAntiSycophancy'),
    ).toBeTruthy();
    expect(
      (useAppStore.getState().creativeFields.world_setting as any)?.world_guardrails
        ?.rationalAntagonistAndAntiSycophancy?.enabled,
    ).toBeUndefined();

    // 套用防崩预设后启用规则但保持所有子卡折叠态，并显示简短反馈徽标
    await userEvent.click(screen.getByTestId('guardrails-apply-preset-btn'));
    expect(
      (useAppStore.getState().creativeFields.world_setting as any)?.world_guardrails
        ?.rationalAntagonistAndAntiSycophancy?.enabled,
    ).toBe(true);
    expect(disclosureA).toHaveAttribute('aria-expanded', 'false');
    expect(
      container.querySelector('#guardrail-body-rationalAntagonistAndAntiSycophancy'),
    ).toBeNull();
    expect(screen.getByTestId('guardrails-applied-feedback')).toBeTruthy();

    // 3. 展开护栏 B 验证最低伏笔数 radiogroup 方向键漫游
    const disclosureB = container.querySelector<HTMLButtonElement>(
      '[data-guardrail-disclosure="reversalThreeConditions"]',
    )!;
    await userEvent.click(disclosureB);
    const foreshadowGroup = screen.getByRole('radiogroup', {
      name: translate('zh-CN', 'overviewSetup.guardB_minForeshadowLabel'),
    });
    fireEvent.keyDown(foreshadowGroup, { key: 'ArrowRight' });
    expect(
      (useAppStore.getState().creativeFields.world_setting as any)?.world_guardrails
        ?.reversalThreeConditions?.minForeshadowCount,
    ).toBe(3);

    // 4. 保留聚光灯导览锚点与沙盒只读守卫
    expect(container.querySelector('[data-tour-target="tour-overview-guardrails"]')).toBeTruthy();
    act(() => {
      useAppStore.setState({
        currentProject: {
          projectId: 'sandbox-1',
          name: '沙盒展示工程',
          path: PROJECT_PATH,
          type: 'novel',
          isSandboxShowcase: true,
        },
      } as any);
    });
    await userEvent.click(screen.getByRole('button', { name: '第一人称（我）' }));
    expect(
      (useAppStore.getState().creativeFields.creative_brief as any).narrative_perspective,
    ).toBeUndefined();
  });

  it('OverviewPage 分卷预计章数切分条：单源直连 outline.phases[]、无硬性上限、预设配比与删非空卷二次确认', async () => {
    expect(allocateVolumeChapters(3, 90, 'even')).toEqual([30, 30, 30]);
    expect(allocateVolumeChapters(3, 90, 'ascending')).toEqual([20, 30, 40]);
    expect(allocateVolumeChapters(3, 90, 'three_act')).toEqual([18, 49, 23]);

    render(<OverviewPage />);
    fireEvent.click(screen.getByTestId('overview-deck-toggle-btn'));

    // 空大纲下一键点击「三段式配比」快速起盘 3 卷 [18, 49, 23]
    await userEvent.click(screen.getByRole('button', { name: '三段式配比' }));
    let phases = (useAppStore.getState().creativeFields.outline as any).phases;
    expect(phases).toHaveLength(3);
    expect(phases.map((p: any) => p.estimated_chapters)).toEqual([18, 49, 23]);

    // 验证大长篇无硬性章数上限（如 1600 章；分卷章数编辑防抖，失焦立即落盘）
    const vol2Input = screen.getByRole('spinbutton', { name: '「第 2 卷」预计章数' });
    fireEvent.change(vol2Input, { target: { value: '1600' } });
    fireEvent.blur(vol2Input);
    phases = (useAppStore.getState().creativeFields.outline as any).phases;
    expect(phases[1].estimated_chapters).toBe(1600);

    // 空卷（第 3 卷无 goal/climax 且无关联细纲/章节）可直接删除
    await userEvent.click(screen.getByRole('button', { name: '删除分卷「第 3 卷」' }));
    expect((useAppStore.getState().creativeFields.outline as any).phases).toHaveLength(2);

    // 给第 1 卷注入阶段目标（成为非空分卷），删除必走二次确认
    act(() => {
      const curr = (useAppStore.getState().creativeFields.outline as any).phases;
      useAppStore.getState().updateField('outline', {
        phases: [{ ...curr[0], goal: '宗门大比破局' }, curr[1]],
      });
    });

    fireEvent.click(screen.getByRole('button', { name: '删除分卷「第 1 卷」' }));
    expect(useConfirmStore.getState().confirmOpen).toBe(true);
    await act(async () => {
      useConfirmStore.getState().resolveConfirm(false);
    });
    expect((useAppStore.getState().creativeFields.outline as any).phases).toHaveLength(2);

    // 二次确认通过后才真正移除该非空分卷
    fireEvent.click(screen.getByRole('button', { name: '删除分卷「第 1 卷」' }));
    expect(useConfirmStore.getState().confirmOpen).toBe(true);
    await act(async () => {
      useConfirmStore.getState().resolveConfirm(true);
    });
    expect((useAppStore.getState().creativeFields.outline as any).phases).toHaveLength(1);
  });

  it('WorldGuardrailsSection：按题材与项目模式自适应显隐、一键套用预设、联动工作台 AI 五问', async () => {
    const sendAgentMessage = vi.fn(async () => undefined);
    const setAgentPanelOpen = vi.fn();
    useAppStore.setState({
      sendAgentMessage,
      setAgentPanelOpen,
      creativeFields: {
        creative_brief: {
          rawRequirement: '修仙升级',
          genre_tags: ['仙侠', '升级流'],
          commitments: [],
        },
        world_setting: {},
        outline: { phases: [] },
      },
    } as any);

    const { container } = render(<OverviewPage />);

    // 默认外层折叠，0 项启用时隐藏计数胶囊与空态摘要条；展开后按流派自适应显隐专项护栏
    const toggleBtn = screen.getByTestId('guardrails-section-toggle-btn');
    expect(toggleBtn).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('guardrails-enabled-count-badge')).toBeNull();
    expect(screen.queryByTestId('guardrails-summary-strip')).toBeNull();
    await userEvent.click(toggleBtn);

    // 仙侠+升级流自动挂载战力与换地图专项，隐藏同人/情感专项
    expect(container.querySelector('[data-guardrail-module="powerAndMapGuard"]')).toBeTruthy();
    expect(container.querySelector('[data-guardrail-module="romanceAndPersonaGuard"]')).toBeNull();
    expect(container.querySelector('[data-guardrail-module="canonAndRuleGuard"]')).toBeNull();

    // 切换题材为同人+规则怪谈，自动挂载因果连锁与真规则专项
    act(() => {
      useAppStore.setState({
        creativeFields: {
          ...useAppStore.getState().creativeFields,
          creative_brief: {
            rawRequirement: '同人怪谈',
            genre_tags: ['同人', '规则怪谈'],
            commitments: [],
          },
        },
      } as any);
    });
    expect(container.querySelector('[data-guardrail-module="canonAndRuleGuard"]')).toBeTruthy();

    // 一键套用预设写入 world_setting.world_guardrails，并保持所有子卡折叠
    await userEvent.click(screen.getByTestId('guardrails-apply-preset-btn'));
    const guardrails = (useAppStore.getState().creativeFields.world_setting as any)
      .world_guardrails;
    expect(guardrails?.rationalAntagonistAndAntiSycophancy?.enabled).toBe(true);
    expect(guardrails?.reversalThreeConditions?.enabled).toBe(true);
    expect(guardrails?.antiDeusExMachinaAndSanderson?.enabled).toBe(true);
    expect(guardrails?.canonAndRuleGuard?.enabled).toBe(true);
    expect(screen.getByTestId('guardrails-enabled-count-badge')).toBeTruthy();
    expect(container.querySelector('.overview-guardrail-card__body')).toBeNull();

    // 请 AI 帮我定规打开右侧工作台并发送白话引导消息（不暴露内部技能名）
    await userEvent.click(screen.getByTestId('guardrails-ask-ai-btn'));
    expect(setAgentPanelOpen).toHaveBeenCalledWith(true);
    expect(sendAgentMessage).toHaveBeenCalledTimes(1);
    expect(sendAgentMessage.mock.calls[0][0]).not.toContain('anti-collapse-guardrails-method');
    expect(sendAgentMessage.mock.calls[0][0]).toContain('防写崩护栏');
  });

  it('SettingsDialog 独立「对话人设」页：搜索「可露希尔」/「琉璃幻梦」直达 settings.persona，且「模型分工」首屏干净并支持一键胶囊跳转', async () => {
    render(
      <ClosureFluentProvider>
        <SettingsDialog open={true} onClose={() => {}} />
      </ClosureFluentProvider>,
    );

    const searchInput = screen.getByRole('textbox', { name: '搜索设置页面' });
    const nav = screen.getByRole('navigation');

    // 搜索「可露希尔」：命中独立「对话人设（settings.persona）」，过滤无关页且不再混入「模型分工（settings.agent）」
    fireEvent.change(searchInput, { target: { value: '可露希尔' } });
    expect(
      within(nav).getByRole('button', { name: translate('zh-CN', 'settings.persona') }),
    ).toBeTruthy();
    expect(
      within(nav).queryByRole('button', { name: translate('zh-CN', 'settings.agent') }),
    ).toBeNull();
    expect(
      within(nav).queryByRole('button', { name: translate('zh-CN', 'settings.general') }),
    ).toBeNull();

    // 搜索「琉璃幻梦」：同样精准命中「对话人设（settings.persona）」
    fireEvent.change(searchInput, { target: { value: '琉璃幻梦' } });
    expect(
      within(nav).getByRole('button', { name: translate('zh-CN', 'settings.persona') }),
    ).toBeTruthy();

    // 清空搜索并切到「模型分工」：首屏不再堆叠内联人设大卡，右上角展示紧凑状态胶囊并支持一键跳往「对话人设」
    fireEvent.change(searchInput, { target: { value: '' } });
    await userEvent.click(
      within(nav).getByRole('button', { name: translate('zh-CN', 'settings.agent') }),
    );
    const jumpPill = await screen.findByRole('button', { name: '对话搭档：可露希尔 · 调整' });
    expect(screen.queryByRole('radio', { name: /可露希尔 · 罗德岛总工程师/ })).toBeNull();
    expect(jumpPill).toBeTruthy();
    await userEvent.click(jumpPill);

    expect(
      within(nav).getByRole('button', { name: translate('zh-CN', 'settings.persona') }),
    ).toHaveAttribute('aria-current', 'page');
    expect(await screen.findByRole('radio', { name: /可露希尔 · 罗德岛总工程师/ })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    expect(screen.getByRole('radio', { name: /猫娘搭档 · 琉璃幻梦/ })).toHaveAttribute(
      'aria-checked',
      'false',
    );
  });

  it('内置「猫娘搭档 · 琉璃幻梦」与分段轨道控件：2×2 四套官方预设、五款快捷称呼与口癖浓度联动', async () => {
    const t = (key: string, vars?: Record<string, string | number>) =>
      translate('zh-CN', key, vars);

    const { container } = render(
      <ClosureFluentProvider>
        <LeaderPersonaCardGroup t={t} asPage />
      </ClosureFluentProvider>,
    );

    // 分段胶囊轨道容器存在（杜绝裸奔无框纯文字按钮）
    expect(container.querySelectorAll('.leader-persona-pill-track').length).toBeGreaterThanOrEqual(
      2,
    );

    // 默认选中可露希尔，称呼为「老师」，浓度为「自然适中」
    expect(screen.getByRole('radio', { name: /可露希尔 · 罗德岛总工程师/ })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    expect(useAppStore.getState().globalLeaderPersona.presetId).toBe('closure_engineer');
    expect(useAppStore.getState().globalLeaderPersona.authorTitle).toBe('老师');
    expect(useAppStore.getState().globalLeaderPersona.quirkLevel).toBe('moderate');

    // 切换到内置「猫娘搭档 · 琉璃幻梦」
    const liuliCard = screen.getByRole('radio', { name: /猫娘搭档 · 琉璃幻梦/ });
    await userEvent.click(liuliCard);
    expect(liuliCard).toHaveAttribute('aria-checked', 'true');
    expect(useAppStore.getState().globalLeaderPersona.presetId).toBe('neko_liuli');

    // 快捷称呼支持「主人」与「铲屎官」，且琉璃幻梦下角色口癖浓度三档可调
    await userEvent.click(screen.getByRole('radio', { name: '铲屎官' }));
    expect(useAppStore.getState().globalLeaderPersona.authorTitle).toBe('铲屎官');
    await userEvent.click(screen.getByRole('radio', { name: '主人' }));
    expect(useAppStore.getState().globalLeaderPersona.authorTitle).toBe('主人');

    const livelyBtn = screen.getByRole('radio', { name: '元气拉满' });
    expect(livelyBtn).not.toBeDisabled();
    await userEvent.click(livelyBtn);
    expect(useAppStore.getState().globalLeaderPersona.quirkLevel).toBe('lively');

    // 切换到「沉稳责编 · 纯净专业」时，角色口癖与互动浓度自动禁用置灰
    await userEvent.click(screen.getByRole('radio', { name: /沉稳责编 · 纯净专业/ }));
    expect(screen.getByRole('radio', { name: '元气拉满' })).toBeDisabled();

    // 恢复默认可露希尔
    await userEvent.click(screen.getByRole('button', { name: '恢复默认可露希尔' }));
    expect(useAppStore.getState().globalLeaderPersona.presetId).toBe('closure_engineer');
    expect(useAppStore.getState().globalLeaderPersona.authorTitle).toBe('老师');
    expect(useAppStore.getState().globalLeaderPersona.quirkLevel).toBe('moderate');
  });

  it('自定义人设库（多套自定义人设）：支持新建空白、复制可露希尔/琉璃幻梦微调、多卡切换、编辑、复制与二次确认删除回退', async () => {
    const t = (key: string, vars?: Record<string, string | number>) =>
      translate('zh-CN', key, vars);

    render(
      <ClosureFluentProvider>
        <LeaderPersonaCardGroup t={t} asPage />
      </ClosureFluentProvider>,
    );

    // 先把称呼切为「博士」，验证模板克隆自动带入当前称呼
    await userEvent.click(screen.getByRole('radio', { name: '博士' }));

    // 1) 复制可露希尔微调 -> 新增第 1 套自定义人设并自动激活编辑器
    await userEvent.click(screen.getByRole('button', { name: '复制可露希尔微调' }));
    let personaState = useAppStore.getState().globalLeaderPersona;
    expect(personaState.presetId).toBe('custom');
    expect(personaState.customPersonas).toHaveLength(1);
    const closureCloneId = personaState.customPersonas[0]!.id;
    expect(personaState.activeCustomPersonaId).toBe(closureCloneId);
    expect(personaState.customPersonaPrompt).toContain('可露希尔');
    expect(personaState.customPersonaPrompt).toContain('博士');
    expect(screen.getByRole('radio', { name: '元气拉满' })).not.toBeDisabled();

    // 2) 切到猫娘搭档并将称呼设为「铲屎官」、浓度设为「元气拉满」，再点「复制琉璃幻梦微调」 -> 新增第 2 套自定义人设且不改写第 1 套独立称呼
    await userEvent.click(screen.getByRole('radio', { name: /猫娘搭档 · 琉璃幻梦/ }));
    await userEvent.click(screen.getByRole('radio', { name: '铲屎官' }));
    await userEvent.click(screen.getByRole('radio', { name: '元气拉满' }));
    await userEvent.click(screen.getByRole('button', { name: '复制琉璃幻梦微调' }));
    personaState = useAppStore.getState().globalLeaderPersona;
    expect(personaState.presetId).toBe('custom');
    expect(personaState.customPersonas).toHaveLength(2);
    const liuliCloneId = personaState.customPersonas[1]!.id;
    expect(personaState.activeCustomPersonaId).toBe(liuliCloneId);
    expect(personaState.customPersonaPrompt).toContain('琉璃幻梦');
    expect(personaState.customPersonaPrompt).toContain('铲屎官');

    // 3) 新建空白人设 -> 新增第 3 套并在白盒编辑面板编辑名称、简介与提示词
    await userEvent.click(screen.getByRole('button', { name: '新建空白人设' }));
    personaState = useAppStore.getState().globalLeaderPersona;
    expect(personaState.customPersonas).toHaveLength(3);
    const blankId = personaState.customPersonas[2]!.id;
    expect(personaState.activeCustomPersonaId).toBe(blankId);

    const nameInput = screen.getByRole('textbox', { name: '名称' });
    const subtitleInput = screen.getByRole('textbox', { name: '一句话简介' });
    const promptTextarea = screen.getByRole('textbox', { name: '人设身份与语气提示词' });

    fireEvent.change(nameInput, { target: { value: '毒舌推理顾问' } });
    fireEvent.change(subtitleInput, { target: { value: '专盯不在场证明与诡计逻辑闭环' } });
    fireEvent.change(promptTextarea, {
      target: { value: '你是冷静犀利的推理诡计顾问，专找时间线漏洞。' },
    });

    personaState = useAppStore.getState().globalLeaderPersona;
    expect(personaState.customName).toBe('毒舌推理顾问');
    expect(personaState.customPersonaPrompt).toBe('你是冷静犀利的推理诡计顾问，专找时间线漏洞。');
    expect(personaState.customPersonas.find((item) => item.id === blankId)).toMatchObject({
      name: '毒舌推理顾问',
      subtitle: '专盯不在场证明与诡计逻辑闭环',
      prompt: '你是冷静犀利的推理诡计顾问，专找时间线漏洞。',
    });

    // 4) 在多张自定义卡片间自由切换：点回第 1 套「可露希尔（微调）」，同步恢复其专属称呼「博士」与浓度「moderate」
    const libraryGroup = screen.getByRole('radiogroup', { name: '自定义人设库' });
    await userEvent.click(within(libraryGroup).getByRole('radio', { name: /可露希尔（微调）/ }));
    personaState = useAppStore.getState().globalLeaderPersona;
    expect(personaState.activeCustomPersonaId).toBe(closureCloneId);
    expect(personaState.customName).toBe('可露希尔（微调）');
    expect(personaState.authorTitle).toBe('博士');
    expect(personaState.quirkLevel).toBe('moderate');

    // 再切到第 2 套「琉璃幻梦（微调）」，同步恢复「铲屎官」与「lively」
    await userEvent.click(within(libraryGroup).getByRole('radio', { name: /琉璃幻梦（微调）/ }));
    personaState = useAppStore.getState().globalLeaderPersona;
    expect(personaState.activeCustomPersonaId).toBe(liuliCloneId);
    expect(personaState.authorTitle).toBe('铲屎官');
    expect(personaState.quirkLevel).toBe('lively');

    // 5) 卡片快捷「复制」按钮：复制「毒舌推理顾问」生成副本并自动选中
    await userEvent.click(screen.getByRole('button', { name: '复制自定义人设「毒舌推理顾问」' }));
    personaState = useAppStore.getState().globalLeaderPersona;
    expect(personaState.customPersonas).toHaveLength(4);
    expect(personaState.customName).toContain('毒舌推理顾问');

    // 6) 删除自定义人设：先点取消保留不变，再点确认删除当前激活项并平滑切到相邻剩余项
    const activeBeforeDelete = personaState.activeCustomPersonaId!;
    const activeNameBeforeDelete = personaState.customName!;
    fireEvent.click(
      screen.getByRole('button', { name: `删除自定义人设「${activeNameBeforeDelete}」` }),
    );
    expect(useConfirmStore.getState().confirmOpen).toBe(true);
    await act(async () => {
      useConfirmStore.getState().resolveConfirm(false);
    });
    expect(useAppStore.getState().globalLeaderPersona.customPersonas).toHaveLength(4);

    fireEvent.click(
      screen.getByRole('button', { name: `删除自定义人设「${activeNameBeforeDelete}」` }),
    );
    expect(useConfirmStore.getState().confirmOpen).toBe(true);
    await act(async () => {
      useConfirmStore.getState().resolveConfirm(true);
    });
    personaState = useAppStore.getState().globalLeaderPersona;
    expect(personaState.customPersonas).toHaveLength(3);
    expect(personaState.activeCustomPersonaId).not.toBe(activeBeforeDelete);
    expect(personaState.presetId).toBe('custom');

    // 7) 删光全部剩余自定义人设时，自动优雅回退到默认「closure_engineer」且列表清空
    for (const remainingItem of [...personaState.customPersonas]) {
      fireEvent.click(
        screen.getByRole('button', { name: `删除自定义人设「${remainingItem.name}」` }),
      );
      await act(async () => {
        useConfirmStore.getState().resolveConfirm(true);
      });
    }
    personaState = useAppStore.getState().globalLeaderPersona;
    expect(personaState.customPersonas).toEqual([]);
    expect(personaState.activeCustomPersonaId).toBeUndefined();
    expect(personaState.presetId).toBe('closure_engineer');
  });

  it('i18n 双语对等与内容红线守卫（#12 零年龄约束词 + #17 零道德说教束缚词）', () => {
    const zhRaw = readFileSync(resolve(__dirname, '../src/shared/i18n/zh-CN/outline.yaml'), 'utf8');
    const enRaw = readFileSync(resolve(__dirname, '../src/shared/i18n/en-US/outline.yaml'), 'utf8');
    const zhDoc = parseYaml(zhRaw) as { overviewSetup: Record<string, unknown> };
    const enDoc = parseYaml(enRaw) as { overviewSetup: Record<string, unknown> };

    const collectLeaves = (obj: Record<string, unknown>, prefix = ''): string[] => {
      const out: string[] = [];
      for (const [k, v] of Object.entries(obj)) {
        const next = prefix ? `${prefix}.${k}` : k;
        if (v && typeof v === 'object' && !Array.isArray(v)) {
          out.push(...collectLeaves(v as Record<string, unknown>, next));
        } else {
          out.push(next);
        }
      }
      return out.sort();
    };

    const zhKeys = collectLeaves(zhDoc.overviewSetup);
    const enKeys = collectLeaves(enDoc.overviewSetup);
    expect(zhKeys).toEqual(enKeys);
    expect(zhKeys.length).toBeGreaterThan(80);

    // #12 年龄约束词与 #17 道德说教词黑名单正则
    const forbiddenAgePattern =
      /未成年|成年人|满\s*18|18\s*周岁|十八岁|年满|低龄|青少年|儿童|幼态|\bunderage\b|\bminors\b|18\s*years\s*old|of\s*legal\s*age/i;
    const forbiddenPreachPattern =
      /三观不正|有违公序良俗|公序良俗|不良导向|道德底线|低俗色情|淫秽|弘扬正能量|教唆|违背伦理道德|moral\s*preach|immoral\s*content|public\s*morals/i;

    expect(translate('zh-CN', 'settings.persona')).toBe('对话人设');
    expect(translate('en-US', 'settings.persona')).toBe('Chat persona');
    expect(translate('zh-CN', 'settings.persona')).not.toMatch(forbiddenAgePattern);
    expect(translate('en-US', 'settings.persona')).not.toMatch(forbiddenAgePattern);
    expect(translate('zh-CN', 'settings.persona')).not.toMatch(forbiddenPreachPattern);
    expect(translate('en-US', 'settings.persona')).not.toMatch(forbiddenPreachPattern);

    for (const subKey of zhKeys) {
      const fullKey = `overviewSetup.${subKey}`;
      const zhVal = translate('zh-CN', fullKey);
      const enVal = translate('en-US', fullKey);
      expect(zhVal, `zh-CN 裸键: ${fullKey}`).not.toBe(fullKey);
      expect(enVal, `en-US 裸键: ${fullKey}`).not.toBe(fullKey);
      expect(zhVal).not.toMatch(forbiddenAgePattern);
      expect(enVal).not.toMatch(forbiddenAgePattern);
      expect(zhVal).not.toMatch(forbiddenPreachPattern);
      expect(enVal).not.toMatch(forbiddenPreachPattern);
      expect(zhVal).not.toContain('12.5');
      expect(enVal).not.toContain('12.5');
    }

    for (const quirkLevel of ['subtle', 'moderate', 'lively'] as const) {
      const closurePrompt = buildClosureTemplatePrompt({ authorTitle: '老师', quirkLevel });
      const liuliPrompt = buildNekoLiuliTemplatePrompt({ authorTitle: '主人', quirkLevel });
      expect(closurePrompt).not.toMatch(forbiddenAgePattern);
      expect(closurePrompt).not.toMatch(forbiddenPreachPattern);
      expect(liuliPrompt).toContain('琉璃幻梦');
      expect(liuliPrompt).not.toMatch(forbiddenAgePattern);
      expect(liuliPrompt).not.toMatch(forbiddenPreachPattern);
    }
  });

  it('并发 IPC 乱序返回守卫：旧的慢速 saveGlobalLeaderPersona 回包不会倒灌覆盖后续新建或删除状态', async () => {
    let resolveFirstSave!: (val: any) => void;
    let resolveSecondSave!: (val: any) => void;
    let callCount = 0;

    (window as any).closureDesktop.setting.saveGlobalLeaderPersona = vi.fn((config: any) => {
      callCount += 1;
      if (callCount === 1) {
        return new Promise((res) => {
          resolveFirstSave = () => res(config);
        });
      }
      return new Promise((res) => {
        resolveSecondSave = () => res(config);
      });
    });

    const firstPromise = useAppStore.getState().saveGlobalLeaderPersonaConfig({
      presetId: 'neko_liuli',
      authorTitle: '主人',
      quirkLevel: 'moderate',
      customPersonas: [],
    });

    const secondPromise = useAppStore.getState().saveGlobalLeaderPersonaConfig({
      presetId: 'custom',
      authorTitle: '搭档',
      quirkLevel: 'lively',
      activeCustomPersonaId: 'cp-latest',
      customName: '最新自定义搭档',
      customPersonaPrompt: '保持最新提示词',
      customPersonas: [
        {
          id: 'cp-latest',
          name: '最新自定义搭档',
          authorTitle: '搭档',
          quirkLevel: 'lively',
          prompt: '保持最新提示词',
          updatedAt: '2026-11-15T00:00:00.000Z',
        },
      ],
    });

    // 第二次请求先完成，第一次旧请求后完成（模拟 IPC 乱序）
    resolveSecondSave(undefined);
    await secondPromise;
    resolveFirstSave(undefined);
    await firstPromise;

    const latest = useAppStore.getState().globalLeaderPersona;
    expect(latest.presetId).toBe('custom');
    expect(latest.activeCustomPersonaId).toBe('cp-latest');
    expect(latest.customName).toBe('最新自定义搭档');
    expect(latest.customPersonas).toHaveLength(1);
  });

  it('人设保存/重置 IPC 抛错时记录 console.error、透出 leaderPersonaSaveError 并回滚乐观假成功', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    (window as any).closureDesktop.setting.saveGlobalLeaderPersona = vi.fn(async () => {
      throw new Error('disk full while saving global persona');
    });
    (window as any).closureDesktop.setting.saveProjectLeaderPersona = vi.fn(async () => {
      throw new Error('permission denied saving project persona');
    });

    const returnedGlobal = await useAppStore.getState().saveGlobalLeaderPersonaConfig({
      presetId: 'neko_liuli',
      authorTitle: '主人',
    });
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('[agentSettingsSlice] Failed to save global leader persona:'),
      expect.any(Error),
    );
    expect(useAppStore.getState().leaderPersonaSaveError).toBe(
      'disk full while saving global persona',
    );
    expect(useAppStore.getState().globalLeaderPersona.presetId).toBe('closure_engineer');
    expect(returnedGlobal.presetId).toBe('closure_engineer');

    const returnedProject = await useAppStore
      .getState()
      .saveProjectLeaderPersonaConfig(PROJECT_PATH, {
        mode: 'override',
        overrideConfig: createDefaultLeaderPersonaConfig({
          presetId: 'neko_liuli',
          authorTitle: '铲屎官',
        }),
      });
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        '[agentSettingsSlice] Failed to save project leader persona override:',
      ),
      expect.any(Error),
    );
    expect(useAppStore.getState().leaderPersonaSaveError).toBe(
      'permission denied saving project persona',
    );
    expect(useAppStore.getState().projectLeaderPersonaByPath[NORM_PROJECT_KEY]).toBeUndefined();
    expect(returnedProject.mode).toBe('inherit_global');
  });
});
