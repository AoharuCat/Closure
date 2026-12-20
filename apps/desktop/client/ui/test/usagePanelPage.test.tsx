/**
 * 09-12 子5（应用内用量面板）：UsageSettingsPage 渲染矩阵（design §5 / §9.7）。
 *
 * 覆盖：三态（加载/错误/加载完成）/ 聚合瓦片数字与格式化 / ¥ 小字与「仅供参考」+
 * 无价隐藏 / per-model 金额列（无单价行金额 cell 空——不硬造 0）/ 按档位 NULL 组
 * 「未标注」/ 最近调用 NULL token cell「—」+ error_kind 徽标 + 流式首字耗时 / 外链
 * 三链接点击与如实标注 / 清空 confirm 流（确认 → usageClear → 重拉；取消 → 不清）/
 * 空态 / 保留天数可编辑输入（blur 落盘 / 越界钳制 / 非数回显 / 回声抑制 / 失败回滚）。
 *
 * t 用真实 yaml 装配（translate zh-CN 通道——键值即断言文案）；IPC 边界 mock
 * window.orisonDesktop（usageOverview/usageClear/openExternal/loadUserPreferences/
 * saveUserPreferences）。
 */
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { UsageBillingSummary, UsageOverview } from '@closure/shared-contracts';
import { ConfirmDialog } from '../src/shared/components/ConfirmDialog';
import {
  UsageSettingsPage,
  TaskTypeCell,
  formatCost,
  formatLatency,
  formatTime,
} from '../src/features/usage/UsageSettingsPage';
import { formatTokenCount } from '../src/shared/utils/numberFormat';
import { useConfirmStore } from '../src/shared/store/confirmStore';
import { useToastStore } from '../src/shared/store/toastStore';
import { useAppStore } from '../src/shared/store/appStore';
import { translate } from '../src/shared/i18n/useI18n';

const t = (key: string, vars?: Record<string, string | number>) => translate('zh-CN', key, vars);

// ConfirmDialog 内部走 useI18n（locale 取 store resolvedLocale）——对齐 zh-CN 断言文案。
beforeEach(() => {
  useAppStore.setState({ resolvedLocale: 'zh-CN' } as any);
});

/** 最近调用首行的固定时刻（formatTime 显式格式断言锚——本地时区构造与格式化同源）。 */
const RECENT_TS = new Date(2026, 8, 13, 9, 5).getTime();

const overviewFixture: UsageOverview = {
  today: {
    calls: 3,
    failedCalls: 1,
    inputTokens: 1200,
    outputTokens: 340,
    thinkingTokens: 90,
    cacheReadTokens: 40,
    totalTokens: 1670,
    estimatedCost: 0.01234,
  },
  last7d: {
    calls: 12,
    failedCalls: 2,
    inputTokens: 9000,
    outputTokens: 2100,
    thinkingTokens: 300,
    cacheReadTokens: 500,
    totalTokens: 11900,
  },
  total: {
    calls: 42,
    failedCalls: 5,
    inputTokens: 123456,
    outputTokens: 23456,
    thinkingTokens: 789,
    cacheReadTokens: 1024,
    totalTokens: 147625,
    estimatedCost: 1.5,
  },
  month: {
    calls: 15,
    failedCalls: 1,
    inputTokens: 30000,
    outputTokens: 8000,
    thinkingTokens: 200,
    cacheReadTokens: 300,
    totalTokens: 38500,
    estimatedCost: 0.8,
  },
  byModel: [
    {
      keyIds: ['key-a'],
      modelId: 'model-pro',
      protocol: 'openai-compatible',
      calls: 8,
      failedCalls: 1,
      inputTokens: 5000,
      outputTokens: 1500,
      thinkingTokens: 200,
      cacheReadTokens: 400,
      totalTokens: 7100,
      estimatedCost: 0.25,
    },
    {
      keyIds: ['key-b', 'key-c'],
      modelId: 'model-free',
      protocol: 'antigravity-cli',
      calls: 4,
      failedCalls: 1,
      inputTokens: 4000,
      outputTokens: 600,
      thinkingTokens: 100,
      cacheReadTokens: 100,
      totalTokens: 4800,
    },
  ],
  byTask: [
    {
      taskType: 'writer-draft',
      calls: 6,
      failedCalls: 0,
      inputTokens: 4000,
      outputTokens: 1000,
      thinkingTokens: 0,
      cacheReadTokens: 0,
      totalTokens: 5000,
    },
    {
      taskType: null,
      calls: 2,
      failedCalls: 1,
      inputTokens: 500,
      outputTokens: 100,
      thinkingTokens: 0,
      cacheReadTokens: 0,
      totalTokens: 600,
    },
  ],
  recent: [
    {
      id: 3,
      ts: RECENT_TS + 1000,
      protocol: 'openai-compatible',
      keyId: 'k-img',
      modelId: 'img-model',
      taskType: 'image-gen',
      sessionKey: null,
      stream: false,
      success: true,
      errorKind: null,
      errorMessage: null,
      inputTokens: null,
      outputTokens: null,
      thinkingTokens: null,
      cacheReadTokens: null,
      totalTokens: null,
      latencyMs: 800,
      firstDeltaMs: null,
      imageCount: 2,
    },
    {
      id: 2,
      ts: RECENT_TS,
      protocol: 'antigravity-cli',
      keyId: 'k1',
      modelId: 'agy-model',
      taskType: 'writer-draft',
      sessionKey: 'chain:1:writer',
      stream: true,
      success: true,
      errorKind: null,
      errorMessage: null,
      inputTokens: 100,
      outputTokens: 50,
      thinkingTokens: 10,
      cacheReadTokens: 0,
      totalTokens: 160,
      latencyMs: 1500,
      firstDeltaMs: 320,
      imageCount: null,
    },
    {
      id: 1,
      ts: RECENT_TS - 1000,
      protocol: 'openai-compatible',
      keyId: 'k1',
      modelId: 'http-model',
      taskType: null,
      sessionKey: null,
      stream: false,
      success: false,
      errorKind: 'quota',
      errorMessage: '402 quota exceeded',
      inputTokens: null,
      outputTokens: null,
      thinkingTokens: null,
      cacheReadTokens: null,
      totalTokens: null,
      latencyMs: 420,
      firstDeltaMs: null,
      imageCount: null,
    },
  ],
  retentionDays: 90,
};

let usageOverviewMock: ReturnType<typeof vi.fn>;
let usageClearMock: ReturnType<typeof vi.fn>;
let openExternalMock: ReturnType<typeof vi.fn>;
let loadPrefsMock: ReturnType<typeof vi.fn>;
let savePrefsMock: ReturnType<typeof vi.fn>;

async function waitForOverviewTiles(): Promise<HTMLElement> {
  return screen.findByRole('region', { name: '用量概览' });
}

beforeEach(() => {
  usageOverviewMock = vi.fn();
  usageClearMock = vi.fn();
  openExternalMock = vi.fn();
  loadPrefsMock = vi.fn();
  savePrefsMock = vi.fn();
  window.localStorage.clear();
  // toast store 是模块级 zustand 单例——跨用例残留会污染计数断言（C3.2 W3 预算通知）。
  useToastStore.setState({ toasts: [] });
  (window as any).closureDesktop = {
    models: {
      usageOverview: (...args: unknown[]) => usageOverviewMock(...(args as [])),
      usageClear: (...args: unknown[]) => usageClearMock(...(args as [])),
    },
    system: { openExternal: (...args: unknown[]) => openExternalMock(...(args as [])) },
    settings: {
      loadUserPreferences: (...args: unknown[]) => loadPrefsMock(...(args as [])),
      saveUserPreferences: (...args: unknown[]) => savePrefsMock(...(args as [])),
    },
  };
});

afterEach(() => {
  cleanup();
  useConfirmStore.setState({ confirmOpen: false, confirmOptions: null, confirmResolve: null });
});

function renderPage() {
  return render(
    <>
      <UsageSettingsPage t={t} />
      <ConfirmDialog />
    </>,
  );
}

describe('UsageSettingsPage 三态', () => {
  it('加载态：overview 未返回前显示加载提示', () => {
    usageOverviewMock.mockReturnValue(new Promise(() => {}));
    renderPage();
    expect(screen.getByText('加载中…')).not.toBeNull();
  });

  it('错误态：overview 返回 null（桥缺席/失败）→ 加载失败提示', async () => {
    usageOverviewMock.mockResolvedValue(null);
    renderPage();
    expect(await screen.findByText('用量数据加载失败。')).not.toBeNull();
  });

  it('空态：全部调用数为 0 → 空提示，表格不渲染', async () => {
    usageOverviewMock.mockResolvedValue({
      ...overviewFixture,
      today: { ...overviewFixture.today, calls: 0 },
      last7d: { ...overviewFixture.last7d, calls: 0 },
      total: { ...overviewFixture.total, calls: 0 },
      byModel: [],
      byTask: [],
      recent: [],
    });
    renderPage();
    expect(
      await screen.findByText((_, el) => (el?.textContent ?? '').startsWith('还没有调用记录')),
    ).not.toBeNull();
    expect(screen.queryByText('按模型分解（近 7 日）')).toBeNull();
  });
});

describe('UsageSettingsPage 聚合与分解（加载完成）', () => {
  beforeEach(() => {
    usageOverviewMock.mockResolvedValue(overviewFixture);
  });

  it('聚合瓦片：千分位 tokens 大数字 + 调用/失败 + 细分 + ¥ 小字带「仅供参考」', async () => {
    renderPage();
    const overviewSection = await waitForOverviewTiles();
    expect(within(overviewSection).getByText('今日')).not.toBeNull();
    expect(screen.getByText('1,670')).not.toBeNull(); // 今日 tokens
    expect(screen.getByText('147,625')).not.toBeNull(); // 累计 tokens
    expect(screen.getByText('3 次调用 · 失败 1 次')).not.toBeNull();
    expect(screen.getByText('42 次调用 · 失败 5 次')).not.toBeNull();
    const text = document.body.textContent ?? '';
    expect(text).toContain('输入 1,200');
    expect(text).toContain('思考 90');
    expect(text).toContain('估算费用 ≈ 0.0123');
    expect(screen.getAllByText('仅供参考').length).toBeGreaterThan(0);
  });

  it('per-model 表：有价行金额 cell 显示换算值，无价行金额 cell 空（不硬造 0）', async () => {
    renderPage();
    expect(await screen.findByText('model-pro')).not.toBeNull();
    const pricedRow = screen.getByText('model-pro').closest('tr')!;
    expect(within(pricedRow).getByText('0.25')).not.toBeNull();
    const unpricedRow = screen.getByText('model-free').closest('tr')!;
    expect(within(unpricedRow).getAllByRole('cell').at(-1)!.textContent).toBe('');
    // ¥ 口径小字（四条）在表下呈现。
    expect(document.body.textContent).toContain('思考 token 按输出价折算');
  });

  it('按档位表：已知 taskType 显示中文环节名（原始 id 在 tooltip）+ NULL 组「未标注」', async () => {
    renderPage();
    // writer-draft 同时出现在档位表与最近调用的档位 cell——复数匹配；原文退到 title。
    const labels = await screen.findAllByText('写手·正文');
    expect(labels.length).toBeGreaterThan(0);
    for (const label of labels) expect(label).toHaveAttribute('title', 'writer-draft');
    expect(screen.queryByText('writer-draft')).toBeNull();
    expect(screen.getAllByText('未标注').length).toBeGreaterThan(0);
    // 档位表 section 锚不变（真实 zh aria-label）。
    const byTask = document.querySelector('section[aria-label="按档位分解（近 7 日）"]')!;
    expect(within(byTask as HTMLElement).getByText('写手·正文')).toBeInTheDocument();
  });

  it('档位名：最近调用里的 image-gen 显示「生图」；未收录的 taskType 原样显示、不带 tooltip', async () => {
    renderPage();
    expect(await screen.findByText('生图')).toHaveAttribute('title', 'image-gen');
    cleanup();
    render(
      <table>
        <tbody>
          <tr>
            <td>
              <TaskTypeCell t={t} taskType="brand-new-flow" />
            </td>
            <td>
              <TaskTypeCell t={t} taskType="odd.key" />
            </td>
          </tr>
        </tbody>
      </table>,
    );
    expect(screen.getByText('brand-new-flow')).not.toHaveAttribute('title');
    expect(screen.getByText('odd.key')).toBeInTheDocument();
    for (const id of [
      'dispatch',
      'bridge-dialogue',
      'kb-query-embed',
      'craft-query-embed',
      'kb-rerank',
    ]) {
      expect(translate('zh-CN', `modelRoles.taskTypes.${id}`)).not.toBe(
        `modelRoles.taskTypes.${id}`,
      );
      expect(translate('en-US', `modelRoles.taskTypes.${id}`)).not.toBe(
        `modelRoles.taskTypes.${id}`,
      );
    }
  });

  it('CR-4：最近调用表 tokens 细分四列（input/output/thinking/cacheRead）+ 时间显式格式（CR-13）', async () => {
    renderPage();
    expect(await screen.findByText('agy-model')).not.toBeNull();
    const okRow = screen.getByText('agy-model').closest('tr')!;
    // 成功行：四细分 + total 各就位（列序对齐 byModel 表头族）。
    const cells = within(okRow).getAllByRole('cell');
    expect(cells.map((c) => c.textContent)).toEqual([
      formatTime(RECENT_TS), // CR-13：弃 toLocaleString 的显式 YYYY-MM-DD HH:mm
      'Antigravity CLI', // protocolColumn（protocolLabel 映射）
      'k1agy-model', // 供应商名（未配置 keys 时回退 keyId k1）主文本 + 次行 modelId
      '写手·正文', // 档位：中文环节名（原始 id 在 title）
      '100',
      '50',
      '10',
      '0', // in / out / thinking / cacheRead
      '160',
      '1.5s · 首字 320ms',
      '成功',
    ]);
    // 失败行：五个 token cell 全 NULL → 明示未上报，不混作零。
    const failRow = screen.getByText('http-model').closest('tr')!;
    expect(within(failRow).getAllByText('未上报')).toHaveLength(5);
  });

  it('最近调用模型列：主文本显示供应商名（key.name），次行显示 modelId，title 保留 keyId · sessionKey', async () => {
    const previous = useAppStore.getState().modelConfig;
    useAppStore.setState({
      modelConfig: {
        keys: [
          {
            id: 'k1',
            name: 'Antigravity Relay',
            protocol: 'antigravity-cli',
            baseUrl: '',
            apiKey: '',
            models: [],
          },
        ],
      },
    } as any);
    try {
      renderPage();
      const matches = await screen.findAllByText('Antigravity Relay');
      const provider = matches.find((element) =>
        element.classList.contains('usage-model-provider'),
      )!;
      const row = provider.closest('tr')!;
      expect(provider.className).toContain('usage-model-provider');
      expect(provider.getAttribute('title')).toBe('k1 · chain:1:writer');
      const model = within(row).getByText('agy-model');
      expect(model.className).toContain('usage-model-id');
      expect(model.className).toContain('usage-model-sub');
    } finally {
      useAppStore.setState({ modelConfig: previous } as any);
    }
  });

  it('CR-2：全 NULL token 窗口 → 瓦片和细分行明示未上报（不显示假 0）', async () => {
    usageOverviewMock.mockResolvedValue({
      ...overviewFixture,
      today: {
        calls: 1,
        failedCalls: 1,
        inputTokens: null,
        outputTokens: null,
        thinkingTokens: null,
        cacheReadTokens: null,
        totalTokens: null,
      },
    });
    renderPage();
    await waitForOverviewTiles();
    const tiles = screen.getAllByTestId('usage-tile');
    const todayTile = tiles[0]!;
    expect(within(todayTile).getByText('未上报')).not.toBeNull();
    expect(within(todayTile).getByText('输入 未上报')).not.toBeNull();
    // 调用数照常显示（未知的是 token，不是调用）。
    expect(within(todayTile).getByText('1 次调用 · 失败 1 次')).not.toBeNull();
  });

  it('CR-3：byModel 折叠行——多键 keyIds 摘要「N 个密钥」+ title 全键；单键原样', async () => {
    renderPage();
    expect(await screen.findByText('model-free')).not.toBeNull();
    const multiRow = screen.getByText('model-free').closest('tr')!;
    expect(within(multiRow).getByText(/2 个密钥/)).not.toBeNull();
    expect(within(multiRow).getByText('model-free').getAttribute('title')).toBe(
      'key-b · key-c · model-free',
    );
    const singleRow = screen.getByText('model-pro').closest('tr')!;
    expect(within(singleRow).getByText(/key-a/)).not.toBeNull();
  });

  it('CR-13：聚合瓦片 section 标签中性（「用量概览」，非「累计」）', async () => {
    renderPage();
    await waitForOverviewTiles();
    const section = document.querySelector('section.usage-tiles');
    expect(section?.getAttribute('aria-label')).toBe('用量概览');
  });

  it('CR-16：近 7 日窗空（全旧记录场景）→ byModel/byTask 空态提示，不渲染 header-only 空表', async () => {
    usageOverviewMock.mockResolvedValue({
      ...overviewFixture,
      byModel: [],
      byTask: [],
    });
    renderPage();
    await waitForOverviewTiles();
    // total.calls > 0（非整页空态）但两分解表空——空态提示（recentEmpty 同款文案）×2。
    expect(screen.queryAllByText('暂无调用记录。').length).toBeGreaterThanOrEqual(2);
    // 两 section 内均无 table（header-only 空表不渲染；recent 表的「档位」列不受影响）。
    expect(
      document.querySelector('section[aria-label="按模型分解（近 7 日）"]')?.querySelector('table'),
    ).toBeNull();
    expect(
      document.querySelector('section[aria-label="按档位分解（近 7 日）"]')?.querySelector('table'),
    ).toBeNull();
  });

  it('最近调用：error_kind 徽标 + 摘要 title / 流式首字耗时（NULL cell 断言归 CR-4 用例）', async () => {
    renderPage();
    expect(await screen.findByText('agy-model')).not.toBeNull();
    expect(screen.getByTitle('402 quota exceeded').textContent).toBe('quota');
    // 成功行（流式）：耗时 1.5s + 首字 320ms。
    expect(
      screen.getByText(
        (_, el) => el?.className === 'usage-table-num' && el.textContent === '1.5s · 首字 320ms',
      ),
    ).not.toBeNull();
    // 生图行（id 3）加入后成功 chip 有两处——复数断言。
    expect(screen.getAllByText('成功').length).toBe(2);
  });

  it('C3.1 M3：生图行张数 cell——imageCount 有值才显示「×N 张」；token 列明示未上报', async () => {
    renderPage();
    expect(await screen.findByText('img-model')).not.toBeNull();
    const imgRow = screen.getByText('img-model').closest('tr')!;
    expect(within(imgRow).getByText('×2 张')).not.toBeNull();
    // 图像 API 无 token 信号：五个 token cell 全部保留 NULL 语义。
    expect(within(imgRow).getAllByText('未上报')).toHaveLength(5);
    // 非生图行（imageCount NULL）不渲染张数。
    const okRow = screen.getByText('agy-model').closest('tr')!;
    expect(within(okRow).queryByText(/×\d+ 张/)).toBeNull();
  });

  it('外链组：三链接点击走 openExternal（URL 常量）+ 标注如实（不含 Antigravity / 无网页通道）', async () => {
    const user = userEvent.setup();
    renderPage();
    expect(await screen.findByText('月度 AI 积分（Google One）')).not.toBeNull();
    await user.click(screen.getByText('月度 AI 积分（Google One）'));
    await user.click(screen.getByText('5 小时/周窗口查看指引'));
    await user.click(screen.getByText('Gemini 聊天用量设置'));
    expect(openExternalMock).toHaveBeenNthCalledWith(1, 'https://one.google.com/ai/activity');
    expect(openExternalMock).toHaveBeenNthCalledWith(
      2,
      'https://antigravity.google/docs/cli/commands/usage/',
    );
    expect(openExternalMock).toHaveBeenNthCalledWith(3, 'https://gemini.google.com/');
    const text = document.body.textContent ?? '';
    expect(text).toContain('不含 Antigravity');
    expect(text).toContain('没有网页查询通道');
    expect(text).toContain('不含 5 小时/周窗口');
  });

  it('ToS 风险备注行渲染（共享组件，文案单源 settings.cliTosRiskNote）', async () => {
    renderPage();
    await waitForOverviewTiles();
    expect(screen.getByText(translate('zh-CN', 'settings.cliTosRiskNote'))).not.toBeNull();
  });

  it('保留天数输入在位：初值 = overview.retentionDays；清空钮在位', async () => {
    renderPage();
    await waitForOverviewTiles();
    // C3.2 W3 起页面有三枚 number 输入——按 id 定位保留天数框。
    expect((document.getElementById('usage-retention-days-input') as HTMLInputElement).value).toBe(
      '90',
    );
    expect(screen.getByText('天')).not.toBeNull();
    expect(screen.getByRole('button', { name: '清空全部记录' })).not.toBeNull();
  });

  it('清空 confirm 流：确认 → usageClear → 重拉 overview + toast', async () => {
    const user = userEvent.setup();
    renderPage();
    await waitForOverviewTiles();
    expect(usageOverviewMock).toHaveBeenCalledTimes(1);
    usageClearMock.mockResolvedValue({ ok: true, deleted: 7 });

    await user.click(screen.getByRole('button', { name: '清空全部记录' }));
    // 确认对话框出现（danger 变体，confirm 钮复用「清空全部记录」文案——scoped 查询）。
    const dialog = await screen.findByRole('alertdialog', {}, { timeout: 5000 });
    await user.click(within(dialog).getByRole('button', { name: '清空全部记录' }));

    expect(usageClearMock).toHaveBeenCalledTimes(1);
    // 清空后重拉 overview。
    await vi.waitFor(() => expect(usageOverviewMock).toHaveBeenCalledTimes(2));
  });

  it('清空 confirm 流：取消 → 不清空不刷新', async () => {
    const user = userEvent.setup();
    renderPage();
    await waitForOverviewTiles();
    await user.click(screen.getByRole('button', { name: '清空全部记录' }));
    const dialog = await screen.findByRole('alertdialog', {}, { timeout: 5000 });
    await user.click(within(dialog).getByRole('button', { name: '取消' }));
    expect(usageClearMock).not.toHaveBeenCalled();
    expect(usageOverviewMock).toHaveBeenCalledTimes(1);
  });
});

describe('保留天数输入（blur 落盘 / 越界钳制 / 回声抑制）', () => {
  beforeEach(() => {
    usageOverviewMock.mockResolvedValue(overviewFixture);
    // 盘面偏好基线：saveUserPreferences 是全量覆盖写，载荷须携盘面既有字段。
    loadPrefsMock.mockResolvedValue({ theme: 'dark', locale: 'zh-CN', usageRetentionDays: 90 });
  });

  function retentionInput(): HTMLInputElement {
    // C3.2 W3 起页面有三枚 number 输入（保留天数 + 预算软/硬线）——按 id 定位非 role。
    return document.getElementById('usage-retention-days-input') as HTMLInputElement;
  }

  it('blur 落盘：改 30 → saveUserPreferences 整对象单字段覆盖 + 重拉 overview + 回显新值', async () => {
    usageOverviewMock
      .mockResolvedValueOnce(overviewFixture)
      .mockResolvedValue({ ...overviewFixture, retentionDays: 30 });
    renderPage();
    await waitForOverviewTiles();
    fireEvent.change(retentionInput(), { target: { value: '30' } });
    fireEvent.blur(retentionInput());
    await vi.waitFor(() => expect(savePrefsMock).toHaveBeenCalledTimes(1));
    const payload = savePrefsMock.mock.calls[0][0] as Record<string, unknown>;
    expect(payload.usageRetentionDays).toBe(30);
    // 整对象整存：盘面既有偏好随载荷同行（shell 全量覆盖写，缺键会打回默认）。
    expect(payload.theme).toBe('dark');
    await vi.waitFor(() => expect(usageOverviewMock).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(retentionInput().value).toBe('30'));
  });

  it('越界钳制：5 → 摔回 7（带内反馈行出现）；9999 → 摔回 730', async () => {
    usageOverviewMock
      .mockResolvedValueOnce(overviewFixture)
      .mockResolvedValueOnce({ ...overviewFixture, retentionDays: 7 })
      .mockResolvedValue({ ...overviewFixture, retentionDays: 730 });
    renderPage();
    await waitForOverviewTiles();
    fireEvent.change(retentionInput(), { target: { value: '5' } });
    expect(screen.getByText(t('usagePanel.retentionRangeWarn'))).not.toBeNull();
    fireEvent.blur(retentionInput());
    await vi.waitFor(() => expect(retentionInput().value).toBe('7'));
    await vi.waitFor(() =>
      expect(
        (savePrefsMock.mock.calls[0]?.[0] as Record<string, unknown>)?.usageRetentionDays,
      ).toBe(7),
    );
    fireEvent.change(retentionInput(), { target: { value: '9999' } });
    fireEvent.blur(retentionInput());
    await vi.waitFor(() => expect(retentionInput().value).toBe('730'));
    await vi.waitFor(() =>
      expect(
        (savePrefsMock.mock.calls[1]?.[0] as Record<string, unknown>)?.usageRetentionDays,
      ).toBe(730),
    );
  });

  it('空输入：blur 回存量显示，零保存', async () => {
    renderPage();
    await waitForOverviewTiles();
    fireEvent.change(retentionInput(), { target: { value: '' } });
    expect(screen.getByText(t('usagePanel.retentionInvalidWarn'))).not.toBeNull();
    fireEvent.blur(retentionInput());
    expect(retentionInput().value).toBe('90');
    expect(savePrefsMock).not.toHaveBeenCalled();
  });

  it('回声抑制：保存成功回显（重拉返回新值）不触发二次保存；未变再 blur 零 IPC', async () => {
    usageOverviewMock
      .mockResolvedValueOnce(overviewFixture)
      .mockResolvedValue({ ...overviewFixture, retentionDays: 30 });
    renderPage();
    await waitForOverviewTiles();
    fireEvent.change(retentionInput(), { target: { value: '30' } });
    fireEvent.blur(retentionInput());
    await vi.waitFor(() => expect(retentionInput().value).toBe('30'));
    await vi.waitFor(() => expect(usageOverviewMock).toHaveBeenCalledTimes(2));
    fireEvent.blur(retentionInput());
    await vi.waitFor(() => expect(savePrefsMock).toHaveBeenCalledTimes(1));
  });

  it('保存失败：error toast + 回存量显示（不丢原值）', async () => {
    renderPage();
    await waitForOverviewTiles();
    savePrefsMock.mockRejectedValue(new Error('disk full'));
    fireEvent.change(retentionInput(), { target: { value: '30' } });
    fireEvent.blur(retentionInput());
    await vi.waitFor(() => expect(savePrefsMock).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(retentionInput().value).toBe('90'));
    expect(
      useToastStore
        .getState()
        .toasts.some(
          (x) => x.message === t('usagePanel.retentionSaveFailed') && x.level === 'error',
        ),
    ).toBe(true);
  });

  it('CR-9：失败回滚用 ref 最新值——await 期间外部重拉翻新 prop 后，失败不 clobber 新值', async () => {
    let rejectSave!: (err: Error) => void;
    savePrefsMock.mockReturnValue(
      new Promise<void>((_resolve, reject) => {
        rejectSave = reject;
      }),
    );
    usageOverviewMock
      .mockResolvedValueOnce(overviewFixture) // 初次加载：retentionDays 90
      .mockResolvedValue({ ...overviewFixture, retentionDays: 45 }); // 手动刷新重拉：45
    const user = userEvent.setup();
    renderPage();
    await waitForOverviewTiles();
    // blur 提交 30 → save 悬挂（pending）；期间用户手动刷新 → prop 翻新 45 → 回显 45。
    fireEvent.change(retentionInput(), { target: { value: '30' } });
    fireEvent.blur(retentionInput());
    const pageHeader = document.querySelector('header')!;
    await user.click(within(pageHeader).getByRole('button', { name: '刷新' }));
    await vi.waitFor(() => expect(retentionInput().value).toBe('45'));
    // save 失败落地：回滚必须读 ref 最新值 45（旧闭包 value=90 会把输入打回陈旧值）。
    rejectSave(new Error('disk full'));
    await vi.waitFor(() => expect(savePrefsMock).toHaveBeenCalledTimes(1));
    expect(retentionInput().value).toBe('45');
    // C3.2 W3 注记：toast store 前不跨用例清理，本断言一直靠上一用例泄漏的同文案 toast
    // 假绿——重置后暴露 save 拒绝链（race→finally→catch→commit）比 waitFor 首查多几个
    // 微任务跳。waitFor 等待 toast 落店 = 用例本意（失败面 toast 如实呈现）。
    await vi.waitFor(() =>
      expect(
        useToastStore
          .getState()
          .toasts.some(
            (x) => x.message === t('usagePanel.retentionSaveFailed') && x.level === 'error',
          ),
      ).toBe(true),
    );
  });
});

describe('纯格式化 helper（确定性，不依赖环境 locale）', () => {
  it('formatTokenCount 千分位分组', () => {
    expect(formatTokenCount(0)).toBe('0');
    expect(formatTokenCount(999)).toBe('999');
    expect(formatTokenCount(1234567)).toBe('1,234,567');
  });

  it('formatCost 最多 4 位小数去尾零，整数不带点', () => {
    expect(formatCost(100)).toBe('100');
    expect(formatCost(0.5)).toBe('0.5');
    expect(formatCost(0.01234)).toBe('0.0123');
    expect(formatCost(1.5000001)).toBe('1.5');
  });

  it('formatLatency：<1s 毫秒 / ≥1s 一位小数秒', () => {
    expect(formatLatency(999)).toBe('999ms');
    expect(formatLatency(1500)).toBe('1.5s');
  });

  it('formatTime：显式 YYYY-MM-DD HH:mm（CR-13——弃 toLocaleString，不依赖环境 locale）', () => {
    // 本地时区构造 + 本地 getter 格式化——同源无时区漂移；分钟补零。
    expect(formatTime(new Date(2026, 8, 13, 9, 5).getTime())).toBe('2026-09-13 09:05');
    expect(formatTime(new Date(2026, 0, 2, 23, 59).getTime())).toBe('2026-01-02 23:59');
  });
});

// ── 2026-11-21 分支 2 共识：已删除文本大模型月度预算冗余建设 + 外链按需展示 ──

describe('UsageSettingsPage 纯只读用量视图（移除文本月度预算 & 隐藏无关 Google One 外链）', () => {
  it('即使后端返回历史 budget 字段也不再渲染文本大模型月度预算表单或预算告警 Toast', async () => {
    usageOverviewMock.mockResolvedValue({
      ...overviewFixture,
      budget: { softCny: 0.5, hardCny: 2, state: 'hard', monthSpentCny: 3.5 },
    });
    renderPage();
    await waitForOverviewTiles();
    expect(screen.queryByTestId('usage-budget-section')).toBeNull();
    expect(document.getElementById('usage-budget-soft-input')).toBeNull();
    expect(document.getElementById('usage-budget-hard-input')).toBeNull();
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });

  it('未配置或使用过 Antigravity CLI 时不强推 Google One / Antigravity 配额外链', async () => {
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      modelConfig: { keys: [] },
    } as any);
    usageOverviewMock.mockResolvedValue({
      ...overviewFixture,
      byModel: [overviewFixture.byModel[0]!],
      recent: [overviewFixture.recent[0]!],
    });
    renderPage();
    await waitForOverviewTiles();
    expect(screen.queryByText('月度 AI 积分（Google One）')).toBeNull();
    expect(screen.queryByText('5 小时/周窗口查看指引')).toBeNull();
  });

  it('配置了 Antigravity CLI 供应商时仍正常显示官方配额外链', async () => {
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      modelConfig: {
        keys: [
          {
            id: 'agy-1',
            name: 'Antigravity',
            protocol: 'antigravity-cli',
            baseUrl: '',
            apiKey: '',
            models: [],
          },
        ],
      },
    } as any);
    usageOverviewMock.mockResolvedValue({
      ...overviewFixture,
      byModel: [],
      recent: [],
    });
    renderPage();
    expect(await screen.findByText('月度 AI 积分（Google One）')).not.toBeNull();
  });
});

// ── 增强生成 / 多量纲多币种计费展示（配置单价推算、未知禁 0、已知小计、口径隔离）──

describe('UsageSettingsPage 多量纲多币种计费展示契约', () => {
  it('无新域计费数据（纯 legacy 或空 billing 对象）：保持 3 张概览卡、8 列 byModel、11 列 recent，零新增区块', async () => {
    usageOverviewMock.mockResolvedValue({
      ...overviewFixture,
      month: {
        ...overviewFixture.month,
        billing: { byCurrency: [], unpricedCalls: 0 },
      },
    });
    renderPage();
    await waitForOverviewTiles();

    // 概览卡严格保持 3 张（今日 / 近 7 日 / 累计），不挂载第 4 张「本月」卡。
    const tiles = screen.getAllByTestId('usage-tile');
    expect(tiles).toHaveLength(3);
    expect(document.querySelector('section.usage-tiles--with-month')).toBeNull();
    expect(within(screen.getByRole('region', { name: '用量概览' })).queryByText('本月')).toBeNull();
    expect(screen.queryByTestId('usage-budget-section')).toBeNull();
    expect(screen.queryByTestId('usage-billing-group')).toBeNull();

    // byModel 保持 8 列，不追加 usageBilling.costNote。
    const byModelSection = document.querySelector('section[aria-label="按模型分解（近 7 日）"]')!;
    expect(within(byModelSection as HTMLElement).getAllByRole('columnheader')).toHaveLength(8);
    expect(screen.queryByText(t('usageBilling.costNote'))).toBeNull();

    // recent 保持 11 列，不挂载「估算费用」列。
    const recentSection = document.querySelector(
      `section[aria-label="${t('usagePanel.recent')}"]`,
    )!;
    expect(within(recentSection as HTMLElement).getAllByRole('columnheader')).toHaveLength(11);
    expect(screen.queryByText(t('usageBilling.recentCostColumn'))).toBeNull();
  });

  it('本月新域计费激活：挂载第 4 张「本月」卡（今日→近7日→本月→累计）且不再渲染文本月度预算区', async () => {
    usageOverviewMock.mockResolvedValue({
      ...overviewFixture,
      month: {
        ...overviewFixture.month,
        estimatedCost: 0.8,
        billing: {
          byCurrency: [
            {
              currency: 'CNY',
              usageMeasurement: 'actual',
              knownSubtotal: 12.5,
              complete: true,
              missingUnits: [],
              calls: 4,
            },
          ],
          unpricedCalls: 0,
        },
      },
    });
    renderPage();
    const overviewSection = await waitForOverviewTiles();
    expect(within(overviewSection).getByText('本月')).not.toBeNull();

    const tilesSection = document.querySelector('section.usage-tiles');
    expect(tilesSection?.classList.contains('usage-tiles--with-month')).toBe(true);
    const tiles = screen.getAllByTestId('usage-tile');
    expect(tiles).toHaveLength(4);
    expect(tiles.map((tile) => tile.querySelector('.usage-tile-window')?.textContent)).toEqual([
      '今日',
      '近 7 日',
      '本月',
      `累计${t('usagePanel.totalRetentionNote')}`,
    ]);

    const monthTile = tiles[2]!;
    expect(within(monthTile).getByText('传统 Token（¥）')).toBeInTheDocument();
    expect(within(monthTile).getByText('组件单价推算')).toBeInTheDocument();
    expect(within(monthTile).getByText('非账单实扣')).toBeInTheDocument();
    expect(within(monthTile).getByText('CNY ≈ 12.5')).toBeInTheDocument();
    expect(within(monthTile).getByText('实报用量')).toBeInTheDocument();
    expect(within(monthTile).getByText('4 次')).toBeInTheDocument();

    expect(screen.queryByTestId('usage-budget-section')).toBeNull();
  });

  it('仅 unpricedCalls > 0 时同样挂载「本月」卡并显示「N 次调用未配组件单价」', async () => {
    usageOverviewMock.mockResolvedValue({
      ...overviewFixture,
      month: {
        ...overviewFixture.month,
        estimatedCost: undefined,
        billing: {
          byCurrency: [],
          unpricedCalls: 3,
        },
      },
    });
    renderPage();
    const overviewSection = await waitForOverviewTiles();
    expect(within(overviewSection).getByText('本月')).not.toBeNull();
    const tiles = screen.getAllByTestId('usage-tile');
    expect(tiles).toHaveLength(4);
    expect(within(tiles[2]!).getByText('3 次调用未配组件单价')).toBeInTheDocument();
  });

  it('多币种与计量状态严格分离：三分支渲染（complete / 已知小计+缺项 / unknown 禁 0 金额 / 实报 0 合法显示）', async () => {
    const richBilling: UsageBillingSummary = {
      byCurrency: [
        {
          currency: 'CNY',
          usageMeasurement: 'actual',
          knownSubtotal: 0,
          complete: true,
          missingUnits: [],
          calls: 1,
        },
        {
          currency: 'EUR',
          usageMeasurement: 'actual',
          knownSubtotal: 0.42,
          complete: true,
          missingUnits: [],
          calls: 3,
        },
        {
          currency: 'USD',
          usageMeasurement: 'actual',
          knownSubtotal: 0.15,
          complete: false,
          missingUnits: ['requests', 'decisions'],
          calls: 2,
        },
        {
          currency: 'USD',
          usageMeasurement: 'estimated',
          knownSubtotal: 0.08,
          complete: true,
          missingUnits: [],
          calls: 1,
        },
        {
          currency: 'USD',
          usageMeasurement: 'unknown',
          knownSubtotal: 0,
          complete: false,
          missingUnits: ['input-tokens', 'output-tokens'],
          calls: 2,
        },
      ],
      unpricedCalls: 2,
    };

    usageOverviewMock.mockResolvedValue({
      ...overviewFixture,
      last7d: {
        ...overviewFixture.last7d,
        estimatedCost: 0.25,
        billing: richBilling,
      },
      byModel: [
        {
          ...overviewFixture.byModel[0]!,
          estimatedCost: 0.25,
          billing: richBilling,
        },
        overviewFixture.byModel[1]!,
      ],
    });

    renderPage();
    await waitForOverviewTiles();

    const last7dTile = screen.getAllByTestId('usage-tile')[1]!;
    // 1. 实报 0 用量（complete: true, knownSubtotal: 0）合法显示 ≈ 0
    expect(within(last7dTile).getByText('CNY ≈ 0')).toBeInTheDocument();
    // 2. EUR 完整推算
    expect(within(last7dTile).getByText('EUR ≈ 0.42')).toBeInTheDocument();
    // 3. USD actual 缺失项：仅展示「已知小计」并列出缺项，绝不冒充完整 USD ≈ 0.15，也不与 USD estimated 合并成 0.23
    expect(within(last7dTile).getByText('USD 已知小计 ≈ 0.15')).toBeInTheDocument();
    expect(within(last7dTile).queryByText('USD ≈ 0.15')).toBeNull();
    expect(within(last7dTile).getByText('缺：请求数、判定数')).toBeInTheDocument();
    // 4. USD estimated 独立分列
    expect(within(last7dTile).getByText('USD ≈ 0.08')).toBeInTheDocument();
    expect(within(last7dTile).getByText('估算用量')).toBeInTheDocument();
    expect(within(last7dTile).queryByText(/0\.23/)).toBeNull();
    // 5. USD unknown：严格只显币种 + 数量未报 + 次数 + 缺项，绝不显示 0 或已知小计
    const unknownItem = last7dTile.querySelector(
      '.usage-billing-item[data-measurement="unknown"]',
    )!;
    expect(unknownItem).not.toBeNull();
    expect(unknownItem.textContent).toContain('USD');
    expect(unknownItem.textContent).toContain('数量未报');
    expect(unknownItem.textContent).toContain('2 次');
    expect(unknownItem.textContent).toContain('缺：输入 Token、输出 Token');
    expect(unknownItem.textContent).not.toContain('0');
    expect(unknownItem.textContent).not.toContain('已知小计');
    // 6. 并存 unpricedCalls 提示
    expect(within(last7dTile).getByText('另有 2 次调用未配组件单价')).toBeInTheDocument();

    // byModel 保持 8 列，混合行同时显示传统 ¥ 与组件单价分组，纯 legacy 无价行仍为空串，底部追加新口径说明
    const byModelSection = document.querySelector('section[aria-label="按模型分解（近 7 日）"]')!;
    expect(within(byModelSection as HTMLElement).getAllByRole('columnheader')).toHaveLength(8);
    const proRow = screen.getByText('model-pro').closest('tr')!;
    expect(within(proRow).getByText('¥ ≈ 0.25')).toBeInTheDocument();
    expect(within(proRow).getByText('传统 ¥')).toBeInTheDocument();
    expect(within(proRow).getByText('EUR ≈ 0.42')).toBeInTheDocument();
    const freeRow = screen.getByText('model-free').closest('tr')!;
    expect(within(freeRow).getAllByRole('cell').at(-1)!.textContent).toBe('');
    expect(screen.getByText(t('usageBilling.costNote'))).toBeInTheDocument();
  });

  it('最近调用第 12 列（估算费用）、非 Token 计费单元、enhanced-decision:* 档位与禁显 budgetAttemptId', async () => {
    usageOverviewMock.mockResolvedValue({
      ...overviewFixture,
      recent: [
        {
          id: 101,
          ts: RECENT_TS + 4000,
          protocol: 'openai-compatible',
          keyId: 'k-eur',
          modelId: 'judge-eur',
          taskType: 'enhanced-decision:content-rating',
          sessionKey: 'sess-rating',
          stream: false,
          success: true,
          errorKind: null,
          errorMessage: null,
          inputTokens: 200,
          outputTokens: 20,
          thinkingTokens: 0,
          cacheReadTokens: 0,
          totalTokens: 220,
          latencyMs: 610,
          firstDeltaMs: null,
          imageCount: null,
          budgetAttemptId: 'attempt-secret-001',
          billableUsage: {
            inputTokens: 200,
            outputTokens: 20,
            requests: 1,
            decisions: 2,
            measurement: 'actual',
          },
          billing: {
            currency: 'EUR',
            usageMeasurement: 'actual',
            knownSubtotal: 0.035,
            complete: true,
            missingUnits: [],
            calls: 1,
          },
        },
        {
          id: 102,
          ts: RECENT_TS + 3000,
          protocol: 'anthropic-compatible',
          keyId: 'k-usd-part',
          modelId: 'validator-usd',
          taskType: 'enhanced-decision:goal-validation',
          sessionKey: null,
          stream: false,
          success: true,
          errorKind: null,
          errorMessage: null,
          inputTokens: 150,
          outputTokens: 30,
          thinkingTokens: null,
          cacheReadTokens: null,
          totalTokens: 180,
          latencyMs: 920,
          firstDeltaMs: null,
          imageCount: null,
          billableUsage: {
            inputTokens: 150,
            outputTokens: 30,
            decisions: 1,
            measurement: 'estimated',
          },
          billing: {
            currency: 'USD',
            usageMeasurement: 'estimated',
            knownSubtotal: 0.012,
            complete: false,
            missingUnits: ['requests'],
            calls: 1,
          },
        },
        {
          id: 103,
          ts: RECENT_TS + 2000,
          protocol: 'openai-compatible',
          keyId: 'k-usd-unk',
          modelId: 'checker-unknown',
          taskType: 'enhanced-decision:assertion-check',
          sessionKey: null,
          stream: false,
          success: false,
          errorKind: 'network',
          errorMessage: 'upstream reset',
          inputTokens: null,
          outputTokens: null,
          thinkingTokens: null,
          cacheReadTokens: null,
          totalTokens: null,
          latencyMs: 310,
          firstDeltaMs: null,
          imageCount: null,
          budgetAttemptId: 'attempt-secret-002',
          billing: {
            currency: 'USD',
            usageMeasurement: 'unknown',
            knownSubtotal: 0,
            complete: false,
            missingUnits: ['input-tokens', 'decisions'],
            calls: 1,
          },
        },
        {
          id: 104,
          ts: RECENT_TS + 1000,
          protocol: 'codex-cli',
          keyId: 'k-unpriced',
          modelId: 'cli-unpriced',
          taskType: 'writer-draft',
          sessionKey: null,
          stream: false,
          success: true,
          errorKind: null,
          errorMessage: null,
          inputTokens: 80,
          outputTokens: 10,
          thinkingTokens: 0,
          cacheReadTokens: 0,
          totalTokens: 90,
          latencyMs: 1200,
          firstDeltaMs: null,
          imageCount: null,
          billableUsage: {
            inputTokens: 80,
            outputTokens: 10,
            requests: 1,
            measurement: 'actual',
          },
        },
        overviewFixture.recent[1]!, // 纯 legacy 行（agy-model）
      ],
    });

    renderPage();
    await screen.findByText('judge-eur');

    const recentSection = document.querySelector(
      `section[aria-label="${t('usagePanel.recent')}"]`,
    )!;
    const headers = within(recentSection as HTMLElement).getAllByRole('columnheader');
    expect(headers).toHaveLength(12);
    expect(headers[9]!.textContent).toBe('估算费用');
    expect(headers[10]!.textContent).toBe('耗时');

    // Row 101: 完整推算 + 非 Token 单元（请求 ×1 · 判定 ×2）+ enhanced-decision:content-rating
    const eurRow = screen.getByText('judge-eur').closest('tr')!;
    expect(within(eurRow).getByText('请求 ×1 · 判定 ×2')).toBeInTheDocument();
    expect(within(eurRow).getByText('增强判定·内容分级')).toHaveAttribute(
      'title',
      'enhanced-decision:content-rating',
    );
    const eurCostCell = within(eurRow).getAllByRole('cell')[9]!;
    expect(eurCostCell.textContent).toContain('EUR ≈ 0.035');
    expect(eurCostCell.textContent).toContain('实报用量');
    expect(eurCostCell.textContent).not.toContain('1 次');

    // Row 102: 缺失单元已知小计 + 判定 ×1 + enhanced-decision:goal-validation
    const partRow = screen.getByText('validator-usd').closest('tr')!;
    expect(within(partRow).getByText('判定 ×1')).toBeInTheDocument();
    expect(within(partRow).getByText('增强判定·目标校验')).toHaveAttribute(
      'title',
      'enhanced-decision:goal-validation',
    );
    const partCostCell = within(partRow).getAllByRole('cell')[9]!;
    expect(partCostCell.textContent).toContain('USD 已知小计 ≈ 0.012');
    expect(partCostCell.textContent).toContain('估算用量');
    expect(partCostCell.textContent).toContain('缺：请求数');

    // Row 103: unknown（失败尝试未返 billableUsage 但模型配了组件单价）→ 数量未报，严禁出现 0 或已知小计
    const unkRow = screen.getByText('checker-unknown').closest('tr')!;
    expect(within(unkRow).getByText('增强判定·断言核查')).toHaveAttribute(
      'title',
      'enhanced-decision:assertion-check',
    );
    const unkCostCell = within(unkRow).getAllByRole('cell')[9]!;
    expect(unkCostCell.textContent).toContain('USD');
    expect(unkCostCell.textContent).toContain('数量未报');
    expect(unkCostCell.textContent).toContain('缺：输入 Token、判定数');
    expect(unkCostCell.textContent).not.toContain('0');
    expect(unkCostCell.textContent).not.toContain('已知小计');

    // Row 104: 有 billableUsage 但无 billing → 未配单价
    const unpricedRow = screen.getByText('cli-unpriced').closest('tr')!;
    expect(within(unpricedRow).getByText('请求 ×1')).toBeInTheDocument();
    expect(within(unpricedRow).getAllByRole('cell')[9]!.textContent).toBe('未配单价');

    // Row legacy: 纯 legacy 行在 12 列表格中估算费用列保持空，不误标「未配单价」
    const legacyRow = screen.getByText('agy-model').closest('tr')!;
    expect(within(legacyRow).getAllByRole('cell')[9]!.textContent).toBe('');

    // budgetAttemptId 严禁出现在任何可见文本或属性/title 中
    expect(document.body.innerHTML).not.toContain('attempt-secret-001');
    expect(document.body.innerHTML).not.toContain('attempt-secret-002');
  });
});
