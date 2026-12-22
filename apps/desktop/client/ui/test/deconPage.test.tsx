/**
 * 「拆书」页组件测试（E10.3b W6——jsdom + mock IPC；handler 真身归 W5 壳波）。
 *
 * 覆盖（dispatch W6 清单）：
 * - 列表渲染（材料名解析 + 状态徽章）+ 选中 job → 详情装载（decon:get）+ pass 进度聚合行
 *   + running 横幅（progress 事件驱动——当前 pass + elapsed）；
 * - 闸门暂停态：paused + review pending → 闸门卡（词典/实体展示）+ 确认按钮 →
 *   approve-review + start（确认即续跑——design §6）+ toast；
 * - craft 闸门：pending craft → decon:products 全量拉取 + p4 findings 按维分组渲染；
 * - 五 tab 切换：章评列表（meta）→ 单取全文（decon:reports kind+unit）；
 * - 导出禁用态：无当前项目 → 风格导出按钮 disabled；有项目 + payload → 写前确认列节 →
 *   decon:export-style；
 * - capped 横幅 + 调预算续跑（budget 面 + decon:start 带 budget）；
 * - 新建向导：材料选择（F-12 过滤提示）→ 深度档预填 → create 回执预估卡 → start。
 *
 * mock 形态照 spec/ui/testing.md + craftPage.test.tsx 谱：useI18n mock（t 返回键名）+
 * hand-made vi.fn 挂桥 + data-* 锚 + 真实 useAppStore 两步落种。
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/shared/i18n/useI18n', () => ({
  useI18n: (locale: string) => ({
    // 插值形 mock：键名 + 变量值拼接（实体名/书名/节名等插值面可断言）。
    t: (key: string, vars?: Record<string, string | number>) =>
      key + (vars !== undefined ? `:${Object.values(vars).join(',')}` : ''),
    tArray: () => [],
    ready: true,
  }),
  translate: (locale: string, key: string) => key,
  detectSystemLocale: () => 'zh-CN',
  availableLocales: ['zh-CN', 'en-US'],
}));

import { DeconPage } from '../src/features/decon/DeconPage';
import { useAppStore } from '../src/shared/store/appStore';
import { useCocreationModalStore } from '../src/features/cocreation/cocreationModalStore';
import { parseDeconArcOptions } from '../src/features/decon/DeconUnitFilterBar';
import { useConfirmStore } from '../src/shared/store/confirmStore';
import { useToastStore } from '../src/shared/store/toastStore';
import type {
  DeconCreateInput,
  DeconJob,
  DeconJobDetail,
  DeconProductRow,
  MaterialSummary,
} from '@closure/shared-contracts';

// ── fixtures ──

function jobFixture(over: Partial<DeconJob> = {}): DeconJob {
  return {
    jobId: 'decon-aaaaaaaaaaaa',
    materialRef: 'global:mat-aaaaaaaaaaaa',
    tier: 'fine',
    dimensions: ['qingxu'],
    status: 'running',
    budget: { totalTokens: null, perPass: {} },
    cost: { totalTokens: 12345, calls: 8, byPass: {}, estimated: true },
    materialContentHash: `sha256:${'a'.repeat(64)}`,
    derivedHash: `sha256:${'b'.repeat(64)}`,
    error: null,
    createdAt: '2026-09-05T00:00:00.000Z',
    updatedAt: '2026-09-05T00:00:00.000Z',
    ...over,
  };
}

function detailFixture(over: Partial<DeconJobDetail> = {}): DeconJobDetail {
  return {
    job: jobFixture(),
    passStates: [
      {
        jobId: 'decon-aaaaaaaaaaaa',
        pass: 'p1b',
        unit: '0',
        status: 'done',
        outputRef: 'facts:0',
        outputHash: null,
        updatedAt: '2026-09-05T00:00:00.000Z',
      },
      {
        jobId: 'decon-aaaaaaaaaaaa',
        pass: 'p1b',
        unit: '1',
        status: 'done',
        outputRef: 'facts:1',
        outputHash: null,
        updatedAt: '2026-09-05T00:00:00.000Z',
      },
      {
        jobId: 'decon-aaaaaaaaaaaa',
        pass: 'p1b',
        unit: '2',
        status: 'running',
        outputRef: null,
        outputHash: null,
        updatedAt: '2026-09-05T00:00:00.000Z',
      },
      {
        jobId: 'decon-aaaaaaaaaaaa',
        pass: 'p2',
        unit: 'world',
        status: 'done',
        outputRef: 'canon:world',
        outputHash: null,
        updatedAt: '2026-09-05T00:00:00.000Z',
      },
    ],
    // CR-1 拍板 B：章标标签表（缺省空表 = 旧载荷形态——UI 回落「材料第 N 章」）。
    chapterLabels: {},
    fresh: true,
    canon: [],
    dictionary: null,
    entities: [],
    reviews: [],
    reportCounts: {},
    ...over,
  };
}

function materialFixture(over: Partial<MaterialSummary> = {}): MaterialSummary {
  return {
    materialId: 'mat-aaaaaaaaaaaa',
    scope: 'global',
    projectId: null,
    kind: 'prose',
    name: '小说一',
    format: 'txt',
    medium: 'novel',
    tier: 'unspecified',
    author: null,
    lang: null,
    originDate: null,
    sourcePath: 'materials/novel.txt',
    status: 'ready',
    charCount: 120000,
    chapterCount: 40,
    chapterMethod: 'regex',
    chapterConfidence: 'high',
    scanned: false,
    nonUtf8: false,
    parseNotes: [],
    ingestedAt: '2026-09-05T08:00:00.000Z',
    ...over,
  };
}

// ── 桥 mock（文件级单 mock）──

const listJobsSpy = vi.fn(async (): Promise<DeconJob[]> => [jobFixture()]);
const getJobSpy = vi.fn(async (): Promise<DeconJobDetail | null> => detailFixture());
const createSpy = vi.fn(async (_input: DeconCreateInput) => ({
  ok: true as const,
  job: jobFixture({ jobId: 'decon-cccccccccccc' }),
  // 真实数据形态（CR-18）：继承 pass（p1a）不在 byPass——estimateDeconCost 对 p1Reusable 省行，
  // UI 侧按 inheritedP1 旗标合成注记行。
  inheritedP1: { p1a: true, p1b: false, p1c: false },
  estimate: { totalTokens: 999999, byPass: { p3a: 999999 } },
}));
const startSpy = vi.fn(async () => ({
  ok: true as const,
  job: jobFixture({ status: 'running' }),
  noop: false,
}));
const pauseSpy = vi.fn(async () => ({ ok: true as const, job: jobFixture({ status: 'paused' }) }));
const cancelSpy = vi.fn(async () => ({
  ok: true as const,
  job: jobFixture({ status: 'cancelled' }),
}));
const deleteSpy = vi.fn(async () => ({ ok: true as const }));
const approveReviewSpy = vi.fn(async () => ({
  ok: true as const,
  review: {
    jobId: 'decon-aaaaaaaaaaaa',
    checkpoint: 'dictionary' as const,
    status: 'approved' as const,
    note: null,
    updatedAt: '2026-09-05T00:00:00.000Z',
  },
}));
// E10.3b W7 小补③：stale 确认重跑（shell 侧 confirm+start 一体——单次 invoke）。
const confirmRerunSpy = vi.fn(async () => ({
  ok: true as const,
  job: jobFixture({ status: 'running' }),
}));
const productsSpy = vi.fn(
  async (): Promise<{ fresh: boolean; products: DeconProductRow[] }> => ({
    fresh: true,
    products: [],
  }),
);
const reportsSpy = vi.fn(async () => ({ fresh: true, list: [], report: null }));
const exportStyleSpy = vi.fn(async () => ({
  ok: true as const,
  writtenSections: ['voice', 'syntax'],
}));
const listMaterialsSpy = vi.fn(async (): Promise<MaterialSummary[]> => [materialFixture()]);
const craftCardListSpy = vi.fn(async () => []);

function installBridge() {
  (window as any).closureDesktop = {
    decon: {
      deconList: listJobsSpy,
      deconGet: getJobSpy,
      deconCreate: createSpy,
      deconStart: startSpy,
      deconPause: pauseSpy,
      deconCancel: cancelSpy,
      deconDelete: deleteSpy,
      deconApproveReview: approveReviewSpy,
      deconConfirmRerun: confirmRerunSpy,
      deconProducts: productsSpy,
      deconReports: reportsSpy,
      deconExportStyle: exportStyleSpy,
      onDeconProgress: () => () => {},
    },
    assets: { listMaterials: listMaterialsSpy },
    craft: { craftCardList: craftCardListSpy },
  };
}

/** 两步落种（mirror craftPage.test.tsx）：先项目/页面态，后 decon 数据面。 */
function seedState(decon: Record<string, unknown> = {}) {
  useAppStore.setState({
    currentProject: null,
    resolvedLocale: 'zh-CN',
    mainView: 'page',
    activePage: 'decon',
    agentPanelOpen: false,
  } as any);
  useAppStore.setState({
    deconWizardOpen: false,
    deconSelectedJobId: null,
    deconOutputTab: 'reading',
    deconJobsLoaded: false,
    deconJobs: [],
    deconJobsLoading: false,
    deconJobsError: null,
    deconDetail: null,
    deconDetailLoading: false,
    deconDetailError: null,
    deconProgress: {},
    deconProducts: {},
    deconProductsLoading: false,
    deconReportMetas: [],
    deconReportMetasLoadedFor: null,
    deconReportsLoading: false,
    deconReportContent: null,
    deconReportContentKey: null,
    deconReportContentLoading: false,
    deconReportCache: {},
    ...decon,
  } as any);
}

function lastToast(): { message: string; level: string } | undefined {
  const toasts = useToastStore.getState().toasts;
  return toasts.length > 0 ? toasts[toasts.length - 1] : undefined;
}

function query(selector: string): HTMLElement {
  const el = document.querySelector(selector);
  if (el === null) throw new Error(`missing ${selector}`);
  return el as HTMLElement;
}

beforeEach(() => {
  vi.clearAllMocks();
  installBridge();
  useToastStore.setState({ toasts: [] });
  useConfirmStore.setState({ confirmOpen: false, confirmOptions: null, confirmResolve: null });
});

afterEach(() => {
  cleanup();
});

/** 选中 job 并等详情落场。 */
async function openJob(detail: DeconJobDetail = detailFixture()) {
  getJobSpy.mockResolvedValue(detail);
  seedState({
    deconJobs: [detail.job],
    deconJobsLoaded: true,
    deconSelectedJobId: detail.job.jobId,
  });
  await act(async () => {
    render(<DeconPage />);
  });
  await waitFor(() => {
    expect(document.querySelector(`[data-decon-panel="${detail.job.jobId}"]`)).not.toBeNull();
  });
}

describe('列表 + 详情装载', () => {
  it('F8 CR-10：末任务删空后 stale 选中归零 → hero 唯一空态恢复（不再无任何空态文案）', async () => {
    // 清单空 + 选中残留（删除末任务/项目切换的极端时序）——此前 hero 被 hasSelection 抑制
    // 且 D-7 已删侧栏空态块 = 整页零空态。
    seedState({
      deconJobs: [],
      deconJobsLoaded: true,
      deconSelectedJobId: 'decon-bbbbbbbbbbbb',
    });
    await act(async () => {
      render(<DeconPage />);
    });
    await waitFor(() => {
      expect(document.querySelector('[data-decon-empty="empty-hero"]')).not.toBeNull();
    });
    // stale jobId 已从 store 归零（残留选中不再流入详情面）。
    expect(useAppStore.getState().deconSelectedJobId).toBeNull();
  });

  it('job 行渲染（材料名解析 + 状态徽章）→ 点击装载详情 + pass 聚合行', async () => {
    seedState({ deconJobs: [jobFixture()], deconJobsLoaded: true });
    await act(async () => {
      render(<DeconPage />);
    });
    // 材料名解析（listMaterials mock 返回「小说一」）。
    await waitFor(() => {
      expect(
        query('[data-decon-job="decon-aaaaaaaaaaaa"] .decon-jobrow-name').textContent,
      ).toContain('小说一');
    });
    expect(query('[data-decon-empty="no-selection"]').textContent).toContain(
      'decon.list.noSelection',
    );
    expect(query('[data-decon-job-status="running"]')).toBeTruthy();
    fireEvent.click(query('[data-decon-job="decon-aaaaaaaaaaaa"]'));
    await waitFor(() => {
      expect(getJobSpy).toHaveBeenCalledWith({ jobId: 'decon-aaaaaaaaaaaa' });
    });
    await waitFor(() => {
      expect(document.querySelector('[data-decon-panel="decon-aaaaaaaaaaaa"]')).not.toBeNull();
    });
    // pass 聚合：p1b 2/3 + p2 1/1。
    expect(query('[data-decon-pass="p1b"]').textContent).toContain('2/3');
    expect(query('[data-decon-pass="p2"]').textContent).toContain('1/1');
    // 报告 meta 拉取（列表面）。
    expect(reportsSpy).toHaveBeenCalledWith({ jobId: 'decon-aaaaaaaaaaaa' });
  });

  it('running 横幅 = progress 事件驱动（当前 pass + elapsed）+ 暂停动作；章号材料相对引用（C5/F19 零序号算术）/arcs 专项键（CR-17 progress 路径）', async () => {
    await openJob(detailFixture());
    await act(async () => {
      useAppStore.setState({
        deconProgress: {
          'decon-aaaaaaaaaaaa': {
            jobId: 'decon-aaaaaaaaaaaa',
            status: 'running',
            pass: 'p3a',
            unit: '12',
            elapsedMs: 65000,
          },
        },
      } as any);
    });
    expect(query('[data-decon-banner="running"]').textContent).toContain('decon.banner.running');
    // C5/F19：0 基 '12' → 「材料第 12 章」（原始 index——不再 +1 冒充书内章号）。
    expect(query('[data-decon-progress-current="p3a"]').textContent).toContain(
      'decon.unit.materialChapter:12',
    );
    // running 态动作排：暂停在位。
    expect(query('[data-decon-action="pause"]')).toBeTruthy();
    // p3b 单行哨兵 unit（'arcs'）走专项键——progress 路径不再泄漏字面量（CR-17）。
    await act(async () => {
      useAppStore.setState({
        deconProgress: {
          'decon-aaaaaaaaaaaa': {
            jobId: 'decon-aaaaaaaaaaaa',
            status: 'running',
            pass: 'p3b',
            unit: 'arcs',
            elapsedMs: 65000,
          },
        },
      } as any);
    });
    expect(query('[data-decon-progress-current="p3b"]').textContent).toContain('decon.unit.arcs');
  });

  it('running 横幅每秒本地推进已耗时并在退出 running 后停止；当前进度行不显示 tok 或重复 0s', async () => {
    await openJob(detailFixture());
    vi.useFakeTimers();
    try {
      await act(async () => {
        useAppStore.setState({
          deconProgress: {
            'decon-aaaaaaaaaaaa': {
              jobId: 'decon-aaaaaaaaaaaa',
              status: 'running',
              pass: 'p1a',
              unit: '',
              elapsedMs: 0,
              passDone: 0,
              passTotal: 1,
              costTokens: 9876,
            },
          },
        } as any);
      });
      const current = query('[data-decon-progress-current="p1a"]').textContent ?? '';
      expect(current).toContain('decon.progress.runningStepWithCount');
      expect(current).not.toContain('tok');
      expect(current).not.toContain('0s');
      expect(query('[data-decon-banner="running"]').textContent).toContain('0s');

      await act(async () => {
        vi.advanceTimersByTime(4000);
      });
      expect(query('[data-decon-banner="running"]').textContent).toContain('4s');

      await act(async () => {
        useAppStore.setState({ deconProgress: {} } as any);
      });
      expect(query('[data-decon-banner="running"]').textContent).toBe('decon.status.running');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('人审闸门（design §6——闸门暂停优先 + 确认即续跑）', () => {
  it('dictionary 闸门：实体/词典展示 + note 软提示（CR-10）+ 确认 → approve-review（壳内自动续跑——UI 零二次 start，CR-3）+ toast', async () => {
    await openJob(
      detailFixture({
        job: jobFixture({ status: 'paused' }),
        dictionary: {
          materialRef: 'global:mat-aaaaaaaaaaaa',
          derivedHash: `sha256:${'b'.repeat(64)}`,
          entries: [{ name: '林拾', type: 'person', confidence: 0.9 }],
        },
        entities: [
          {
            materialRef: 'global:mat-aaaaaaaaaaaa',
            derivedHash: `sha256:${'b'.repeat(64)}`,
            canonicalName: '林拾',
            type: 'person',
            aliases: [],
            mentions: [],
            audit: { sources: [], droppedAliases: 0 },
            mentionsTotal: 12,
            mentionsTruncated: false,
          },
        ],
        reviews: [
          {
            jobId: 'decon-aaaaaaaaaaaa',
            checkpoint: 'dictionary',
            status: 'pending',
            note: null,
            updatedAt: '2026-09-05T00:00:00.000Z',
          },
        ],
      }),
    );
    // 闸门卡 + 横幅（gate-paused 优先于 paused）+ note 软提示（闸门暂停事件的 note 面——CR-10）。
    await act(async () => {
      useAppStore.setState({
        deconProgress: {
          'decon-aaaaaaaaaaaa': {
            jobId: 'decon-aaaaaaaaaaaa',
            status: 'paused',
            pass: null,
            note: '待人工确认：词典与实体（P1c 产物）',
          },
        },
      } as any);
    });
    expect(query('[data-decon-banner="gate-paused"]')).toBeTruthy();
    expect(query('[data-decon-banner-note]').textContent).toContain('待人工确认：词典与实体');
    expect(query('[data-decon-gate="dictionary"]')).toBeTruthy();
    expect(query('[data-decon-gate-dictionary="1"]')).toBeTruthy();
    expect(query('[data-decon-gate-entities="1"]').textContent).toContain('林拾');
    fireEvent.click(query('[data-decon-action="approve-review"]'));
    await waitFor(() => {
      expect(approveReviewSpy).toHaveBeenCalledWith({
        jobId: 'decon-aaaaaaaaaaaa',
        checkpoint: 'dictionary',
      });
    });
    // CR-3：壳 handler 唯一 start 所有者——UI 零二次 start（approve 即壳内自动续跑）。
    expect(startSpy).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(lastToast()?.message).toBe('decon.toast.gateApproved');
    });
  });

  it('截断提示（CR-11）：词典/实体超 50 条 → 「+N 条未展示」提示行', async () => {
    const entries = Array.from({ length: 60 }, (_, i) => ({
      name: `词条${i}`,
      type: 'concept',
      confidence: 0.8,
    }));
    await openJob(
      detailFixture({
        job: jobFixture({ status: 'paused' }),
        dictionary: {
          materialRef: 'global:mat-aaaaaaaaaaaa',
          derivedHash: `sha256:${'b'.repeat(64)}`,
          entries,
        },
        entities: [],
        reviews: [
          {
            jobId: 'decon-aaaaaaaaaaaa',
            checkpoint: 'dictionary',
            status: 'pending',
            note: null,
            updatedAt: '2026-09-05T00:00:00.000Z',
          },
        ],
      }),
    );
    expect(query('[data-decon-gate-dictionary="60"]')).toBeTruthy();
    expect(query('[data-decon-truncated="10"]').textContent).toContain(
      'decon.review.truncatedHint',
    );
  });

  it('craft 闸门：products 按茎拉取（passStem p4——CR-8 通道前缀过滤）+ p4 findings 按维分组渲染（payload 形态守卫；style 行排除归 UI）', async () => {
    productsSpy.mockResolvedValueOnce({
      fresh: true,
      products: [
        {
          jobId: 'decon-aaaaaaaaaaaa',
          pass: 'p4:qingxu',
          unit: 'ch:1',
          payload: {
            findings: [
              {
                insight: '爽点间隔稳定在两章内',
                elaboration: '主角每次受压后两章内兑现回报。',
                evidence: [{ paraRange: { start: 3, end: 5 }, quote: '他笑了。' }],
                craftHint: { category: 'qingxu', tags: ['爽点'] },
              },
            ],
            synthesis: '小结',
          },
          updatedAt: '2026-09-05T00:00:00.000Z',
        },
        {
          jobId: 'decon-aaaaaaaaaaaa',
          pass: 'p4:style',
          unit: 'all',
          payload: { sections: {} }, // style 维不进 findings 分组（通道层不裁剪——UI 消费面滤）
          updatedAt: '2026-09-05T00:00:00.000Z',
        },
      ],
    });
    await openJob(
      detailFixture({
        job: jobFixture({ status: 'paused', tier: 'fine', dimensions: ['qingxu'] }),
        reviews: [
          {
            jobId: 'decon-aaaaaaaaaaaa',
            checkpoint: 'craft',
            status: 'pending',
            note: null,
            updatedAt: '2026-09-05T00:00:00.000Z',
          },
        ],
      }),
    );
    await waitFor(() => {
      expect(productsSpy).toHaveBeenCalledWith({ jobId: 'decon-aaaaaaaaaaaa', passStem: 'p4' });
    });
    await waitFor(() => {
      expect(query('[data-decon-gate="craft"]')).toBeTruthy();
    });
    const finding = query('[data-decon-finding="qingxu:0"]');
    expect(finding.textContent).toContain('爽点间隔稳定在两章内');
    expect(finding.textContent).toContain('他笑了。');
    expect(finding.textContent).toContain('craft.category.qingxu');
  });

  it('用户暂停（无 pending review）→ paused 横幅 + 继续动作（不显闸门卡）', async () => {
    await openJob(detailFixture({ job: jobFixture({ status: 'paused' }) }));
    expect(query('[data-decon-banner="paused"]')).toBeTruthy();
    expect(document.querySelector('[data-decon-gate]')).toBeNull();
    expect(query('[data-decon-action="resume"]')).toBeTruthy();
  });
});

describe('产出阅读五 tab', () => {
  it('章评列表（meta）→ 单取全文（decon:reports kind+unit）+ 锚点区（CR-25——CR-1 真实章标/段落区间/引文有则显示）', async () => {
    reportsSpy.mockResolvedValue({
      fresh: true,
      list: [
        {
          kind: 'chapter_review',
          unit: 'ch:1',
          dimension: null,
          updatedAt: '2026-09-05T00:00:00.000Z',
        },
        {
          kind: 'chapter_review',
          unit: 'ch:2',
          dimension: null,
          updatedAt: '2026-09-05T00:00:00.000Z',
        },
      ],
      report: null,
    });
    // CR-1 拍板 B：章评行与锚点区消费 chapterLabels 真实章标（材料 index 1/2）。
    await openJob(detailFixture({ chapterLabels: { 1: '第 2 章遇袭', 2: '第 3 章夜雨' } }));
    fireEvent.click(query('[data-decon-tab="chapters"]'));
    await waitFor(() => {
      expect(query('[data-decon-report-row="chapter_review:ch:1"]')).toBeTruthy();
    });
    expect(query('[data-decon-report-row="chapter_review:ch:2"]')).toBeTruthy();
    reportsSpy.mockResolvedValueOnce({
      fresh: true,
      list: [],
      report: {
        jobId: 'decon-aaaaaaaaaaaa',
        kind: 'chapter_review',
        unit: 'ch:1',
        contentMd: '# 第 1 章导读\n这章做对了什么…',
        anchors: [
          // 章号材料 index 0 基（CR-1 拍板 B：呈现用 chapterLabels 真实章标，缺键回落材料第 N 章）。
          { chapterIndex: 1, charStart: 0, charEnd: 120, paraStart: 3, paraEnd: 5 },
          // 带引文摘要（「有则显示」面——契约行今日无 quote，防御读兼容）。
          {
            chapterIndex: 2,
            charStart: 40,
            charEnd: 80,
            paraStart: 1,
            paraEnd: 2,
            quote: '刀光落在她肩上的一瞬',
          },
        ],
        dimension: null,
        updatedAt: '2026-09-05T00:00:00.000Z',
      } as never,
    });
    fireEvent.click(query('[data-decon-report-row="chapter_review:ch:1"]'));
    await waitFor(() => {
      expect(reportsSpy).toHaveBeenLastCalledWith({
        jobId: 'decon-aaaaaaaaaaaa',
        kind: 'chapter_review',
        unit: 'ch:1',
      });
    });
    await waitFor(() => {
      expect(query('.decon-reportmd').textContent).toContain('第 1 章导读');
    });
    // 锚点区（E2E「锚点可追」落物）：章标/段落区间行 + 引文摘要。
    expect(query('[data-decon-report-anchors="2"]')).toBeTruthy();
    const anchor0 = query('[data-decon-anchor="0"]');
    expect(anchor0.textContent).toContain('decon.output.anchorRow');
    // CR-1：章标 = chapterLabels 真实章标（材料 index 1）——非 index 算术。
    expect(anchor0.textContent).toContain('第 2 章遇袭');
    expect(anchor0.textContent).toContain('3,5'); // 段落区间插值。
    expect(query('[data-decon-anchor="1"]').textContent).toContain('刀光落在她肩上的一瞬');
  });

  it('canon tab：U2/F17 人读卡片（按域字段 + null 折叠 + anchors/provenance 摘要）+「AI 视图」开关回 JSON', async () => {
    const span = { chapterIndex: 1, charStart: 0, charEnd: 120, paraStart: 3, paraEnd: 5 };
    const provenance = {
      source: 'decon' as const,
      materialId: 'mat-aaaaaaaaaaaa',
      bookTitle: '小说一',
    };
    await openJob(
      detailFixture({
        canon: [
          {
            jobId: 'decon-aaaaaaaaaaaa',
            domain: 'character',
            name: '林拾',
            payload: {
              evidence: 'inferred',
              portrait: {
                identity: '高中生侦探',
                speechPattern: '说话简短',
                abilities: null,
                neverDo: '不杀人',
                traits: [
                  { name: '重情', mutability: 'immutable', note: '为友涉险' },
                  { name: '成长', mutability: 'evolvable' },
                ],
              },
              aliases: ['小林'],
              mentions: { chapters: [0, 3], total: 12, entries: [] },
            },
            anchors: [span],
            provenance,
            updatedAt: '2026-09-05T00:00:00.000Z',
          } as never,
          {
            jobId: 'decon-aaaaaaaaaaaa',
            domain: 'rule',
            name: '灵气复苏',
            payload: { evidence: 'exact', statement: '三十年前灵气复苏' },
            anchors: [span],
            provenance,
            updatedAt: '2026-09-05T00:00:00.000Z',
          } as never,
        ] as never,
      }),
    );
    fireEvent.click(query('[data-decon-tab="canon"]'));
    await waitFor(() => {
      expect(query('[data-decon-canon-entry="林拾"]')).toBeTruthy();
    });
    const entry = query('[data-decon-canon-entry="林拾"]');
    // 按域字段卡片：画像字段 + 特质行（可变性 chip + note）+ 别名 + 出场章数。
    expect(entry.textContent).toContain('高中生侦探');
    expect(entry.textContent).toContain('重情');
    expect(entry.textContent).toContain('decon.canonCard.traitImmutable');
    expect(entry.textContent).toContain('为友涉险');
    expect(entry.textContent).toContain('小林');
    expect(entry.textContent).toContain('decon.canonCard.mentions');
    // 证据档 chip + anchors/provenance 摘要行。
    expect(query('[data-decon-canon-evidence="inferred"]').textContent).toContain(
      'decon.canonCard.evidenceInferred',
    );
    expect(entry.textContent).toContain('decon.canonCard.anchorsCount:1');
    expect(entry.textContent).toContain('小说一');
    // null 字段折叠（abilities 不渲染）+ rule 域 statement 字段卡。
    expect(entry.querySelector('[data-decon-canon-field="abilities"]')).toBeNull();
    expect(query('[data-decon-canon-entry="灵气复苏"]').textContent).toContain('三十年前灵气复苏');
    // 「AI 视图」开关：开 → JSON 直出（同人消费面）。
    fireEvent.click(query('[data-decon-canon-view="human"]'));
    expect(query('[data-decon-canon-view]').getAttribute('data-decon-canon-view')).toBe('ai');
    expect(
      query('[data-decon-canon-entry="林拾"]').querySelector('.decon-canonentry-payload'),
    ).not.toBeNull();
    expect(
      query('[data-decon-canon-entry="林拾"]').querySelector('[data-decon-canon-field="identity"]'),
    ).toBeNull();
  });

  it('F18：粗拆档风格 tab 无 style_report → 回落 p3b stats 行 styleStats 三数字摘要 + 细拆解锁说明', async () => {
    productsSpy.mockResolvedValue({
      fresh: true,
      products: [
        {
          jobId: 'decon-aaaaaaaaaaaa',
          pass: 'p3b',
          unit: 'stats',
          payload: {
            book: { chapterCount: 98 },
            arcs: [],
            styleStats: {
              sentenceChars: { count: 42000, min: 2, avg: 18.4, max: 96, sigma: 9.1 },
              paragraphChars: { count: 5600, min: 10, avg: 132.7, max: 890, sigma: 80.2 },
              dialogueLineRatio: 0.42,
            },
          },
          updatedAt: '2026-09-05T00:00:00.000Z',
        },
      ],
    });
    reportsSpy.mockResolvedValue({ fresh: true, list: [], report: null });
    await openJob(
      detailFixture({ job: jobFixture({ status: 'done', tier: 'coarse', dimensions: [] }) }),
    );
    fireEvent.click(query('[data-decon-tab="style"]'));
    await waitFor(() => {
      expect(productsSpy).toHaveBeenCalledWith({ jobId: 'decon-aaaaaaaaaaaa', pass: 'p3b' });
    });
    await waitFor(() => {
      expect(query('[data-decon-style-stats]')).toBeTruthy();
    });
    const stats = query('[data-decon-style-stats]');
    expect(stats.textContent).toContain('decon.output.styleSentenceLabel');
    expect(query('[data-decon-style-stat="sentence"]').textContent).toContain(
      'decon.output.styleDistribution:42000,18,96',
    );
    expect(query('[data-decon-style-stat="dialogue"]').textContent).toContain(
      'decon.output.styleDialogueRatio:42',
    );
    expect(query('[data-decon-style-needs-fine]').textContent).toContain(
      'decon.output.styleNeedsFine',
    );
  });

  it('风格导出禁用态：无当前项目 → disabled + 提示', async () => {
    await openJob();
    fireEvent.click(query('[data-decon-tab="style"]'));
    const btn = query('[data-decon-action="export-style"]') as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(query('[data-decon-style-export]').textContent).toContain(
      'decon.output.styleExportNoProject',
    );
  });

  it('风格导出全链：payload 节清单写前确认 → decon:export-style', async () => {
    productsSpy.mockResolvedValueOnce({
      fresh: true,
      products: [
        {
          jobId: 'decon-aaaaaaaaaaaa',
          pass: 'p4:style',
          unit: 'all',
          payload: {
            sections: { voice: '声音画像', stats: '统计', excerpt: '节选', appendix: '附录' },
            excerptAnchors: [],
            bookTitle: '小说一',
            materialId: 'mat-aaaaaaaaaaaa',
          },
          updatedAt: '2026-09-05T00:00:00.000Z',
        },
      ],
    });
    reportsSpy.mockResolvedValue({
      fresh: true,
      list: [
        {
          kind: 'style_report',
          unit: 'all',
          dimension: 'style',
          updatedAt: '2026-09-05T00:00:00.000Z',
        },
      ],
      report: null,
    });
    useAppStore.setState({
      currentProject: { projectId: '00001', name: 'P1', path: '/proj-1', type: 'novel' },
    } as any);
    getJobSpy.mockResolvedValue(detailFixture());
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      mainView: 'page',
      activePage: 'decon',
      agentPanelOpen: false,
      deconJobs: [detailFixture().job],
      deconJobsLoaded: true,
      deconSelectedJobId: detailFixture().job.jobId,
      deconDetail: null,
      deconDetailLoading: false,
      deconDetailError: null,
      deconOutputTab: 'reading',
      deconReportMetas: [],
      deconReportMetasLoadedFor: null,
      deconReportContent: null,
      deconReportContentKey: null,
      deconReportCache: {},
    } as any);
    await act(async () => {
      render(<DeconPage />);
    });
    await waitFor(() => {
      expect(
        document.querySelector(`[data-decon-panel="${detailFixture().job.jobId}"]`),
      ).not.toBeNull();
    });
    fireEvent.click(query('[data-decon-tab="style"]'));
    const btn = query('[data-decon-action="export-style"]') as HTMLButtonElement;
    expect(btn.disabled).toBe(false);
    fireEvent.click(btn);
    await waitFor(() => {
      expect(productsSpy).toHaveBeenCalledWith({ jobId: 'decon-aaaaaaaaaaaa', pass: 'p4:style' });
    });
    // 写前确认（列节）——手动放行 confirm 槽。
    await waitFor(() => {
      expect(useConfirmStore.getState().confirmOptions?.title).toBe(
        'decon.output.styleExportConfirmTitle',
      );
    });
    expect(useConfirmStore.getState().confirmOptions?.message).toContain('voice');
    await act(async () => {
      useConfirmStore.getState().resolveConfirm(true);
    });
    await waitFor(() => {
      expect(exportStyleSpy).toHaveBeenCalledWith({
        jobId: 'decon-aaaaaaaaaaaa',
        projectId: '00001',
      });
    });
    await waitFor(() => {
      expect(lastToast()?.message).toContain('decon.output.styleExportDone');
    });
  });
});

describe('capped 挂起 + 调预算续跑', () => {
  it('capped 横幅（提示调预算）+ budget 面应用 → decon:start 带 budget', async () => {
    await openJob(detailFixture({ job: jobFixture({ status: 'capped', error: '预算用尽' }) }));
    expect(query('[data-decon-banner="capped"]')).toBeTruthy();
    fireEvent.click(query('[data-decon-action="resume-budget"]'));
    fireEvent.change(query('[data-decon-field="resume-budget"]'), { target: { value: '500000' } });
    fireEvent.click(query('[data-decon-action="budget-apply"]'));
    await waitFor(() => {
      expect(startSpy).toHaveBeenCalledWith({
        jobId: 'decon-aaaaaaaaaaaa',
        budget: { totalTokens: 500000 },
      });
    });
  });
});

describe('failed 续跑动线（C7/F11/CR-8——后端 decon:start 对 failed→retry，UI 露出主按钮）', () => {
  it('failed 态失败点在 p1b（存在非 done 章号行）→「从{章标}继续」（章标 = chapterLabels 真实章标——CR-1）→ decon:start；删除降次按钮样式', async () => {
    await openJob(
      detailFixture({
        job: jobFixture({ status: 'failed', error: '第 3 章提取输出因 token 上限截断——已挂起' }),
        passStates: [
          ...['0', '1', '2'].map((u) => ({
            jobId: 'decon-aaaaaaaaaaaa',
            pass: 'p1b',
            unit: u,
            status: 'done' as const,
            outputRef: null,
            outputHash: null,
            updatedAt: '2026-09-05T00:00:00.000Z',
          })),
          {
            jobId: 'decon-aaaaaaaaaaaa',
            pass: 'p1b',
            unit: '3',
            status: 'failed' as const,
            outputRef: null,
            outputHash: null,
            updatedAt: '2026-09-05T00:00:00.000Z',
          },
        ],
        // CR-1 拍板 B：落点章 3 的真实章标（无简介伪章书里 index 3 = 书内第 3 章）。
        chapterLabels: { 0: '简介（卷首）', 3: '第 3 章 古碑微光' },
      }),
    );
    const btn = query('[data-decon-action="resume"]') as HTMLButtonElement;
    // 落点 = 最大 done(2) + 1 = 3——章标用 chapterLabels 真实章标（非「材料第 3 章」）。
    expect(btn.textContent).toContain('decon.action.resumeFromChapter');
    expect(btn.textContent).toContain('第 3 章 古碑微光');
    expect(btn.disabled).toBe(false);
    fireEvent.click(btn);
    await waitFor(() => {
      expect(startSpy).toHaveBeenCalledWith({ jobId: 'decon-aaaaaaaaaaaa' });
    });
    // U35：删除降次按钮（破坏性兜底非主 CTA）。
    expect(query('[data-decon-action="delete"]').className).toContain('decon-action--secondary');
  });

  it('CR-8：失败点在后续 pass（p1b 章号行全 done）→ 中性「继续拆解」不假造章号；缺章标表回落「材料第 N 章」', async () => {
    await openJob(
      detailFixture({
        job: jobFixture({ status: 'failed', error: 'p2 域归纳截断' }),
        passStates: [
          ...['0', '1'].map((u) => ({
            jobId: 'decon-aaaaaaaaaaaa',
            pass: 'p1b',
            unit: u,
            status: 'done' as const,
            outputRef: null,
            outputHash: null,
            updatedAt: '2026-09-05T00:00:00.000Z',
          })),
          {
            jobId: 'decon-aaaaaaaaaaaa',
            pass: 'p2',
            unit: 'world',
            status: 'failed' as const,
            outputRef: null,
            outputHash: null,
            updatedAt: '2026-09-05T00:00:00.000Z',
          },
        ],
      }),
    );
    const btn = query('[data-decon-action="resume"]') as HTMLButtonElement;
    expect(btn.textContent).toContain('decon.action.resumeDecon');
    expect(btn.textContent).not.toContain('decon.action.resumeFromChapter');
  });

  it('CR-8/CR-1 回落：失败点在 p1b 首章（零 done）且无章标表 →「从材料第 0 章继续」（首章即重入点，不假造 null）', async () => {
    await openJob(
      detailFixture({
        job: jobFixture({ status: 'failed', error: '第 1 章提取失败' }),
        passStates: [
          {
            jobId: 'decon-aaaaaaaaaaaa',
            pass: 'p1b',
            unit: '0',
            status: 'failed' as const,
            outputRef: null,
            outputHash: null,
            updatedAt: '2026-09-05T00:00:00.000Z',
          },
        ],
      }),
    );
    const btn = query('[data-decon-action="resume"]') as HTMLButtonElement;
    expect(btn.textContent).toContain('decon.action.resumeFromChapter');
    expect(btn.textContent).toContain('decon.unit.materialChapter:0');
  });

  it('U17/U7：列表行 failed error 截断行 + createdAt 时间戳（非 failed 态无 error 行）', async () => {
    seedState({
      deconJobs: [
        jobFixture({
          status: 'failed',
          error: '第 3 章提取输出因 token 上限截断（finishReason=length）——已挂起，不落半程产物',
        }),
        jobFixture({ jobId: 'decon-bbbbbbbbbbbb', status: 'running' }),
      ],
      deconJobsLoaded: true,
    });
    await act(async () => {
      render(<DeconPage />);
    });
    const errorRow = query('[data-decon-job-error]');
    expect(errorRow.textContent).toContain('第 3 章提取输出因 token 上限截断');
    // 时间戳两行都在（数据面纯渲染——decon:list 行的 createdAt）。
    expect(query('[data-decon-job-created="2026-09-05T00:00:00.000Z"]').textContent).not.toBe('');
    // 非 failed 态无 error 行。
    expect(
      document.querySelector('[data-decon-job="decon-bbbbbbbbbbbb"] [data-decon-job-error]'),
    ).toBeNull();
  });
});

describe('U4 总进度条（当前 pass done/total + 第 N/M 章 + 诚实 ETA）', () => {
  it('running 事件 pass 命中 passStates 聚合 → 主条 done/total + ETA（≥3 done 线性外推）+ 当前相位 第 N（共 M）', async () => {
    const base = Date.parse('2026-09-05T08:00:00.000Z');
    await openJob(
      detailFixture({
        job: jobFixture({ status: 'running' }),
        passStates: [
          ...[0, 1, 2, 3].map((i) => ({
            jobId: 'decon-aaaaaaaaaaaa',
            pass: 'p1b',
            unit: String(i),
            status: 'done' as const,
            outputRef: null,
            outputHash: null,
            updatedAt: new Date(base + i * 60_000).toISOString(),
          })),
          ...['4', '5'].map((u) => ({
            jobId: 'decon-aaaaaaaaaaaa',
            pass: 'p1b',
            unit: u,
            status: 'pending' as const,
            outputRef: null,
            outputHash: null,
            updatedAt: new Date(base).toISOString(),
          })),
        ],
      }),
    );
    await act(async () => {
      useAppStore.setState({
        deconProgress: {
          'decon-aaaaaaaaaaaa': {
            jobId: 'decon-aaaaaaaaaaaa',
            status: 'running',
            pass: 'p1b',
            unit: '4',
            elapsedMs: 30_000,
          },
        },
      } as any);
    });
    const bar = query('[data-decon-progress-total="p1b"]');
    // 主条 4/6 + ETA（4 done × 60s 间隔 × 剩余 2 = 2m）。
    expect(bar.textContent).toContain('decon.progress.total:4,6');
    expect(bar.textContent).toContain('decon.progress.eta:2m00s');
    // CR-19：pass 覆盖辅行（p1b 4/6 未完 → 已完成 0/1）。
    expect(query('[data-decon-progress-passes="0/1"]').textContent).toContain(
      'decon.progress.passCoverage',
    );
    // 当前相位行「材料第 4 章（共 6）」。
    const current = query('[data-decon-progress-current="p1b"]');
    expect(current.textContent).toContain(
      'decon.progress.unitOfTotal:decon.unit.materialChapter:4,6',
    );
  });

  it('ETA 样本不足（done < 3）省略；非 running 无总条', async () => {
    await openJob(
      detailFixture({
        job: jobFixture({ status: 'running' }),
        passStates: ['0', '1'].map((u) => ({
          jobId: 'decon-aaaaaaaaaaaa',
          pass: 'p1b',
          unit: u,
          status: 'done' as const,
          outputRef: null,
          outputHash: null,
          updatedAt: '2026-09-05T08:00:00.000Z',
        })),
      }),
    );
    await act(async () => {
      useAppStore.setState({
        deconProgress: {
          'decon-aaaaaaaaaaaa': {
            jobId: 'decon-aaaaaaaaaaaa',
            status: 'running',
            pass: 'p1b',
            unit: '2',
            elapsedMs: 5_000,
          },
        },
      } as any);
    });
    expect(query('[data-decon-progress-total="p1b"]').textContent).not.toContain(
      'decon.progress.eta',
    );
    // 非 running（无 live running 事件）不渲染总条。
    await act(async () => {
      useAppStore.setState({ deconProgress: {} } as any);
    });
    expect(document.querySelector('[data-decon-progress-total]')).toBeNull();
  });

  it('预计剩余随计时器递减且封顶不归零；passTotal=0 时退回 runningStep 不渲染 0/0', async () => {
    await openJob(
      detailFixture({
        job: jobFixture({ status: 'running' }),
        passStates: [
          ...['0', '1', '2', '3'].map((u, i) => ({
            jobId: 'decon-aaaaaaaaaaaa',
            pass: 'p1b',
            unit: u,
            status: 'done' as const,
            outputRef: null,
            outputHash: null,
            updatedAt: `2026-09-05T08:0${i}:00.000Z`,
          })),
          ...['4', '5'].map((u) => ({
            jobId: 'decon-aaaaaaaaaaaa',
            pass: 'p1b',
            unit: u,
            status: 'pending' as const,
            outputRef: null,
            outputHash: null,
            updatedAt: '2026-09-05T08:03:00.000Z',
          })),
        ],
      }),
    );
    vi.useFakeTimers();
    try {
      await act(async () => {
        useAppStore.setState({
          deconProgress: {
            'decon-aaaaaaaaaaaa': {
              jobId: 'decon-aaaaaaaaaaaa',
              status: 'running',
              pass: 'p1b',
              unit: '4',
              elapsedMs: 30_000,
              passDone: 0,
              passTotal: 0,
            },
          },
        } as any);
      });
      const current = query('[data-decon-progress-current="p1b"]').textContent ?? '';
      expect(current).toContain('decon.progress.runningStep:');
      expect(current).not.toContain('runningStepWithCount');
      const total = query('[data-decon-progress-total="p1b"]');
      expect(total.textContent).toContain('decon.progress.eta:2m00s');
      const barBefore = parseFloat(
        (total.querySelector('.decon-progress-total-bar') as HTMLElement).style.width,
      );

      await act(async () => {
        vi.advanceTimersByTime(5_000);
      });
      expect(query('[data-decon-progress-total="p1b"]').textContent).toContain(
        'decon.progress.eta:1m55s',
      );
      const barAfter = parseFloat(
        (total.querySelector('.decon-progress-total-bar') as HTMLElement).style.width,
      );
      expect(barAfter).toBeGreaterThan(barBefore);
      // Capped strictly below (done + 1) / total = 5 / 6 ≈ 83.33%.
      await act(async () => {
        vi.advanceTimersByTime(180_000);
      });
      expect(query('[data-decon-progress-total="p1b"]').textContent).toContain(
        'decon.progress.eta:1s',
      );
      const barCapped = parseFloat(
        (total.querySelector('.decon-progress-total-bar') as HTMLElement).style.width,
      );
      expect(barCapped).toBeLessThan(83);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('F15/U3/U34：done 后自动开首报告 + 完成横幅「打开读法」', () => {
  it('done + meta 装载 → 自动开首份读法（latch 防切 tab 重置劫持）；横幅按钮强制开', async () => {
    reportsSpy.mockResolvedValue({
      fresh: true,
      list: [
        {
          kind: 'book_reading',
          unit: 'all',
          dimension: null,
          updatedAt: '2026-09-05T00:00:00.000Z',
        },
        {
          kind: 'chapter_review',
          unit: 'ch:1',
          dimension: null,
          updatedAt: '2026-09-05T00:00:00.000Z',
        },
      ],
      report: {
        jobId: 'decon-aaaaaaaaaaaa',
        kind: 'book_reading',
        unit: 'all',
        contentMd: '# 书级读法\n全书骨架…',
        anchors: [],
        dimension: null,
        updatedAt: '2026-09-05T00:00:00.000Z',
      },
    });
    await openJob(detailFixture({ job: jobFixture({ status: 'done' }) }));
    // CR-19：pass 覆盖辅行——默认 fixture p2 1/1 已完 + p1b 2/3 未完 → 已完成 1/2。
    expect(query('[data-decon-progress-passes="1/2"]').textContent).toContain(
      'decon.progress.passCoverage',
    );
    // 自动开首报告（reading 默认 tab——正文落场）。
    await waitFor(() => {
      expect(reportsSpy).toHaveBeenCalledWith({
        jobId: 'decon-aaaaaaaaaaaa',
        kind: 'book_reading',
        unit: 'all',
      });
    });
    await waitFor(() => {
      expect(query('[data-decon-report-md]').textContent).toContain('书级读法');
    });
    // U34：完成横幅「打开读法」按钮在位。
    expect(query('[data-decon-action="open-reading"]')).toBeTruthy();
    // latch：切章评 tab（自动开章评首篇）再切回 reading——book_reading 不重置重取。
    const readingFetches = () =>
      reportsSpy.mock.calls.filter((c) => (c[0] as { kind?: string }).kind === 'book_reading')
        .length;
    const beforeSwitch = readingFetches();
    fireEvent.click(query('[data-decon-tab="chapters"]'));
    await waitFor(() => {
      expect(
        reportsSpy.mock.calls.some((c) => (c[0] as { kind?: string }).kind === 'chapter_review'),
      ).toBe(true);
    });
    fireEvent.click(query('[data-decon-tab="reading"]'));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
    expect(readingFetches()).toBe(beforeSwitch);
    // 横幅按钮（用户显式动作）不受 latch 约束——强制开首份读法。
    fireEvent.click(query('[data-decon-action="open-reading"]'));
    await waitFor(() => {
      expect(readingFetches()).toBe(beforeSwitch + 1);
    });
  });

  it('U5：reading 正文空态 hint（belt）+ 粗拆档 chapters/scenes 空态注明档位解锁', async () => {
    reportsSpy.mockResolvedValue({ fresh: true, list: [], report: null });
    await openJob(
      detailFixture({ job: jobFixture({ status: 'done', tier: 'coarse', dimensions: [] }) }),
    );
    // reading 有 metas 空（readingEmpty 空态）——hint 在正文区（无 metas → 空态文案不显 hint）。
    fireEvent.click(query('[data-decon-tab="chapters"]'));
    await waitFor(() => {
      expect(query('[data-decon-coarse-locked]').textContent).toContain(
        'decon.output.coarseLockedHint',
      );
    });
  });
});

describe('stale 确认重跑（W7 小补③——不再引导「删除后重拆」）', () => {
  it('stale 横幅 + 确认重跑按钮 → decon:confirm-rerun + toast', async () => {
    await openJob(
      detailFixture({
        job: jobFixture({ status: 'stale', error: '材料已变更' }),
        fresh: false,
        freshReason: 'stale',
      }),
    );
    expect(query('[data-decon-banner="stale"]')).toBeTruthy();
    expect(query('[data-decon-status="stale"]')).toBeTruthy();
    const btn = query('[data-decon-action="confirm-rerun"]') as HTMLButtonElement;
    expect(btn.textContent).toContain('decon.action.confirmRerun');
    expect(btn.disabled).toBe(false);
    fireEvent.click(btn);
    await waitFor(() => {
      expect(confirmRerunSpy).toHaveBeenCalledWith({ jobId: 'decon-aaaaaaaaaaaa' });
    });
    await waitFor(() => {
      expect(lastToast()?.message).toBe('decon.toast.confirmRerunStarted');
    });
  });

  it('非 stale 态不显确认重跑按钮（动作只随 stale 横幅出现）', async () => {
    await openJob(detailFixture({ job: jobFixture({ status: 'done' }) }));
    expect(document.querySelector('[data-decon-action="confirm-rerun"]')).toBeNull();
  });
});

describe('手艺卡跳转区', () => {
  it('done job → craft 卡计数 + 跳转（openCraftForMaterial + setActivePage craft）', async () => {
    craftCardListSpy.mockResolvedValueOnce([{ cardId: 'card-aaaaaaaaaaaa' }] as any);
    await openJob(detailFixture({ job: jobFixture({ status: 'done' }) }));
    await waitFor(() => {
      expect(craftCardListSpy).toHaveBeenCalledWith({ materialId: 'mat-aaaaaaaaaaaa' });
    });
    await waitFor(() => {
      expect(query('[data-decon-craft-zone]').textContent).toContain('decon.output.craftZoneCount');
    });
    fireEvent.click(query('[data-decon-action="jump-craft"]'));
    await waitFor(() => {
      const s = useAppStore.getState();
      expect(s.currentProject ? s.activePage : s.homeSection).toBe('craft');
      expect(s.craftMaterialFilter).toBe('mat-aaaaaaaaaaaa');
    });
  });
});

describe('新建向导（Wave 1.3 过滤 + 深度档预填 + 预估卡）', () => {
  it('排除提示（零章）+ deep 预填 + create → 预估卡 → start', async () => {
    listMaterialsSpy.mockResolvedValue([
      materialFixture(),
      materialFixture({
        materialId: 'mat-bbbbbbbbbbbb',
        name: '零章材料',
        chapterCount: 0,
        chapterConfidence: 'low',
      }),
    ]);
    seedState({ deconJobs: [], deconJobsLoaded: true });
    await act(async () => {
      render(<DeconPage />);
    });
    fireEvent.click(query('[data-decon-action="new-job"]'));
    await waitFor(() => {
      expect(query('[data-decon-wizard]')).toBeTruthy();
    });
    // Wave 1.3：排除提示（1 份零章材料）。
    await waitFor(() => {
      expect(query('[data-decon-material-excluded="1"]')).toBeTruthy();
    });
    // 切完整拆书模式后再选材料 + 深度档（预填全 12）。
    fireEvent.click(query('[data-decon-mode="full_decon"]'));
    fireEvent.change(query('[data-decon-field="material"]'), {
      target: { value: 'mat-aaaaaaaaaaaa' },
    });
    fireEvent.click(query('[data-decon-tier="deep"]'));
    expect(document.querySelectorAll('[data-decon-dim].is-active').length).toBe(12);
    fireEvent.click(query('[data-decon-action="create"]'));
    await waitFor(() => {
      expect(createSpy).toHaveBeenCalledWith({
        materialId: 'mat-aaaaaaaaaaaa',
        tier: 'deep',
        dimensions: expect.arrayContaining(['huoke', 'qingxu']),
        reviewCheckpoints: true,
        scope: { mode: 'full' },
        concurrency: 3,
      });
    });
    // 预估卡（byPass 明细 + P1 复用标记——CR-18 真实形态：byPass 无 p1a 行，注记行由
    // inheritedP1 旗标合成，tokens=0 + 徽章）。
    await waitFor(() => {
      expect(query('[data-decon-estimate]')).toBeTruthy();
    });
    expect(query('[data-decon-estimate-pass="p1a"]').textContent).toContain(
      'decon.wizard.estimateInherited',
    );
    expect(query('[data-decon-estimate-pass="p3a"]')).toBeTruthy();
    expect(query('[data-decon-estimate-total="999999"]')).toBeTruthy();
    fireEvent.click(query('[data-decon-action="start"]'));
    await waitFor(() => {
      expect(startSpy).toHaveBeenCalledWith({ jobId: 'decon-cccccccccccc' });
    });
    await waitFor(() => {
      expect(lastToast()?.message).toBe('decon.toast.started');
    });
    // 向导关闭。
    await waitFor(() => {
      expect(document.querySelector('[data-decon-wizard]')).toBeNull();
    });
  });

  it('预算非法不静默吞（CR-23）：非正数 → 提示 + 不 create；留空仍合法（NaN 分支纯函数单源直测——input type=number 对非法串恒回落空串，fireEvent 造不出）', async () => {
    listMaterialsSpy.mockResolvedValue([materialFixture()]);
    seedState({ deconJobs: [], deconJobsLoaded: true });
    await act(async () => {
      render(<DeconPage />);
    });
    fireEvent.click(query('[data-decon-action="new-job"]'));
    await waitFor(() => {
      expect(query('[data-decon-wizard]')).toBeTruthy();
    });
    // 材料列表异步装载：选项未渲染前 change 落空（select.value 恒 ''→ materialId 空
    // → canCreate 假 → 无 toast 无 create，表现为 budgetInvalid 断言扑空）。
    await waitFor(() => {
      expect(
        document.querySelector('[data-decon-field="material"] option[value="mat-aaaaaaaaaaaa"]'),
      ).toBeTruthy();
    });
    fireEvent.click(query('[data-decon-mode="full_decon"]'));
    fireEvent.change(query('[data-decon-field="material"]'), {
      target: { value: 'mat-aaaaaaaaaaaa' },
    });
    fireEvent.click(query('[data-decon-tier="deep"]'));
    // 非正数预算 → budgetInvalid 提示 + 不 create（NaN 分支同 showToast 路径——deconView
    // parseDeconBudgetInput 直测覆盖）。
    fireEvent.change(query('[data-decon-field="budget"]'), { target: { value: '-5' } });
    fireEvent.click(query('[data-decon-action="create"]'));
    await waitFor(() => {
      expect(lastToast()?.message).toBe('decon.wizard.budgetInvalid');
      expect(lastToast()?.level).toBe('warning');
    });
    expect(createSpy).not.toHaveBeenCalled();
    // 留空仍合法（无预算起跑）——非法门不误伤空值路径。
    fireEvent.change(query('[data-decon-field="budget"]'), { target: { value: '' } });
    fireEvent.click(query('[data-decon-action="create"]'));
    await waitFor(() => {
      expect(createSpy).toHaveBeenCalledWith(
        expect.objectContaining({ materialId: 'mat-aaaaaaaaaaaa' }),
      );
    });
  });

  it('粗拆档只显风格维（拍板②）+ 未选维度 create 置灰（coarse 空选合法——改验 fine 0 选非法）', async () => {
    seedState({ deconJobs: [], deconJobsLoaded: true });
    await act(async () => {
      render(<DeconPage />);
    });
    fireEvent.click(query('[data-decon-action="new-job"]'));
    await waitFor(() => {
      expect(query('[data-decon-wizard]')).toBeTruthy();
    });
    // 切完整拆书模式，默认 coarse：维度区只有 style。
    fireEvent.click(query('[data-decon-mode="full_decon"]'));
    await waitFor(() => {
      expect(document.querySelectorAll('[data-decon-dim]').length).toBe(1);
    });
    expect(query('[data-decon-dim="style"]')).toBeTruthy();
    // 切 fine：13 维全显，0 选 → 非法 → create 置灰。
    fireEvent.click(query('[data-decon-tier="fine"]'));
    expect(document.querySelectorAll('[data-decon-dim]').length).toBe(13);
    expect(query('[data-decon-dim-invalid="true"]')).toBeTruthy();
    expect((query('[data-decon-action="create"]') as HTMLButtonElement).disabled).toBe(true);
  });

  it('默认轻量模式「仅提取文风范段」锁定 coarse + style_exemplars + 关闭人工闸门，且列表渲染文风范段徽标', async () => {
    listMaterialsSpy.mockResolvedValue([materialFixture()]);
    seedState({
      deconJobs: [jobFixture({ tier: 'coarse', dimensions: ['style_exemplars'], status: 'done' })],
      deconJobsLoaded: true,
    });
    await act(async () => {
      render(<DeconPage />);
    });
    expect(document.body.textContent).toContain('decon.badge.styleExemplars');
    fireEvent.click(query('[data-decon-action="new-job"]'));
    await waitFor(() => {
      expect(query('[data-decon-mode="style_only"]')).toBeTruthy();
    });
    await waitFor(() => {
      expect(
        document.querySelector('[data-decon-field="material"] option[value="mat-aaaaaaaaaaaa"]'),
      ).toBeTruthy();
    });
    fireEvent.change(query('[data-decon-field="material"]'), {
      target: { value: 'mat-aaaaaaaaaaaa' },
    });
    expect(document.querySelector('[data-decon-tier="deep"]')).toBeNull();
    expect(document.querySelector('[data-decon-field="review-gates"]')).toBeNull();
    fireEvent.click(query('[data-decon-action="create"]'));
    await waitFor(() => {
      expect(createSpy).toHaveBeenCalledWith({
        materialId: 'mat-aaaaaaaaaaaa',
        tier: 'coarse',
        dimensions: ['style_exemplars'],
        reviewCheckpoints: false,
        scope: { mode: 'full' },
        concurrency: 3,
      });
    });
  });
});

describe('删除确认', () => {
  it('删除 → 确认对话框放行 → decon:delete + toast', async () => {
    await openJob();
    fireEvent.click(query('[data-decon-action="delete"]'));
    await waitFor(() => {
      expect(useConfirmStore.getState().confirmOptions?.title).toBe('decon.deleteConfirmTitle');
    });
    await act(async () => {
      useConfirmStore.getState().resolveConfirm(true);
    });
    await waitFor(() => {
      expect(deleteSpy).toHaveBeenCalledWith({ jobId: 'decon-aaaaaaaaaaaa' });
    });
    await waitFor(() => {
      expect(lastToast()?.message).toBe('decon.toast.deleted');
    });
  });
});

describe('切卡与切 tab 内容留存回归（Issue 3）', () => {
  it('reading ↔ chapters ↔ style ↔ canon 往返保留已阅单元与正文（零清空、零重复 IPC）；done 阶段条默认折叠可展开', async () => {
    const jobId = 'decon-aaaaaaaaaaaa';
    const metaList = [
      {
        kind: 'book_reading' as const,
        unit: 'all',
        dimension: null,
        updatedAt: '2026-09-05T00:00:00.000Z',
      },
      {
        kind: 'chapter_review' as const,
        unit: 'ch:1',
        dimension: null,
        updatedAt: '2026-09-05T00:00:00.000Z',
      },
      {
        kind: 'chapter_review' as const,
        unit: 'ch:2',
        dimension: null,
        updatedAt: '2026-09-05T00:00:00.000Z',
      },
      {
        kind: 'style_report' as const,
        unit: 'all',
        dimension: 'style' as const,
        updatedAt: '2026-09-05T00:00:00.000Z',
      },
    ];
    reportsSpy.mockImplementation(async (args: { jobId: string; kind?: string; unit?: string }) => {
      if (args.kind === undefined) {
        return { fresh: true, list: metaList, report: null };
      }
      if (args.kind === 'book_reading' && args.unit === 'all') {
        return {
          fresh: true,
          list: [],
          report: {
            jobId,
            kind: 'book_reading' as const,
            unit: 'all',
            contentMd: '# 全书读法留存验证',
            anchors: [],
            dimension: null,
            updatedAt: '2026-09-05T00:00:00.000Z',
          },
        };
      }
      if (args.kind === 'chapter_review') {
        return {
          fresh: true,
          list: [],
          report: {
            jobId,
            kind: 'chapter_review' as const,
            unit: args.unit ?? 'ch:1',
            contentMd: args.unit === 'ch:2' ? '# 第二章章评留存验证' : '# 第一章章评初装',
            anchors: [],
            dimension: null,
            updatedAt: '2026-09-05T00:00:00.000Z',
          },
        };
      }
      if (args.kind === 'style_report' && args.unit === 'all') {
        return {
          fresh: true,
          list: [],
          report: {
            jobId,
            kind: 'style_report' as const,
            unit: 'all',
            contentMd: '# 风格画像留存验证',
            anchors: [],
            dimension: 'style' as const,
            updatedAt: '2026-09-05T00:00:00.000Z',
          },
        };
      }
      return { fresh: true, list: [], report: null };
    });

    const provenance = {
      materialRef: 'global:mat-aaaaaaaaaaaa',
      bookTitle: '小说一',
      contentHash: `sha256:${'a'.repeat(64)}`,
      derivedHash: `sha256:${'b'.repeat(64)}`,
    };
    await openJob(
      detailFixture({
        job: jobFixture({ status: 'done' }),
        canon: [
          {
            jobId,
            domain: 'world',
            name: '蒸汽帝都',
            payload: { evidence: 'exact', summary: '蒸汽朋克帝都' },
            anchors: [],
            provenance,
            updatedAt: '2026-09-05T00:00:00.000Z',
          } as never,
          {
            jobId,
            domain: 'rule',
            name: '魔力守恒',
            payload: { evidence: 'exact', statement: '魔力总量恒定' },
            anchors: [],
            provenance,
            updatedAt: '2026-09-05T00:00:00.000Z',
          } as never,
        ] as never,
      }),
    );

    // done 态阶段芯片默认折叠（消除首屏倒挂），且 DOM 属性仍在位，点击展开按钮可切换。
    expect(query('.decon-progress-grid').classList.contains('is-collapsed')).toBe(true);
    expect(query('[data-decon-pass="p1b"]')).toBeTruthy();
    const toggleBtn = Array.from(document.querySelectorAll('.decon-progress-head button')).find(
      (b) => b.textContent?.includes('decon.progress.expandPasses'),
    ) as HTMLButtonElement;
    expect(toggleBtn).toBeTruthy();
    fireEvent.click(toggleBtn);
    expect(query('.decon-progress-grid').classList.contains('is-collapsed')).toBe(false);
    fireEvent.click(toggleBtn);
    expect(query('.decon-progress-grid').classList.contains('is-collapsed')).toBe(true);

    // 1) 默认 reading 自动装载全书读法。
    await waitFor(() => {
      expect(query('[data-decon-report-md]').textContent).toContain('全书读法留存验证');
    });

    // 2) 切到 chapters → 自动装载 ch:1，再手动点选 ch:2 记住阅读位置。
    fireEvent.click(query('[data-decon-tab="chapters"]'));
    await waitFor(() => {
      expect(query('[data-decon-report-md]').textContent).toContain('第一章章评初装');
    });
    fireEvent.click(query('[data-decon-report-row="chapter_review:ch:2"]'));
    await waitFor(() => {
      expect(query('[data-decon-report-md]').textContent).toContain('第二章章评留存验证');
    });

    // 3) 切到 style → 自动装载风格画像。
    fireEvent.click(query('[data-decon-tab="style"]'));
    await waitFor(() => {
      expect(query('[data-decon-report-md]').textContent).toContain('风格画像留存验证');
    });

    // 4) 切到 canon → 六域卡片渲染正常。
    fireEvent.click(query('[data-decon-tab="canon"]'));
    expect(query('[data-decon-canon-entry="蒸汽帝都"]')).toBeTruthy();
    expect(query('[data-decon-canon-entry="魔力守恒"]')).toBeTruthy();

    // 清零 IPC 计数后验证四 tab 往返全部同步命中缓存（零清空、零额外拉取）！
    reportsSpy.mockClear();

    fireEvent.click(query('[data-decon-tab="reading"]'));
    expect(query('[data-decon-report-md]').textContent).toContain('全书读法留存验证');

    fireEvent.click(query('[data-decon-tab="chapters"]'));
    expect(query('[data-decon-report-md]').textContent).toContain('第二章章评留存验证');

    fireEvent.click(query('[data-decon-tab="style"]'));
    expect(query('[data-decon-report-md]').textContent).toContain('风格画像留存验证');

    expect(reportsSpy).not.toHaveBeenCalled();
  });

  it('style tab 报告尚未返回时显示明确提示空态（不再渲染空白盒）', async () => {
    reportsSpy.mockImplementation(async (args: { jobId: string; kind?: string }) => {
      if (args.kind === undefined) {
        return {
          fresh: true,
          list: [
            {
              kind: 'style_report' as const,
              unit: 'all',
              dimension: 'style' as const,
              updatedAt: '2026-09-05T00:00:00.000Z',
            },
          ],
          report: null,
        };
      }
      return { fresh: true, list: [], report: null };
    });

    await openJob(detailFixture({ job: jobFixture({ status: 'done' }) }));
    fireEvent.click(query('[data-decon-tab="style"]'));
    await waitFor(() => {
      expect(query('.decon-reportbody').textContent).toContain('decon.output.selectStyle');
    });
  });

  it('Card A ↔ Card B 切卡加载各自详情与报告 + 切回 Card A 即刻恢复缓存 + 重复点击已选 Card A 不清空正文', async () => {
    const jobA = jobFixture({
      jobId: 'decon-aaaaaaaaaaaa',
      materialRef: 'global:mat-aaaaaaaaaaaa',
      status: 'done',
    });
    const jobB = jobFixture({
      jobId: 'decon-bbbbbbbbbbbb',
      materialRef: 'global:mat-bbbbbbbbbbbb',
      status: 'done',
    });

    listMaterialsSpy.mockResolvedValue([
      materialFixture({ materialId: 'mat-aaaaaaaaaaaa', name: '小说甲' }),
      materialFixture({ materialId: 'mat-bbbbbbbbbbbb', name: '小说乙' }),
    ]);

    getJobSpy.mockImplementation(async ({ jobId }: { jobId: string }) =>
      detailFixture({ job: jobId === jobA.jobId ? jobA : jobB }),
    );
    reportsSpy.mockImplementation(async (args: { jobId: string; kind?: string; unit?: string }) => {
      if (args.kind === undefined) {
        return {
          fresh: true,
          list: [
            {
              kind: 'book_reading' as const,
              unit: 'all',
              dimension: null,
              updatedAt: '2026-09-05T00:00:00.000Z',
            },
          ],
          report: null,
        };
      }
      return {
        fresh: true,
        list: [],
        report: {
          jobId: args.jobId,
          kind: 'book_reading' as const,
          unit: 'all',
          contentMd: args.jobId === jobA.jobId ? '# 小说甲全书读法' : '# 小说乙全书读法',
          anchors: [],
          dimension: null,
          updatedAt: '2026-09-05T00:00:00.000Z',
        },
      };
    });

    seedState({
      deconJobs: [jobA, jobB],
      deconJobsLoaded: true,
      deconSelectedJobId: jobA.jobId,
    });
    await act(async () => {
      render(<DeconPage />);
    });

    await waitFor(() => {
      expect(query('[data-decon-panel="decon-aaaaaaaaaaaa"]')).toBeTruthy();
      expect(query('[data-decon-report-md]').textContent).toContain('小说甲全书读法');
    });

    // 重复点击当前已选中的 Card A → 零额外请求且正文不消失。
    const getCallsAfterA = getJobSpy.mock.calls.length;
    const reportCallsAfterA = reportsSpy.mock.calls.length;
    fireEvent.click(query('[data-decon-job="decon-aaaaaaaaaaaa"]'));
    expect(query('[data-decon-report-md]').textContent).toContain('小说甲全书读法');
    expect(getJobSpy.mock.calls.length).toBe(getCallsAfterA);
    expect(reportsSpy.mock.calls.length).toBe(reportCallsAfterA);

    // 切到 Card B → 面板切到 B 并加载小说乙全书读法（不再假命中残留 A 详情或空白）。
    fireEvent.click(query('[data-decon-job="decon-bbbbbbbbbbbb"]'));
    await waitFor(() => {
      expect(query('[data-decon-panel="decon-bbbbbbbbbbbb"]')).toBeTruthy();
      expect(query('[data-decon-report-md]').textContent).toContain('小说乙全书读法');
    });

    // 切回 Card A → 详情刷新为 A，且 book_reading:all 直接命中缓存恢复（零重复全文拉取）。
    const aBodyFetchesBeforeReturn = reportsSpy.mock.calls.filter(
      (c) =>
        (c[0] as { jobId?: string; kind?: string }).jobId === jobA.jobId &&
        (c[0] as { kind?: string }).kind === 'book_reading',
    ).length;

    fireEvent.click(query('[data-decon-job="decon-aaaaaaaaaaaa"]'));
    await waitFor(() => {
      expect(query('[data-decon-panel="decon-aaaaaaaaaaaa"]')).toBeTruthy();
      expect(query('[data-decon-report-md]').textContent).toContain('小说甲全书读法');
    });

    const aBodyFetchesAfterReturn = reportsSpy.mock.calls.filter(
      (c) =>
        (c[0] as { jobId?: string; kind?: string }).jobId === jobA.jobId &&
        (c[0] as { kind?: string }).kind === 'book_reading',
    ).length;
    expect(aBodyFetchesAfterReturn).toBe(aBodyFetchesBeforeReturn);
  });

  it('跳章隔离卡在无跳过章时静默，有跳过章时支持全部重试与单章重试', async () => {
    listJobsSpy.mockResolvedValue([jobFixture({ status: 'done' })]);
    getJobSpy.mockResolvedValue(
      detailFixture({
        job: jobFixture({ status: 'done' }),
        chapterLabels: { 2: '第三章 风雨夜' },
        passStates: [
          {
            jobId: 'decon-aaaaaaaaaaaa',
            pass: 'p1b',
            unit: '0',
            status: 'done',
            outputRef: 'facts:0',
            outputHash: null,
            updatedAt: '2026-09-05T00:00:00.000Z',
          },
          {
            jobId: 'decon-aaaaaaaaaaaa',
            pass: 'p1b',
            unit: '2',
            status: 'skipped_error',
            errorKind: 'content_filter',
            errorNote: 'filtered',
            outputRef: null,
            outputHash: null,
            updatedAt: '2026-09-05T00:01:00.000Z',
          },
        ],
      }),
    );

    seedState({
      deconJobs: [jobFixture({ status: 'done' })],
      deconJobsLoaded: true,
      deconSelectedJobId: 'decon-aaaaaaaaaaaa',
    });
    await act(async () => {
      render(<DeconPage />);
    });

    await waitFor(() => {
      expect(query('[data-testid="decon-skipped-units-card"]')).toBeTruthy();
    });

    fireEvent.click(query('[data-testid="decon-skipped-retry-all"]'));
    await waitFor(() => {
      expect(startSpy).toHaveBeenCalledWith({
        jobId: 'decon-aaaaaaaaaaaa',
        retrySkippedUnits: 'all',
      });
    });

    fireEvent.click(query('.decon-skipped-collapsible-header'));
    await waitFor(() => {
      expect(query('[data-decon-skipped-unit="p1b:2"]').textContent).toContain('第三章 风雨夜');
    });

    fireEvent.click(query('[data-testid="decon-retry-unit-p1b-2"]'));
    await waitFor(() => {
      expect(startSpy).toHaveBeenCalledWith({
        jobId: 'decon-aaaaaaaaaaaa',
        retrySkippedUnits: [{ pass: 'p1b', unit: '2' }],
      });
    });
  });

  it('任务 failed 且存在具体失败章时显示跳过此章并继续，确认后调用 forceSkipUnit', async () => {
    listJobsSpy.mockResolvedValue([jobFixture({ status: 'failed' })]);
    getJobSpy.mockResolvedValue(
      detailFixture({
        job: jobFixture({ status: 'failed', error: 'unit failed' }),
        passStates: [
          {
            jobId: 'decon-aaaaaaaaaaaa',
            pass: 'p1b',
            unit: '5',
            status: 'failed',
            outputRef: null,
            outputHash: null,
            updatedAt: '2026-09-05T00:02:00.000Z',
          },
        ],
      }),
    );

    const requestConfirmSpy = vi
      .spyOn(useConfirmStore.getState(), 'requestConfirm')
      .mockResolvedValue(true);
    seedState({
      deconJobs: [jobFixture({ status: 'failed' })],
      deconJobsLoaded: true,
      deconSelectedJobId: 'decon-aaaaaaaaaaaa',
    });
    await act(async () => {
      render(<DeconPage />);
    });

    await waitFor(() => {
      expect(query('[data-decon-action="force-skip"]')).toBeTruthy();
    });

    fireEvent.click(query('[data-decon-action="force-skip"]'));
    await waitFor(() => {
      expect(requestConfirmSpy).toHaveBeenCalledTimes(1);
      expect(startSpy).toHaveBeenCalledWith({
        jobId: 'decon-aaaaaaaaaaaa',
        forceSkipUnit: { pass: 'p1b', unit: '5' },
      });
    });
    requestConfirmSpy.mockRestore();
  });

  it('openDeconJob 切换至拆书页并选中目标会话；running 事件按 pass 切换/节流刷新 summary', async () => {
    getJobSpy.mockResolvedValue(detailFixture({ job: jobFixture({ status: 'running' }) }));
    reportsSpy.mockResolvedValue({ fresh: true, list: [], report: null });
    useAppStore.setState({
      activePage: 'materials',
      homeSection: 'materials',
      deconSelectedJobId: null,
    } as any);
    useAppStore.getState().openDeconJob('decon-aaaaaaaaaaaa');
    expect(
      useAppStore.getState().currentProject
        ? useAppStore.getState().activePage
        : useAppStore.getState().homeSection,
    ).toBe('decon');
    expect(useAppStore.getState().deconSelectedJobId).toBe('decon-aaaaaaaaaaaa');

    getJobSpy.mockClear();
    reportsSpy.mockClear();
    useAppStore.getState().handleDeconProgress({
      jobId: 'decon-aaaaaaaaaaaa',
      pass: 'p1b',
      unit: '1',
      status: 'running',
      elapsedMs: 1000,
      passDone: 1,
      passTotal: 20,
      costTokens: 1234,
      costCalls: 2,
    });
    expect(useAppStore.getState().deconProgress['decon-aaaaaaaaaaaa']?.costTokens).toBe(1234);
    await waitFor(() => {
      expect(getJobSpy).toHaveBeenCalledWith({ jobId: 'decon-aaaaaaaaaaaa', view: 'summary' });
    });
    getJobSpy.mockClear();
    useAppStore.getState().handleDeconProgress({
      jobId: 'decon-aaaaaaaaaaaa',
      pass: 'p1b',
      unit: '2',
      status: 'running',
      elapsedMs: 1200,
      passDone: 2,
      passTotal: 20,
      costTokens: 1500,
      costCalls: 3,
    });
    expect(getJobSpy).not.toHaveBeenCalled();
  });

  it('带入开篇竞技场参考按钮调用 opening_reference 并打开竞技场弹窗', async () => {
    const querySliceSpy = vi.fn().mockResolvedValue({
      ok: true,
      slice: 'opening_reference',
      sourceLabel: '样本小说',
      sanitizedSummary: '开篇结构摘要',
      replacedProperNounCount: 2,
      antiClicheHints: ['避免开篇独白'],
    });
    (window as any).closureDesktop.decon.deconQuerySlice = querySliceSpy;
    useCocreationModalStore.getState().closeDrawModal();
    getJobSpy.mockResolvedValue(detailFixture());
    reportsSpy.mockResolvedValue({ fresh: true, list: [], report: null });
    useAppStore.setState({
      currentProject: { projectId: '00001', name: 'P1', path: '/proj-1', type: 'novel' },
    } as any);
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      mainView: 'page',
      activePage: 'decon',
      agentPanelOpen: false,
      deconJobs: [detailFixture().job],
      deconJobsLoaded: true,
      deconSelectedJobId: detailFixture().job.jobId,
      deconDetail: null,
      deconDetailLoading: false,
      deconDetailError: null,
      deconOutputTab: 'reading',
      deconReportMetas: [],
      deconReportMetasLoadedFor: null,
      deconReportContent: null,
      deconReportContentKey: null,
      deconReportCache: {},
    } as any);
    await act(async () => {
      render(<DeconPage />);
    });
    await waitFor(() => {
      expect(query('[data-decon-action="handoff-opening-arena"]')).toBeTruthy();
    });
    fireEvent.click(query('[data-decon-action="handoff-opening-arena"]'));
    await waitFor(() => {
      expect(querySliceSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          jobId: 'decon-aaaaaaaaaaaa',
          slice: 'opening_reference',
          targetProjectPath: '/proj-1',
        }),
      );
      expect(useCocreationModalStore.getState().open).toBe(true);
      expect(useCocreationModalStore.getState().mode).toBe('opening');
      expect(useCocreationModalStore.getState().openingReference?.sourceLabel).toBe('样本小说');
    });
    useCocreationModalStore.getState().closeDrawModal();
    delete (window as any).closureDesktop.decon.deconQuerySlice;
  });

  it('00000 只读沙盒下实体词表抽屉显示只读提示且禁用写入；带入竞技场按钮禁用', async () => {
    const querySliceSpy = vi.fn().mockResolvedValue({
      ok: true,
      slice: 'entities',
      items: [],
      overrideCount: 0,
      ignoredCount: 0,
      totalCount: 0,
      hasMore: false,
    });
    (window as any).closureDesktop.decon.deconQuerySlice = querySliceSpy;
    getJobSpy.mockResolvedValue(detailFixture());
    reportsSpy.mockResolvedValue({ fresh: true, list: [], report: null });
    useAppStore.setState({
      currentProject: {
        projectId: '00000',
        name: 'Sandbox',
        path: '/sandbox',
        type: 'novel',
        isSandboxShowcase: true,
      },
    } as any);
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      mainView: 'page',
      activePage: 'decon',
      agentPanelOpen: false,
      deconJobs: [detailFixture().job],
      deconJobsLoaded: true,
      deconSelectedJobId: detailFixture().job.jobId,
      deconDetail: null,
      deconDetailLoading: false,
      deconDetailError: null,
      deconOutputTab: 'reading',
      deconReportMetas: [],
      deconReportMetasLoadedFor: null,
      deconReportContent: null,
      deconReportContentKey: null,
      deconReportCache: {},
    } as any);
    await act(async () => {
      render(<DeconPage />);
    });
    await waitFor(() => {
      expect(query('[data-decon-action="handoff-opening-arena"]')).toBeTruthy();
      expect(query('[data-decon-action="open-entity-drawer"]')).toBeTruthy();
    });
    expect(
      (query('[data-decon-action="handoff-opening-arena"]') as HTMLButtonElement).disabled,
    ).toBe(true);
    fireEvent.click(query('[data-decon-action="open-entity-drawer"]'));
    await waitFor(() => {
      expect(query('[data-testid="decon-entity-readonly-notice"]')).toBeTruthy();
      expect(querySliceSpy).toHaveBeenCalledWith(
        expect.objectContaining({ jobId: 'decon-aaaaaaaaaaaa', slice: 'entities' }),
      );
    });
    delete (window as any).closureDesktop.decon.deconQuerySlice;
  });

  it('parseDeconArcOptions 读取真源 fromChapter/toChapter，过滤保留 0-based', () => {
    const arcs = parseDeconArcOptions([
      {
        unit: 'arcs',
        payload: {
          arcs: [
            { index: 0, title: null, fromChapter: 0, toChapter: 9, chapterCount: 10 },
            { index: 1, title: '起势卷', fromChapter: 10, toChapter: 24, chapterCount: 15 },
          ],
        },
      },
    ]);
    expect(arcs).toEqual([
      { id: 'arc:0', index: 1, chapterStart: 0, chapterEnd: 9, label: undefined },
      { id: 'arc:1', index: 2, chapterStart: 10, chapterEnd: 24, label: '起势卷' },
    ]);
  });

  it('canon 搜索无匹配时保留顶部搜索框与域筛选条（不退回全量空态卸载控件）', async () => {
    const querySliceSpy = vi.fn().mockImplementation((input: { search?: string }) =>
      Promise.resolve({
        ok: true,
        slice: 'canon',
        items: input.search
          ? []
          : [
              {
                jobId: 'decon-aaaaaaaaaaaa',
                domain: 'character',
                name: '沈青',
                payload: { evidence: 'exact', identity: '主角' },
                anchors: [{ chapterIndex: 0, paraStart: 0, paraEnd: 1 }],
                provenance: {
                  source: 'decon',
                  materialId: 'mat-aaaaaaaaaaaa',
                  bookTitle: '小说一',
                },
              },
            ],
        totalCount: input.search ? 0 : 1,
        hasMore: false,
      }),
    );
    (window as any).closureDesktop.decon.deconQuerySlice = querySliceSpy;
    getJobSpy.mockResolvedValue(
      detailFixture({
        canon: [
          {
            jobId: 'decon-aaaaaaaaaaaa',
            domain: 'character',
            name: '沈青',
            payload: { evidence: 'exact', identity: '主角' },
            anchors: [{ chapterIndex: 0, paraStart: 0, paraEnd: 1 }],
            provenance: { source: 'decon', materialId: 'mat-aaaaaaaaaaaa', bookTitle: '小说一' },
          },
        ],
      }),
    );
    reportsSpy.mockResolvedValue({ fresh: true, list: [], report: null });
    seedState({
      deconJobs: [jobFixture({ status: 'done' })],
      deconJobsLoaded: true,
      deconSelectedJobId: 'decon-aaaaaaaaaaaa',
    });
    await act(async () => {
      render(<DeconPage />);
    });
    await waitFor(() => {
      expect(query('[data-decon-tab="canon"]')).toBeTruthy();
    });
    fireEvent.click(query('[data-decon-tab="canon"]'));
    await waitFor(() => {
      expect(query('[data-decon-field="canon-search"]')).toBeTruthy();
    });
    const searchInput = query('[data-decon-field="canon-search"]') as HTMLInputElement;
    fireEvent.change(searchInput, { target: { value: '不存在的词条' } });
    await waitFor(() => {
      expect(query('[data-decon-canon-empty-filter="true"]')).toBeTruthy();
    });
    expect(document.querySelector('[data-decon-field="canon-search"]')).not.toBeNull();
    expect(document.querySelector('.decon-canontoolbar')).not.toBeNull();
    delete (window as any).closureDesktop.decon.deconQuerySlice;
  });

  it('view=summary 空数组态从 activeDetail.summary 渲染进度与设定计数', async () => {
    getJobSpy.mockResolvedValue(
      detailFixture({
        view: 'summary',
        passStates: [],
        canon: [],
        summary: {
          passSummaries: [
            {
              pass: 'p1b',
              total: 10,
              done: 6,
              running: 1,
              failed: 0,
              capped: 0,
              skippedError: 0,
              pending: 3,
            },
          ],
          skippedUnitsCount: 0,
          canonCountsByDomain: { character: 4, world: 2 },
          dictionaryCount: 12,
          entitiesCount: 8,
          resumeNextChapter: null,
        },
      }),
    );
    reportsSpy.mockResolvedValue({ fresh: true, list: [], report: null });
    seedState({
      deconJobs: [jobFixture({ status: 'running' })],
      deconJobsLoaded: true,
      deconSelectedJobId: 'decon-aaaaaaaaaaaa',
    });
    await act(async () => {
      render(<DeconPage />);
    });
    await waitFor(() => {
      expect(query('[data-decon-pass="p1b"]').textContent).toContain('6/10');
      expect(query('[data-decon-tab="canon"]').textContent).toContain('6');
    });
  });

  it('运行中 loadDeconSummary 合入新 summary 时不被旧 full 数组遮蔽，且后续 full 刷新清除 summary', async () => {
    const initialFull = detailFixture({
      view: 'full',
      canon: [
        {
          jobId: 'decon-aaaaaaaaaaaa',
          domain: 'character',
          name: '旧人物',
          payload: { evidence: 'exact' },
          anchors: [{ chapterIndex: 0, paraStart: 0, paraEnd: 1 }],
          provenance: { source: 'decon', materialId: 'mat-aaaaaaaaaaaa', bookTitle: '小说一' },
        },
      ],
    });
    const liveSummary = detailFixture({
      view: 'summary',
      passStates: [],
      canon: [],
      summary: {
        passSummaries: [
          {
            pass: 'p1b',
            total: 10,
            done: 8,
            running: 1,
            failed: 0,
            capped: 0,
            skippedError: 0,
            pending: 1,
          },
        ],
        skippedUnitsCount: 0,
        canonCountsByDomain: { character: 5, world: 3 },
        dictionaryCount: 15,
        entitiesCount: 9,
        resumeNextChapter: null,
      },
    });
    const terminalFull = detailFixture({
      view: 'full',
      job: jobFixture({ status: 'done' }),
      passStates: [
        {
          jobId: 'decon-aaaaaaaaaaaa',
          pass: 'p1b',
          unit: '0',
          status: 'done',
          outputRef: 'facts:0',
          outputHash: null,
          updatedAt: '2026-09-05T00:00:00.000Z',
        },
      ],
      canon: [
        {
          jobId: 'decon-aaaaaaaaaaaa',
          domain: 'world',
          name: '新设定',
          payload: { evidence: 'exact' },
          anchors: [{ chapterIndex: 0, paraStart: 0, paraEnd: 1 }],
          provenance: { source: 'decon', materialId: 'mat-aaaaaaaaaaaa', bookTitle: '小说一' },
        },
      ],
    });

    getJobSpy.mockImplementation(async (input?: unknown) => {
      const view =
        input && typeof input === 'object' ? (input as { view?: string }).view : undefined;
      if (view === 'summary') return liveSummary;
      return view === 'full' ? terminalFull : initialFull;
    });
    reportsSpy.mockResolvedValue({ fresh: true, list: [], report: null });
    seedState({
      deconJobs: [jobFixture({ status: 'running' })],
      deconJobsLoaded: true,
      deconSelectedJobId: 'decon-aaaaaaaaaaaa',
    });

    await act(async () => {
      render(<DeconPage />);
    });
    await waitFor(() => {
      expect(query('[data-decon-pass="p1b"]').textContent).toContain('2/3');
      expect(query('[data-decon-tab="canon"]').textContent).toContain('1');
    });

    await act(async () => {
      await useAppStore.getState().loadDeconSummary('decon-aaaaaaaaaaaa');
    });
    await waitFor(() => {
      expect(query('[data-decon-pass="p1b"]').textContent).toContain('8/10');
      expect(query('[data-decon-tab="canon"]').textContent).toContain('8');
    });

    await act(async () => {
      await useAppStore.getState().loadDeconJobDetail('decon-aaaaaaaaaaaa', true, 'full');
    });
    expect(useAppStore.getState().deconDetail?.summary).toBeUndefined();
    await waitFor(() => {
      expect(query('[data-decon-pass="p1b"]').textContent).toContain('1/1');
      expect(query('[data-decon-tab="canon"]').textContent).toContain('1');
    });
  });
});
