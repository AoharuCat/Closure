/**
 * 新建拆解向导组件测试（CR-18——AC7 向导面补测；jsdom + mock IPC，谱系 mirror deconPage.test.tsx）。
 *
 * 覆盖：
 * - F7 点即关 belt：点击「启动拆解」→ onClose **同步**（await 之前）调用——慢 resolve /
 *   失败路径模态均不留守（失败面归 job 面板横幅/红点，toast 经全局 store 不随卸载丢）；
 * - U8 维度可见性：coarse 档「N 个手艺维解锁」提示 + 展开预览 12 行 + chip title 走 i18n
 *   键（CR-14——granularity 不再裸中文契约注记）；
 * - CR-17 预估说明行：每 pass 行下 muted 说明（estimateNote 键路由——p3a 直键 / p1a 注记行）。
 *
 * mock 形态照 spec/ui/testing.md：useI18n mock（t 返回键名 + 变量拼接）+ hand-made vi.fn 挂桥 +
 * 真实 useAppStore 两步落种。
 */
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/shared/i18n/useI18n', () => ({
  useI18n: (locale: string) => ({
    // 插值形 mock：键名 + 变量值拼接（实体名/书名/节名等插值面可断言）。
    t: (key: string, vars?: Record<string, string | number>) =>
      key + (vars !== undefined ? `:${Object.values(vars).join(',')}` : ''),
    tOr: (_key: string, fallback: string) => fallback,
    tArray: () => [],
    ready: true,
  }),
  translate: (locale: string, key: string) => key,
  detectSystemLocale: () => 'zh-CN',
  availableLocales: ['zh-CN', 'en-US'],
}));

import { DeconNewJobWizard } from '../src/features/decon/DeconNewJobWizard';
import { useAppStore } from '../src/shared/store/appStore';
import { useDeconStore } from '../src/shared/store/deconStore';
import { useToastStore } from '../src/shared/store/toastStore';
import type { DeconCreateInput, DeconJob, MaterialSummary } from '@closure/shared-contracts';

// ── fixtures ──

function jobFixture(over: Partial<DeconJob> = {}): DeconJob {
  return {
    jobId: 'decon-cccccccccccc',
    materialRef: 'global:mat-aaaaaaaaaaaa',
    tier: 'coarse',
    dimensions: [],
    status: 'paused',
    budget: { totalTokens: null, perPass: {} },
    cost: { totalTokens: 0, calls: 0, byPass: {}, estimated: true },
    materialContentHash: `sha256:${'a'.repeat(64)}`,
    derivedHash: `sha256:${'b'.repeat(64)}`,
    error: null,
    createdAt: '2026-09-05T00:00:00.000Z',
    updatedAt: '2026-09-05T00:00:00.000Z',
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

const createSpy = vi.fn(async (_input: DeconCreateInput) => ({
  ok: true as const,
  job: jobFixture(),
  // 真实数据形态（CR-18）：继承 pass（p1a）不在 byPass——UI 按旗标合成 tokens=0 注记行。
  inheritedP1: { p1a: true, p1b: false, p1c: false },
  estimate: { totalTokens: 999999, byPass: { p1b: 300000, p3a: 699999 } },
}));
const startSpy = vi.fn(async () => ({
  ok: true as const,
  job: jobFixture({ status: 'running' }),
  noop: false,
}));
const listMaterialsSpy = vi.fn(async (): Promise<MaterialSummary[]> => [materialFixture()]);

function installBridge() {
  (window as any).closureDesktop = {
    decon: { deconCreate: createSpy, deconStart: startSpy },
    assets: { listMaterials: listMaterialsSpy },
  };
}

function seedState() {
  useAppStore.setState({
    currentProject: null,
    resolvedLocale: 'zh-CN',
  } as any);
  useDeconStore.setState({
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
  });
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
});

afterEach(() => {
  cleanup();
});

/** 渲染向导并走到成本预估卡（选材料 → create 回执）。 */
async function renderAtEstimate() {
  const onClose = vi.fn();
  await act(async () => {
    render(<DeconNewJobWizard onClose={onClose} />);
  });
  await waitFor(() => {
    expect(query('[data-decon-wizard]')).toBeTruthy();
  });
  // 选材料（coarse 默认档 + 空维度合法——拍板②）。
  await waitFor(() => {
    expect(query('[data-decon-field="material"] option[value="mat-aaaaaaaaaaaa"]')).toBeTruthy();
  });
  fireEvent.change(query('[data-decon-field="material"]'), {
    target: { value: 'mat-aaaaaaaaaaaa' },
  });
  fireEvent.click(query('[data-decon-action="create"]'));
  await waitFor(() => {
    expect(query('[data-decon-estimate]')).toBeTruthy();
  });
  return onClose;
}

describe('F7 点即关 belt（CR-18——乐观 onClose 前置，启动结果归 job 面板承载）', () => {
  it('点击「启动拆解」→ onClose 在 await 之前同步调用（慢 resolve 不留守模态）；成功后 toast started', async () => {
    const onClose = await renderAtEstimate();
    // 慢 resolve：start 挂起——点击瞬间 onClose 已被调用（同步路径，不等 IPC 回包）。
    let resolveStart!: (value: { ok: boolean; job: DeconJob; noop: boolean }) => void;
    startSpy.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveStart = resolve;
        }),
    );
    fireEvent.click(query('[data-decon-action="start"]'));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(startSpy).toHaveBeenCalledWith({ jobId: 'decon-cccccccccccc' });
    // 回包 ok → 成功 toast（全局 store，不随模态卸载丢）。
    await act(async () => {
      resolveStart({ ok: true, job: jobFixture({ status: 'running' }), noop: false });
    });
    await waitFor(() => {
      expect(lastToast()?.message).toBe('decon.toast.started');
    });
  });

  it('启动失败 → 失败 toast（模态已乐观关——失败面归 job 面板横幅/红点承载）', async () => {
    const onClose = await renderAtEstimate();
    startSpy.mockResolvedValueOnce({
      ok: false as const,
      error: 'stale-fingerprints' as const,
      message: '材料已变更',
    });
    fireEvent.click(query('[data-decon-action="start"]'));
    expect(onClose).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(lastToast()?.message).toBe('decon.toast.startFailed:材料已变更');
      expect(lastToast()?.level).toBe('error');
    });
  });
});

describe('U8 维度可见性（coarse 档提示 + 展开预览 + chip title i18n——CR-14）', () => {
  it('coarse 默认档：解锁提示在位 + 展开预览 12 手艺维行 + granularity 行走 i18n 键（不裸中文契约注记）', async () => {
    await act(async () => {
      render(<DeconNewJobWizard onClose={vi.fn()} />);
    });
    // d0e4df2 起向导默认选中轻量 style_only；切至完整拆解模式以验证 coarse 档维度区。
    fireEvent.click(query('[data-decon-mode="full_decon"]'));
    // 默认 coarse：维度区只有 style chip + 预览区（折叠态）提示。
    await waitFor(() => {
      expect(document.querySelectorAll('[data-decon-dim]').length).toBe(1);
    });
    expect(query('[data-decon-dim="style"]')).toBeTruthy();
    // CR-14：chip title = i18n 键（mock t 返回键名——裸契约 granularity 不再出现）。
    expect(query('[data-decon-dim="style"]').getAttribute('title')).toBe(
      'decon.dimGranularity.style',
    );
    const preview = query('[data-decon-dim-preview="closed"]');
    expect(preview.textContent).toContain('decon.wizard.dimCoarseMore:12');
    // 展开：12 手艺维预览行，每行 label + granularity i18n 键。
    fireEvent.click(query('[data-decon-action="dim-preview"]'));
    expect(query('[data-decon-dim-preview="open"]')).toBeTruthy();
    const items = document.querySelectorAll('[data-decon-dim-preview-item]');
    expect(items.length).toBe(12);
    expect(items[0]!.textContent).toContain('decon.dimGranularity.huoke');
    expect(items[0]!.textContent).toContain('decon.dim.huoke');
    // 契约 granularity 原文（开发注记）不出现在预览面。
    expect(items[0]!.textContent).not.toContain('unit=ch:N');
  });
});

describe('CR-17 预估说明行（每 pass 一句通俗说明）', () => {
  it('预估卡每 pass 行下渲染 estimateNote 说明（p1b/p3a 直键 + p1a 继承注记行同有说明）', async () => {
    await renderAtEstimate();
    // p3a 直键（byPass 行）。
    expect(query('[data-decon-estimate-note="p3a"]').textContent).toContain(
      'decon.wizard.estimateNote.p3a',
    );
    // p1a 继承注记行（旗标合成 tokens=0）也带说明。
    expect(query('[data-decon-estimate-note="p1a"]').textContent).toContain(
      'decon.wizard.estimateNote.p1a',
    );
    // p1b 按章计费说明（最贵项告知）。
    expect(query('[data-decon-estimate-note="p1b"]').textContent).toContain(
      'decon.wizard.estimateNote.p1b',
    );
  });
});

describe('F8 材料 → 拆书 预填意图消费（真实池装载校验后一次性取走；无效意图清场不假造材料）', () => {
  it('池装载 + 意图材料合格 → select 预填该材料 + 意图消费即清', async () => {
    seedState();
    useDeconStore.setState({
      deconMaterialIntent: { materialId: 'mat-aaaaaaaaaaaa', scope: 'global', projectId: null },
    });
    await act(async () => {
      render(<DeconNewJobWizard onClose={vi.fn()} />);
    });
    await waitFor(() => {
      expect((query('[data-decon-field="material"]') as HTMLSelectElement).value).toBe(
        'mat-aaaaaaaaaaaa',
      );
    });
    await waitFor(() => {
      expect(useDeconStore.getState().deconMaterialIntent).toBeNull();
    });
  });

  it('意图材料不在合格池（low-confidence 被过滤）→ 不假造选中，意图仍清（排除提示如实呈现）', async () => {
    listMaterialsSpy.mockResolvedValue([
      materialFixture({
        materialId: 'mat-bbbbbbbbbbbb',
        name: '坏分章',
        chapterConfidence: 'low',
        chapterCount: 0,
        chapterMethod: 'none',
      }),
    ]);
    seedState();
    useDeconStore.setState({
      deconMaterialIntent: { materialId: 'mat-aaaaaaaaaaaa', scope: 'global', projectId: null },
    });
    await act(async () => {
      render(<DeconNewJobWizard onClose={vi.fn()} />);
    });
    await waitFor(() => {
      expect(useDeconStore.getState().deconMaterialIntent).toBeNull();
    });
    expect((query('[data-decon-field="material"]') as HTMLSelectElement).value).toBe('');
  });

  it('项目切换 belt：本地已选材料作废（stale projectId 不流入 createDeconJob）+ 未消费意图清', async () => {
    // 显式重设池（前一测的 mockResolvedValue 实现会跨测存留——clearAllMocks 只清计数）。
    listMaterialsSpy.mockResolvedValue([materialFixture()]);
    seedState();
    useAppStore.setState({
      currentProject: { projectId: '00001', name: 'P1', path: '/proj-1', type: 'novel' },
    } as any);
    await act(async () => {
      render(<DeconNewJobWizard onClose={vi.fn()} />);
    });
    await waitFor(() => {
      expect(query('[data-decon-field="material"] option[value="mat-aaaaaaaaaaaa"]')).toBeTruthy();
    });
    fireEvent.change(query('[data-decon-field="material"]'), {
      target: { value: 'mat-aaaaaaaaaaaa' },
    });
    // 未消费意图在场（模拟极端时序——切换发生在消费前）。
    useDeconStore.setState({
      deconMaterialIntent: { materialId: 'mat-aaaaaaaaaaaa', scope: 'project', projectId: '00001' },
    });
    // 项目切换。
    await act(async () => {
      useAppStore.setState({
        currentProject: { projectId: '00002', name: 'P2', path: '/proj-2', type: 'novel' },
      } as any);
    });
    expect((query('[data-decon-field="material"]') as HTMLSelectElement).value).toBe('');
    expect(useDeconStore.getState().deconMaterialIntent).toBeNull();
  });
});

describe('Wave 1.3 兜底分章放行与温和提示（ready + chapterCount > 0）', () => {
  it('低置信度与 fixed-length 兜底分章材料进入可选池，选中后渲染 warning InlineNotice', async () => {
    listMaterialsSpy.mockResolvedValue([
      materialFixture({
        materialId: 'mat-low-conf',
        name: '低置信分章',
        chapterCount: 12,
        chapterConfidence: 'low',
        chapterMethod: 'regex',
      }),
      materialFixture({
        materialId: 'mat-fixed-len',
        name: '定长兜底',
        chapterCount: 8,
        chapterConfidence: 'medium',
        chapterMethod: 'fixed-length',
      }),
      materialFixture({
        materialId: 'mat-zero-ch',
        name: '零章空稿',
        chapterCount: 0,
        chapterConfidence: 'low',
      }),
    ]);
    seedState();
    await act(async () => {
      render(<DeconNewJobWizard onClose={vi.fn()} />);
    });
    await waitFor(() => {
      expect(query('[data-decon-field="material"] option[value="mat-low-conf"]')).toBeTruthy();
      expect(query('[data-decon-field="material"] option[value="mat-fixed-len"]')).toBeTruthy();
    });
    expect(
      document.querySelector('[data-decon-field="material"] option[value="mat-zero-ch"]'),
    ).toBeNull();
    expect(query('[data-decon-material-excluded="1"]')).toBeTruthy();

    fireEvent.change(query('[data-decon-field="material"]'), {
      target: { value: 'mat-low-conf' },
    });
    expect(query('[data-testid="decon-fallback-chapters-notice"]').textContent).toContain(
      'decon.wizard.fallbackChaptersNotice',
    );

    fireEvent.change(query('[data-decon-field="material"]'), {
      target: { value: 'mat-fixed-len' },
    });
    expect(query('[data-testid="decon-fallback-chapters-notice"]').textContent).toContain(
      'decon.wizard.fallbackChaptersNotice',
    );
  });
});

describe('拆解范围选择与模型分工条', () => {
  it('切换开篇前 N 章与黄金 3 章快选，并提交 scope、concurrency 与 extraction 覆写', async () => {
    listMaterialsSpy.mockResolvedValue([materialFixture({ charCount: 420_000, chapterCount: 60 })]);
    seedState();
    useAppStore.setState({
      modelConfig: {
        keys: [
          {
            id: 'k-main',
            name: 'MainKey',
            protocol: 'openai-compatible',
            models: [
              { id: 'writer-pro', alias: 'WriterPro', capability: 'text', enabled: true },
              { id: 'fast-mini', alias: 'FastMini', capability: 'text', enabled: true },
            ],
          },
        ],
        taskModels: {
          extraction: { keyId: 'k-main', modelId: 'writer-pro' },
          'writer-draft': { keyId: 'k-main', modelId: 'writer-pro' },
          'review-judge': { keyId: 'k-main', modelId: 'writer-pro' },
        },
      },
    } as any);

    await act(async () => {
      render(<DeconNewJobWizard onClose={vi.fn()} />);
    });
    await waitFor(() => {
      expect(query('[data-decon-field="material"] option[value="mat-aaaaaaaaaaaa"]')).toBeTruthy();
    });
    fireEvent.change(query('[data-decon-field="material"]'), {
      target: { value: 'mat-aaaaaaaaaaaa' },
    });

    expect(query('[data-testid="decon-extraction-cost-warning"]')).toBeTruthy();

    fireEvent.click(query('[data-testid="decon-scope-head"]'));
    fireEvent.click(query('[data-testid="decon-scope-preset-3"]'));
    expect(query('[data-testid="decon-scope-summary"]').textContent).toContain('3');

    fireEvent.change(query('[data-testid="decon-extraction-override-select"]'), {
      target: { value: JSON.stringify(['k-main', 'fast-mini']) },
    });
    expect(document.querySelector('[data-testid="decon-extraction-cost-warning"]')).toBeNull();

    fireEvent.click(query('[data-decon-action="create"]'));
    await waitFor(() => {
      expect(createSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          materialId: 'mat-aaaaaaaaaaaa',
          scope: { mode: 'head', count: 3 },
          concurrency: 3,
          modelOverrides: { extraction: { keyId: 'k-main', modelId: 'fast-mini' } },
        }),
      );
    });
  });

  it('区间越界时显示局部错误并禁用创建', async () => {
    listMaterialsSpy.mockResolvedValue([materialFixture({ chapterCount: 10 })]);
    seedState();
    await act(async () => {
      render(<DeconNewJobWizard onClose={vi.fn()} />);
    });
    await waitFor(() => {
      expect(query('[data-decon-field="material"] option[value="mat-aaaaaaaaaaaa"]')).toBeTruthy();
    });
    fireEvent.change(query('[data-decon-field="material"]'), {
      target: { value: 'mat-aaaaaaaaaaaa' },
    });
    fireEvent.click(query('[data-testid="decon-scope-range"]'));
    fireEvent.change(query('[data-testid="decon-scope-range-to"]'), {
      target: { value: '99' },
    });
    expect(query('[data-testid="decon-scope-range-error"]')).toBeTruthy();
    expect((query('[data-decon-action="create"]') as HTMLButtonElement).disabled).toBe(true);
  });
});
