import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LintFullReport } from '@closure/shared-contracts';
import { LintPanel } from '../src/features/bottom-panel/LintPanel';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { useAppStore } from '../src/shared/store/appStore';
import { useLintStore } from '../src/shared/store/lintStore';
import { useToastStore } from '../src/shared/store/toastStore';

/**
 * F4（09-27-fluent2-workbench 片B）：LintPanel Fluent 化后的测试面。
 * - 确认弹层迁移到共享 Fluent alert Dialog（CR-022 焦点纪律由 Fluent 原生承载：初始焦点落
 *   取消钮 / Escape 关闭 / 焦点还原触发控件——自制 Tab 圈断言随自制 trap 移除，圈定 containment
 *   由 F1 fluentOverlays.behavior 契约测试锁定）。
 * - Dialog 交互走原生事件 shim（mirror fluentOverlays.behavior——user-event 的只读 focus
 *   描述符与 Keyborg 原生 focus 插桩冲突）；列表/过滤等非浮层交互仍走 userEvent。
 * - Provider + matchMedia/ResizeObserver/布局 spy 桩为 Fluent portal 焦点行为在 jsdom 下的
 *   最小运行面（Tabster 把零尺寸 body 视作 hidden）。
 */
const tFake = (key: string, vars?: Record<string, string | number>) =>
  vars ? `${key}:${JSON.stringify(vars)}` : key;

function issue(
  ruleId: string,
  level: 'high' | 'medium' | 'low',
  chapterId: string,
  line: number,
): LintFullReport['chapters'][number]['issues'][number] {
  return {
    ruleId,
    namespace: 'ns',
    title: `${ruleId} 标题`,
    level,
    review: 'agent',
    fixability: 'manual',
    chapterId,
    line,
    column: 5,
    endLine: line,
    endColumn: 8,
    match: '填充词',
    context: { before: '前文', current: '填充词', after: '后文' },
  };
}

const REPORT: LintFullReport = {
  chapters: [
    {
      chapterId: 'ch_001',
      issues: [
        issue('filler.h', 'high', 'ch_001', 3),
        issue('transition.m', 'medium', 'ch_001', 7),
      ],
      densityIssues: [
        {
          ruleId: 'cliche-density',
          chapterId: 'ch_001',
          line: 1,
          column: 1,
          hits: 4,
          perKilo: 2.5,
          samples: ['样本一'],
        },
      ],
      summary: { total: 2, high: 1, medium: 1, low: 0, visibleChars: 100 },
      upstream: { repo: 'r', commit: 'c', ruleVersion: 'v' },
    },
    {
      chapterId: 'ch_002',
      issues: [issue('opening.l', 'low', 'ch_002', 1)],
      densityIssues: [],
      summary: { total: 1, high: 0, medium: 0, low: 1, visibleChars: 100 },
      upstream: { repo: 'r', commit: 'c', ruleVersion: 'v' },
    },
  ],
  generatedAt: '2026-08-21T00:00:00.000Z',
  stats: { chapters: 2, total: 3, high: 1, medium: 1, low: 1, densityIssues: 1 },
};

const CHAPTER_FILES = [
  { chapterId: 'ch_001', title: '第一章', filePath: 'C:/proj/chapters/ch_001.md' },
  { chapterId: 'ch_002', title: '第二章', filePath: 'C:/proj/chapters/ch_002.md' },
];

const FIX_PATCHES = [
  {
    chapterId: 'ch_001',
    filePath: 'C:/proj/chapters/ch_001.md',
    ruleId: 'mechanical-zero-width',
    span: { line: 1, column: 3, endLine: 1, endColumn: 3 },
    replacements: [''], // 删除类
  },
  {
    chapterId: 'ch_002',
    filePath: 'C:/proj/chapters/ch_002.md',
    ruleId: 'punctuation.dash.tail',
    span: { line: 2, column: 1, endLine: 2, endColumn: 2 },
    replacements: ['——'],
  },
];

type LintSeedOverrides = Partial<ReturnType<typeof useLintStore.getState>> & {
  currentProject?: { projectId: string; path?: string; name?: string; type?: string } | null;
  resolvedLocale?: string;
  openFile?: ReturnType<typeof useAppStore.getState>['openFile'];
};

function seedState(overrides: LintSeedOverrides = {}) {
  const {
    currentProject = { projectId: '00001' },
    resolvedLocale = 'en-US',
    openFile = vi.fn(),
    ...lintOverrides
  } = overrides;
  useAppStore.setState({
    // ⚠ 无 path：projectSubscription 按路径判切换——带 path 会触发 project reset 清掉
    // 本测试刚 seed 的 lint 状态（mirror kbIndexSettingsPage.test 的 projectId-only fixture）。
    currentProject: currentProject as ReturnType<typeof useAppStore.getState>['currentProject'],
    resolvedLocale,
    openFile,
  });
  useLintStore.setState({
    lintReport: REPORT,
    lintChapterFiles: CHAPTER_FILES,
    lintSkipped: [],
    lintFixPatches: FIX_PATCHES,
    lintClassifyResult: null,
    lintModelAvailable: true,
    lintScanning: false,
    lintClassifying: false,
    lintApplying: false,
    lintSeverityFilter: 'all',
    lintSelectedChapterIds: [],
    lintConfirmOpen: false,
    runLintScan: vi.fn(),
    runLintClassify: vi.fn(),
    runLintApplyFix: vi.fn(),
    probeLintModel: vi.fn(async () => undefined),
    setLintSeverityFilter: useLintStore.getState().setLintSeverityFilter,
    toggleLintChapterSelected: useLintStore.getState().toggleLintChapterSelected,
    setLintConfirmOpen: useLintStore.getState().setLintConfirmOpen,
    ...lintOverrides,
  });
}

function renderPanel() {
  return render(
    <ClosureFluentProvider>
      <LintPanel t={tFake} />
    </ClosureFluentProvider>,
  );
}

/** 原生事件 shim（mirror fluentOverlays.behavior：绕开 user-event 只读 focus 描述符 × Keyborg）。 */
const nativeClick = async (element: HTMLElement) => {
  act(() => element.focus());
  fireEvent.click(element);
};

const bodyRect = vi.spyOn(document.body, 'getBoundingClientRect');
const offsetParent = vi.spyOn(HTMLElement.prototype, 'offsetParent', 'get');

describe('LintPanel', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  beforeEach(() => {
    (globalThis.window as any) = globalThis.window ?? {};
    (window as any).closureDesktop = {
      fs: { readFile: vi.fn(async () => '# 第一章\n\n前文填充词后文。') },
    };
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
    }));
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    // jsdom 无布局——Tabster 把零尺寸 body 视作 hidden（焦点行为需要真实感尺寸）。
    bodyRect.mockReturnValue(DOMRect.fromRect({ width: 1280, height: 800 }));
    offsetParent.mockImplementation(function (this: HTMLElement) {
      return this.hidden || getComputedStyle(this).display === 'none' ? null : this.parentElement;
    });
    useToastStore.setState({ toasts: [] });
  });

  it('renders issues across chapters with the total count; density section renders', () => {
    seedState();
    renderPanel();
    expect(screen.getByText('lint.issuesTitle:{"n":3}')).toBeTruthy();
    // CR-016 后规则 title 挂组头。
    expect(screen.getByText('filler.h 标题')).toBeTruthy();
    expect(screen.getByText('transition.m 标题')).toBeTruthy();
    expect(screen.getByText('opening.l 标题')).toBeTruthy();
    expect(screen.getByText('lint.densityTitle:{"n":1}')).toBeTruthy();
    // 密度行走 i18n（无硬编码中文残留——perKilo 由组件 toFixed(1) 格式化后注入）。
    expect(screen.getByText('lint.densityRow:{"hits":4,"perKilo":"2.5"}')).toBeTruthy();
  });

  it('severity filter narrows the issue list', async () => {
    seedState();
    renderPanel();
    await userEvent.click(screen.getByRole('button', { name: 'lint.severityHigh' }));
    expect(screen.getByText('lint.issuesTitle:{"n":1}')).toBeTruthy();
    expect(screen.getByText('filler.h 标题')).toBeTruthy();
    expect(screen.queryByText('transition.m 标题')).toBeNull();
    expect(screen.queryByText('opening.l 标题')).toBeNull();
  });

  it('severity 过滤选中态走 aria-pressed（不再 disabled 无朗读）；未命中档 aria-disabled + 点击不激活（CR-022）', async () => {
    seedState();
    const { rerender } = renderPanel();
    const highBtn = screen.getByRole('button', { name: 'lint.severityHigh' });
    await userEvent.click(highBtn);
    expect(highBtn.getAttribute('aria-pressed')).toBe('true');
    expect((highBtn as HTMLButtonElement).disabled).toBe(false); // 可聚焦可朗读

    // REPORT 中三档各 ≥1 → 全档可激活。改 seed 成仅 high 命中 → medium 档 aria-disabled。
    const onlyHigh: LintFullReport = {
      chapters: [
        {
          chapterId: 'ch_001',
          issues: [issue('filler.h', 'high', 'ch_001', 3)],
          densityIssues: [],
          summary: { total: 1, high: 1, medium: 0, low: 0, visibleChars: 10 },
          upstream: { repo: 'r', commit: 'c', ruleVersion: 'v' },
        },
      ],
      generatedAt: '2026-08-21T00:00:00.000Z',
      stats: { chapters: 1, total: 1, high: 1, medium: 0, low: 0, densityIssues: 0 },
    };
    seedState({ lintReport: onlyHigh, lintFixPatches: [] });
    rerender(
      <ClosureFluentProvider>
        <LintPanel t={tFake} />
      </ClosureFluentProvider>,
    );
    const mediumBtn = screen.getByRole('button', { name: 'lint.severityMedium' });
    expect(mediumBtn.getAttribute('aria-disabled')).toBe('true');
    expect(mediumBtn.getAttribute('title')).toBe('lint.severityEmpty');
    await userEvent.click(mediumBtn);
    expect(mediumBtn.getAttribute('aria-pressed')).toBe('false'); // 未激活
  });

  it('shows the degraded mark when classify degraded, and disables classify when no model', () => {
    seedState({ lintClassifyResult: { verdicts: [], degraded: true } });
    const { rerender } = renderPanel();
    expect(screen.getByText('lint.degraded')).toBeTruthy();

    seedState({ lintClassifyResult: null, lintModelAvailable: false });
    rerender(
      <ClosureFluentProvider>
        <LintPanel t={tFake} />
      </ClosureFluentProvider>,
    );
    const classifyBtn = screen.getByRole('button', { name: 'lint.classify' }) as HTMLButtonElement;
    expect(classifyBtn.disabled).toBe(true);
  });

  it('批 A 字段：skipped 摘要 / degraded 章标记 / classify partial 徽标渲染', () => {
    const degradedReport: LintFullReport = {
      ...REPORT,
      chapters: REPORT.chapters.map((c) =>
        c.chapterId === 'ch_002' ? { ...c, degraded: true } : c,
      ),
    };
    seedState({
      lintReport: degradedReport,
      lintSkipped: [
        { chapterId: 'ch_003', reason: 'not-landed' },
        { chapterId: 'ch_004', reason: 'not-landed' },
        { chapterId: 'ch_005', reason: 'multi-section' },
      ],
      lintClassifyResult: {
        verdicts: [{ ruleId: 'filler.h', truePositiveRatio: 0.7, note: '' }],
        degraded: false,
        partial: true,
      },
    });
    renderPanel();
    // skipped：reason 码 ×计数汇总。
    expect(
      screen.getByText('lint.skippedSummary:{"n":3,"reasons":"not-landed ×2, multi-section"}'),
    ).toBeTruthy();
    // degraded 章：标题列表（第二章）。
    expect(screen.getByText('lint.degradedChapters:{"n":1,"chapters":"第二章"}')).toBeTruthy();
    // classify partial。
    expect(screen.getByText('lint.classifyPartial')).toBeTruthy();
  });

  it('renders fix groups with 删除 label for deletion-class patches', () => {
    seedState();
    renderPanel();
    // ch_001 组：1 补丁（删除 1）；ch_002 组：1 补丁（删除 0）。
    expect(screen.getAllByText('lint.fixDelete').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('lint.fixReplace')).toBeTruthy();
    expect(screen.getByText('lint.fixPatchCount:{"n":1,"del":1}')).toBeTruthy();
    expect(screen.getByText('lint.fixPatchCount:{"n":1,"del":0}')).toBeTruthy();
  });

  it('fix flow: select chapter → apply opens confirm dialog listing chapters + deletions → confirm calls apply', async () => {
    // apply spy 先于 render 注入（单一 spy 贯穿两段——Dialog 受控恒挂载，无需二次 seed 强开）。
    const apply = vi.fn();
    seedState({ runLintApplyFix: apply });
    renderPanel();

    const applyBtn = screen.getByRole('button', { name: 'lint.applyFix' }) as HTMLButtonElement;
    expect(applyBtn.disabled).toBe(true); // 未勾选禁用

    // 章勾选（checkbox 顺序 = patchesByChapter 插入序：ch_001 在前）。
    const [ch1Check] = screen.getAllByRole('checkbox');
    await userEvent.click(ch1Check!);
    expect(applyBtn.disabled).toBe(false);
    await nativeClick(applyBtn);

    // 确认弹层：列出将改的章与条数 + 删除类标注。
    expect(screen.getByText('lint.confirmTitle')).toBeTruthy();
    expect(screen.getByText('lint.confirmChapter:{"chapter":"第一章","n":1}')).toBeTruthy();
    expect(screen.queryByText('lint.confirmChapter:{"chapter":"第二章","n":1}')).toBeNull();
    expect(screen.getByText('lint.confirmDeletions:{"n":1}')).toBeTruthy();

    await nativeClick(screen.getByRole('button', { name: 'lint.confirm' }));
    expect(apply).toHaveBeenCalled();
  });

  it('确认弹层（Fluent alert Dialog，CR-022）：初始焦点落取消钮、Escape 关闭、取消不触发 apply', async () => {
    seedState();
    renderPanel();
    const [ch1Check] = screen.getAllByRole('checkbox');
    await userEvent.click(ch1Check!);
    const applyBtn = screen.getByRole('button', { name: 'lint.applyFix' });
    await nativeClick(applyBtn);

    const dialog = await screen.findByRole('alertdialog', { name: 'lint.confirmTitle' });
    const cancelBtn = Array.from(dialog.querySelectorAll('button')).find(
      (b) => b.textContent === 'lint.cancel',
    )!;
    // 打开 → 焦点落弹层安全侧（取消钮；DeleteConfirmDialog 同款约定）。
    await waitFor(() => expect(cancelBtn).toHaveFocus());

    // Escape 关闭弹层（Fluent 原生——不再有自制 document listener / 自制 Tab 圈；containment
    // 与焦点还原是 F1 平台契约，由 fluentOverlays.behavior 的 focus-return 谱锁定——alert
    // modalizer 的 deferred restore 在 jsdom 不可复现，此处只锁面板侧纪律）。
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument(), {
      timeout: 5000,
    });
    expect(applyBtn.isConnected).toBe(true); // 触发控件保持挂载（Fluent 还原的有效目标前提）

    // 取消钮路径：再次打开 → 点取消 → 弹层关闭且不触发 apply。
    const apply = vi.fn();
    seedState({ runLintApplyFix: apply });
    await nativeClick(applyBtn);
    const reopened = await screen.findByRole('alertdialog', { name: 'lint.confirmTitle' });
    await nativeClick(
      Array.from(reopened.querySelectorAll('button')).find((b) => b.textContent === 'lint.cancel')!,
    );
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(apply).not.toHaveBeenCalled();
  });

  it('点击 issue 行 → openFile 带 reveal 定位（line/column + 命中原串）（CR-004）', async () => {
    const openFile = vi.fn();
    seedState({ openFile });
    const { container } = renderPanel();
    const rows = container.querySelectorAll('[data-lint-issue]');
    expect(rows.length).toBeGreaterThan(0);
    fireEvent.click(rows[0]!);
    await waitFor(() => expect(openFile).toHaveBeenCalled());
    expect(openFile).toHaveBeenCalledWith(
      'C:/proj/chapters/ch_001.md',
      'ch_001.md',
      expect.any(String),
      { reveal: { line: 3, column: 5, text: '填充词' } },
    );
  });

  it('readFile reject → 错误 toast，不冒泡（CR-015）', async () => {
    (window as any).closureDesktop.fs.readFile = vi.fn(async () => {
      throw new Error('ipc boom');
    });
    seedState();
    const { container } = renderPanel();
    fireEvent.click(container.querySelector('[data-lint-issue]')!);
    await waitFor(() => expect(useToastStore.getState().toasts).toHaveLength(1));
    expect(useToastStore.getState().toasts[0]).toMatchObject({
      level: 'error',
      message: 'lint.openFailed',
    });
  });

  it('verdict 徽章挂规则组头——同规则多行只一枚徽章（CR-016）', () => {
    const sameRuleReport: LintFullReport = {
      chapters: [
        {
          chapterId: 'ch_001',
          issues: [issue('filler.h', 'high', 'ch_001', 3), issue('filler.h', 'high', 'ch_001', 9)],
          densityIssues: [],
          summary: { total: 2, high: 2, medium: 0, low: 0, visibleChars: 10 },
          upstream: { repo: 'r', commit: 'c', ruleVersion: 'v' },
        },
      ],
      generatedAt: '2026-08-21T00:00:00.000Z',
      stats: { chapters: 1, total: 2, high: 2, medium: 0, low: 0, densityIssues: 0 },
    };
    seedState({
      lintReport: sameRuleReport,
      lintFixPatches: [],
      lintClassifyResult: {
        verdicts: [{ ruleId: 'filler.h', truePositiveRatio: 0.75, note: '删填充词' }],
        degraded: false,
      },
    });
    renderPanel();
    // 组级 verdict 只渲染一枚（挂在组头）。
    expect(screen.getAllByText('lint.verdictBadge:{"ratio":75}').length).toBe(1);
    // 组头带组内计数。
    expect(screen.getByText('lint.groupCount:{"n":2}')).toBeTruthy();
  });

  it('issue 行展示修复建议：替换类「建议改为 X」/ 删除类「建议删除」；无 fix 不渲染（CR-017）', () => {
    const withFix = issue('filler.h', 'high', 'ch_001', 3);
    withFix.fix = { replacements: ['——'] };
    const withDeleteFix = issue('transition.m', 'medium', 'ch_001', 7);
    withDeleteFix.fix = { replacements: [''] };
    const report: LintFullReport = {
      chapters: [
        {
          chapterId: 'ch_001',
          issues: [withFix, withDeleteFix, issue('opening.l', 'low', 'ch_001', 9)],
          densityIssues: [],
          summary: { total: 3, high: 1, medium: 1, low: 1, visibleChars: 10 },
          upstream: { repo: 'r', commit: 'c', ruleVersion: 'v' },
        },
      ],
      generatedAt: '2026-08-21T00:00:00.000Z',
      stats: { chapters: 1, total: 3, high: 1, medium: 1, low: 1, densityIssues: 0 },
    };
    seedState({ lintReport: report, lintFixPatches: [] });
    renderPanel();
    expect(screen.getByText('lint.suggestReplace:{"text":"——"}')).toBeTruthy();
    expect(screen.getByText('lint.suggestDelete')).toBeTruthy();
    // 无 fix 的行（opening.l）不渲染建议标记。
    expect(screen.getAllByText(/lint\.suggest/).length).toBe(2);
  });

  it('渲染上限：过滤后超 300 条截断 + 提示（CR-021）', () => {
    const many: LintFullReport['chapters'][number]['issues'] = Array.from({ length: 320 }, (_, i) =>
      issue('filler.h', 'low', 'ch_001', i + 1),
    );
    const report: LintFullReport = {
      chapters: [
        {
          chapterId: 'ch_001',
          issues: many,
          densityIssues: [],
          summary: { total: 320, high: 0, medium: 0, low: 320, visibleChars: 10 },
          upstream: { repo: 'r', commit: 'c', ruleVersion: 'v' },
        },
      ],
      generatedAt: '2026-08-21T00:00:00.000Z',
      stats: { chapters: 1, total: 320, high: 0, medium: 0, low: 320, densityIssues: 0 },
    };
    seedState({ lintReport: report, lintFixPatches: [] });
    const { container } = renderPanel();
    // 标题计数仍是全量（320），行渲染截到 300。
    expect(screen.getByText('lint.issuesTitle:{"n":320}')).toBeTruthy();
    expect(container.querySelectorAll('[data-lint-issue]').length).toBe(300);
    expect(screen.getByText('lint.truncated:{"n":320}')).toBeTruthy();
  });

  it('WP-8B: issue rows are keyboard-focusable buttons activatable via Enter and Space, and fold toggles use Fluent chevron icons', async () => {
    const openFile = vi.fn();
    seedState({ openFile, lintFixPatches: [] });
    const { container } = renderPanel();

    const rows = container.querySelectorAll<HTMLElement>('[data-lint-issue]');
    expect(rows.length).toBeGreaterThan(0);
    const firstRow = rows[0]!;
    expect(firstRow).toHaveAttribute('role', 'button');
    expect(firstRow).toHaveAttribute('tabindex', '0');

    act(() => firstRow.focus());
    fireEvent.keyDown(firstRow, { key: 'Enter' });
    await waitFor(() => expect(openFile).toHaveBeenCalledTimes(1));

    fireEvent.keyDown(firstRow, { key: ' ' });
    await waitFor(() => expect(openFile).toHaveBeenCalledTimes(2));

    const toggle = container.querySelector<HTMLButtonElement>(
      '[data-lint-family-toggle="filler.h"]',
    )!;
    expect(toggle.classList.contains('fui-Button')).toBe(true);
    expect(toggle.textContent).not.toMatch(/[▸▾]/);
    expect(toggle.querySelector('svg')).not.toBeNull();
    expect(toggle).toHaveAttribute('aria-expanded', 'true');

    await nativeClick(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
  });

  it('WP-8B: renders PanelEmpty decorated={false} for empty report / no project states', () => {
    seedState({ lintReport: null, currentProject: null, lintFixPatches: [] });
    const { container } = renderPanel();
    expect(container.querySelector('.closure-panel-empty')).not.toBeNull();
    expect(screen.getByText('lint.noProject')).toBeInTheDocument();
  });
});
