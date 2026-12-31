import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDefaultWritingRulesConfig,
  type WritingRulesConfig,
} from '@closure/shared-contracts';
import { WritingRulesPage } from '../src/features/writing-rules/WritingRulesPage';
import { applySuiteToConfig } from '../src/features/writing-rules/builtInSuites';
import { clearCachedWritingRules } from '../src/features/writing-rules/writingRulesApi';
import { PhaseTitleRuleQuickCard } from '../src/features/outline/PhaseTitleRuleQuickCard';
import { translate } from '../src/shared/i18n/useI18n';
import { useAppStore } from '../src/shared/store/appStore';
import { normalizeProjectPathForCompare } from '../src/shared/store/projectRunBusy';
import { useToastStore } from '../src/shared/store/toastStore';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';

const PROJECT_PATH = '/wp5-sync-project';
const NORM_KEY = normalizeProjectPathForCompare(PROJECT_PATH);
const t = (key: string, vars?: Record<string, string | number>) => translate('zh-CN', key, vars);

describe('WP-5 文风规则顶栏去堆叠、自动保存状态机与大纲跨页实时同步', () => {
  let diskFiles: Map<string, string>;

  beforeEach(() => {
    clearCachedWritingRules();
    diskFiles = new Map<string, string>();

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

    useToastStore.setState({ toasts: [] });
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      activePage: 'writing_rules',
      currentProject: {
        projectId: 'proj-wp5',
        name: '跨页同步测试工程',
        path: PROJECT_PATH,
        type: 'novel',
      },
      creativeFields: {
        outline: {
          phases: [
            { id: 'vol-1', title: '第一卷：微末潜龙', estimated_chapters: 30 },
            { id: 'vol-2', title: '第二卷：帝都风云', estimated_chapters: 40 },
          ],
        },
      },
      fieldMetadata: {},
      novelChapters: [],
      activeSessionRunning: false,
      agentRunStates: {},
      projectWritingRulesByPath: {},
    } as any);

    (window as any).closureDesktop = {
      fs: {
        readFile: vi.fn(async (filePath: string) => {
          const norm = filePath.replace(/\\/g, '/');
          if (diskFiles.has(norm)) return diskFiles.get(norm)!;
          throw new Error(`ENOENT: ${norm}`);
        }),
        writeFile: vi.fn(async (filePath: string, content: string) => {
          const norm = filePath.replace(/\\/g, '/');
          diskFiles.set(norm, content);
        }),
        createEntry: vi.fn(async () => true),
      },
    };
  });

  afterEach(() => {
    cleanup();
    clearCachedWritingRules();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('WritingRulesPage：收束为 PanelHeader + Fluent TabList，自动保存状态真实反馈（已自动保存 / 立即保存 / 重试保存）', async () => {
    const initialRules = {
      ...applySuiteToConfig(
        createDefaultWritingRulesConfig({
          bookDistributionProfile: 'public_serialized',
        }),
        'suite-01-urban-power-slap',
      ),
      styleConfirmed: true,
    };
    diskFiles.set(
      `${PROJECT_PATH}/settings/writing-rules.json`,
      JSON.stringify(initialRules, null, 2),
    );
    diskFiles.set(`${PROJECT_PATH}/settings/style.md`, '# 全书文风锚点');

    const { container } = render(
      <ClosureFluentProvider>
        <WritingRulesPage />
      </ClosureFluentProvider>,
    );

    // 1. 顶栏去三层堆叠：使用 PanelHeader + 标准 TabList（5 个语义 Tab），style.md 缩为页头轻入口（不占整行横幅）
    await waitFor(() => {
      const styleEntry = screen.getByTestId('style-md-complement-strip');
      expect(styleEntry.textContent).toContain('查看文风画像');
      expect(styleEntry.getAttribute('aria-description')).toContain('已关联本书宏观文风画像');
    });
    expect(container.querySelector('.wr-panel-header')).toBeTruthy();
    expect(container.querySelector('.wr-style-md-bar')).toBeNull();
    expect(container.querySelector('.wr-hero-header')).toBeNull();
    expect(container.querySelector('.wr-tab-bar')).toBeNull();
    expect(screen.getByRole('tablist')).toBeTruthy();
    expect(screen.getAllByRole('tab')).toHaveLength(6);

    // 2. 初始干净状态：顶栏隐藏保存按钮（不摆禁用态「已自动保存」按钮）
    await waitFor(() => {
      expect(screen.queryByTestId('save-writing-rules-btn')).toBeNull();
    });

    // 3. 修改字段后立即进入 dirty 状态，显示可点的「立即保存」，300ms 后自动保存落盘并隐藏保存按钮
    const dirInput = screen.getByTestId('directive-opening-0') as HTMLInputElement;
    fireEvent.change(dirInput, { target: { value: '开篇首段直接切入雪夜断桥对峙' } });
    const dirtySaveBtn = screen.getByTestId('save-writing-rules-btn');
    expect(dirtySaveBtn.textContent).toContain('立即保存');
    expect(dirtySaveBtn).not.toBeDisabled();

    await waitFor(
      () => {
        expect(screen.queryByTestId('save-writing-rules-btn')).toBeNull();
      },
      { timeout: 1500 },
    );
    const savedOnDisk = JSON.parse(
      diskFiles.get(`${PROJECT_PATH}/settings/writing-rules.json`)!,
    ) as WritingRulesConfig;
    expect(savedOnDisk.fiveStageStyle.opening?.actionDirectives[0]).toBe(
      '开篇首段直接切入雪夜断桥对峙',
    );

    // 4. 保存失败时切为可点击的「重试保存」，点击后重试成功并隐藏保存按钮
    let shouldFail = true;
    (window as any).closureDesktop.fs.writeFile = vi.fn(
      async (filePath: string, content: string) => {
        if (shouldFail) throw new Error('disk busy');
        diskFiles.set(filePath.replace(/\\/g, '/'), content);
      },
    );

    fireEvent.change(dirInput, { target: { value: '开篇首段直接砸出染血密信' } });
    fireEvent.click(screen.getByTestId('save-writing-rules-btn'));

    await waitFor(() => {
      const retryBtn = screen.getByTestId('save-writing-rules-btn');
      expect(retryBtn.textContent).toContain('重试保存');
      expect(retryBtn).not.toBeDisabled();
    });

    shouldFail = false;
    fireEvent.click(screen.getByTestId('save-writing-rules-btn'));
    await waitFor(() => {
      expect(screen.queryByTestId('save-writing-rules-btn')).toBeNull();
    });
    const retriedDisk = JSON.parse(
      diskFiles.get(`${PROJECT_PATH}/settings/writing-rules.json`)!,
    ) as WritingRulesConfig;
    expect(retriedDisk.fiveStageStyle.opening?.actionDirectives[0]).toBe(
      '开篇首段直接砸出染血密信',
    );
  });

  it('ChapterTitlePolicySection 与 FiveStageStyleSection：Fluent TagGroup 删除交互与双语无障碍标签生效', async () => {
    const initialRules = {
      ...applySuiteToConfig(createDefaultWritingRulesConfig(), 'suite-01-urban-power-slap'),
      styleConfirmed: true,
    };
    initialRules.chapterTitlePolicy.bannedTitlePatterns = ['震惊全宗', '恐怖如斯'];
    diskFiles.set(
      `${PROJECT_PATH}/settings/writing-rules.json`,
      JSON.stringify(initialRules, null, 2),
    );

    const { container } = render(
      <ClosureFluentProvider>
        <WritingRulesPage />
      </ClosureFluentProvider>,
    );

    // 切换到章节标题规范 Tab（wr-tab-titles）
    await userEvent.click(await screen.findByTestId('wr-tab-titles'));

    await waitFor(() => {
      expect(screen.getByText('震惊全宗')).toBeTruthy();
    });
    expect(container.querySelector('.wr-tag-chip')).toBeNull();
    expect(container.querySelectorAll('.fui-Tag').length).toBeGreaterThanOrEqual(2);

    // Fluent Tag dismissIcon 可移除禁用套路词
    const dismissControl = screen.getByLabelText('删除此条 震惊全宗');
    await userEvent.click(dismissControl);
    await waitFor(() => {
      expect(screen.queryByText('震惊全宗')).toBeNull();
    });

    // 切换到五段式文风指令卡 Tab（wr-tab-fiveStage），验证本地化 aria-label（无英文裸 'title' / 'directive'）
    await userEvent.click(screen.getByTestId('wr-tab-fiveStage'));
    expect(
      screen.getByLabelText(
        translate('zh-CN', 'writingRulesStudio.fiveStage.cardTitleAria', {
          slot: translate('zh-CN', 'writingRulesStudio.fiveStage.slots.opening'),
        }),
      ),
    ).toBeTruthy();
    expect(screen.queryByLabelText('title')).toBeNull();
    expect(screen.queryByLabelText('directive')).toBeNull();
  });

  it('PhaseTitleRuleQuickCard 与 WritingRulesPage 共享缓存同步：互不覆盖未改字段，并支持一键跳转文风规则页', async () => {
    const initialRules = {
      ...applySuiteToConfig(createDefaultWritingRulesConfig(), 'suite-01-urban-power-slap'),
      styleConfirmed: true,
    };
    diskFiles.set(
      `${PROJECT_PATH}/settings/writing-rules.json`,
      JSON.stringify(initialRules, null, 2),
    );

    useAppStore.setState({ activePage: 'outline' } as any);

    const { container } = render(
      <ClosureFluentProvider>
        <div>
          <PhaseTitleRuleQuickCard
            projectPath={PROJECT_PATH}
            phaseId="vol-1"
            phaseTitle="第一卷：微末潜龙"
            phases={[
              { id: 'vol-1', title: '第一卷：微末潜龙' },
              { id: 'vol-2', title: '第二卷：帝都风云' },
            ]}
            locked={false}
            aiDisabled={false}
            onSendAiMessage={vi.fn()}
            t={t}
          />
          <WritingRulesPage />
        </div>
      </ClosureFluentProvider>,
    );

    // 1. 点击大纲快捷卡右上角「文风规则精调」按钮跳转到 writing_rules 页
    const jumpBtn = await screen.findByRole('button', {
      name: translate('zh-CN', 'outlineMirrorPrecheck.titleRule.openWritingRulesStudio'),
    });
    await userEvent.click(jumpBtn);
    expect(useAppStore.getState().activePage).toBe('writing_rules');

    // 2. 在 WritingRulesPage 修改开篇指令并立即保存
    const dirInput = await screen.findByTestId('directive-opening-0');
    fireEvent.change(dirInput, { target: { value: '开篇第一段必须抛出致命账本矛盾' } });
    fireEvent.click(screen.getByTestId('save-writing-rules-btn'));

    await waitFor(() => {
      expect(
        useAppStore.getState().projectWritingRulesByPath[NORM_KEY]?.fiveStageStyle.opening
          ?.actionDirectives[0],
      ).toBe('开篇第一段必须抛出致命账本矛盾');
    });

    // 3. 在大纲 PhaseTitleRuleQuickCard（默认已展开）切换本卷标题模式为流派钩子模板，绝不冲掉刚改的开篇指令！
    const presetModeRadio = container.querySelector<HTMLButtonElement>(
      '[data-rule-mode="preset_hook"]',
    )!;
    await userEvent.click(presetModeRadio);

    await waitFor(() => {
      const storeRules = useAppStore.getState().projectWritingRulesByPath[NORM_KEY];
      expect(storeRules?.chapterTitlePolicy.volumeOverrides['vol-1']?.enabled).toBe(true);
      expect(storeRules?.fiveStageStyle.opening?.actionDirectives[0]).toBe(
        '开篇第一段必须抛出致命账本矛盾',
      );
    });

    const latestDisk = JSON.parse(
      diskFiles.get(`${PROJECT_PATH}/settings/writing-rules.json`)!,
    ) as WritingRulesConfig;
    expect(latestDisk.fiveStageStyle.opening?.actionDirectives[0]).toBe(
      '开篇第一段必须抛出致命账本矛盾',
    );
    expect(latestDisk.chapterTitlePolicy.volumeOverrides['vol-1']?.enabled).toBe(true);
  });

  it('PhaseTitleRuleQuickCard：模拟主进程 deepMergePlain IPC 时三态切换（follow_default <-> preset_hook <-> custom_pattern）不弹回', async () => {
    const deepMerge = (
      base: Record<string, unknown>,
      patch: Record<string, unknown>,
    ): Record<string, unknown> => {
      const out: Record<string, unknown> = { ...base };
      for (const [key, val] of Object.entries(patch)) {
        if (val === undefined) continue;
        const prev = out[key];
        out[key] =
          prev &&
          typeof prev === 'object' &&
          !Array.isArray(prev) &&
          val &&
          typeof val === 'object' &&
          !Array.isArray(val)
            ? deepMerge(prev as Record<string, unknown>, val as Record<string, unknown>)
            : val;
      }
      return out;
    };

    let persisted: WritingRulesConfig = createDefaultWritingRulesConfig();
    (window as any).closureDesktop.setting = {
      loadWritingRules: vi.fn(async () => JSON.parse(JSON.stringify(persisted))),
      saveWritingRules: vi.fn(async (_projectPath: string, incoming: unknown) => {
        const cleanIncoming = JSON.parse(JSON.stringify(incoming)) as Record<string, unknown>;
        const merged = deepMerge(
          persisted as unknown as Record<string, unknown>,
          cleanIncoming,
        ) as Record<string, unknown>;
        const inPolicy = cleanIncoming.chapterTitlePolicy as Record<string, unknown> | undefined;
        if (
          inPolicy &&
          Object.prototype.hasOwnProperty.call(inPolicy, 'volumeOverrides') &&
          inPolicy.volumeOverrides &&
          typeof inPolicy.volumeOverrides === 'object'
        ) {
          const curOverrides = persisted.chapterTitlePolicy.volumeOverrides as Record<
            string,
            unknown
          >;
          const nextOverrides: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(
            inPolicy.volumeOverrides as Record<string, unknown>,
          )) {
            if (v === null || v === undefined) continue;
            const prev = curOverrides[k];
            nextOverrides[k] =
              prev && typeof prev === 'object' && v && typeof v === 'object'
                ? deepMerge(prev as Record<string, unknown>, v as Record<string, unknown>)
                : v;
          }
          merged.chapterTitlePolicy = {
            ...(merged.chapterTitlePolicy as Record<string, unknown>),
            volumeOverrides: nextOverrides,
          };
        }
        persisted = JSON.parse(JSON.stringify(merged)) as WritingRulesConfig;
        return JSON.parse(JSON.stringify(persisted));
      }),
    };

    useAppStore.setState({ activePage: 'outline' } as any);

    const { container } = render(
      <ClosureFluentProvider>
        <PhaseTitleRuleQuickCard
          projectPath={PROJECT_PATH}
          phaseId="vol-1"
          phaseTitle="第一卷：微末潜龙"
          phases={[{ id: 'vol-1', title: '第一卷：微末潜龙' }]}
          locked={false}
          aiDisabled={false}
          onSendAiMessage={vi.fn()}
          t={t}
        />
      </ClosureFluentProvider>,
    );

    const getModeBtn = (mode: string) =>
      container.querySelector<HTMLButtonElement>(`[data-rule-mode="${mode}"]`)!;

    // 1. follow_default -> preset_hook
    await userEvent.click(getModeBtn('preset_hook'));
    await waitFor(() => {
      expect(getModeBtn('preset_hook').getAttribute('aria-checked')).toBe('true');
      expect(persisted.chapterTitlePolicy.volumeOverrides['vol-1']?.presetCardId).toBeTruthy();
    });

    // 2. preset_hook -> custom_pattern (even with empty customRulePrompt, must NOT snap back!)
    await userEvent.click(getModeBtn('custom_pattern'));
    await waitFor(() => {
      expect(getModeBtn('custom_pattern').getAttribute('aria-checked')).toBe('true');
      expect(persisted.chapterTitlePolicy.volumeOverrides['vol-1']?.presetCardId).toBeUndefined();
    });
    expect(container.querySelector('.outline-title-rule-custom-grid')).not.toBeNull();

    // 3. Fill prompt, then switch back custom_pattern -> preset_hook (must clear stale customRulePrompt!)
    const promptInput = container.querySelector<HTMLTextAreaElement>(
      '.outline-title-rule-prompt-input',
    )!;
    fireEvent.change(promptInput, { target: { value: '双语破折号命题' } });
    await waitFor(
      () => {
        expect(persisted.chapterTitlePolicy.volumeOverrides['vol-1']?.customRulePrompt).toBe(
          '双语破折号命题',
        );
      },
      { timeout: 1500 },
    );

    await userEvent.click(getModeBtn('preset_hook'));
    await waitFor(() => {
      expect(getModeBtn('preset_hook').getAttribute('aria-checked')).toBe('true');
      expect(
        persisted.chapterTitlePolicy.volumeOverrides['vol-1']?.customRulePrompt,
      ).toBeUndefined();
    });

    // 4. preset_hook -> follow_default
    await userEvent.click(getModeBtn('follow_default'));
    await waitFor(() => {
      expect(getModeBtn('follow_default').getAttribute('aria-checked')).toBe('true');
      expect(persisted.chapterTitlePolicy.volumeOverrides['vol-1']).toBeUndefined();
    });
  });
});
