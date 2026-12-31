/**
 * F8 CR-9：DeconJobPanel 锚点来源跳转聚焦测（review patch #9——slice-A 最重行为新增此前
 * 零覆盖，D-12 清单未含）。
 *
 * 双车道 + 失败路径逐路断言（slice-A D-10，mirror CraftCardDetail.handleJumpAnchor 取数与
 * 权限边界）：
 * - 项目车道 readFile + openFile（quote 在场 → reveal.text 定位；缺席 → 不传空串 text——
 *   CR-4c）+ 成功 toast parity（CR-4b mirror craft anchorOpened——此前成功无反馈不对称）；
 * - 材料已删/派生 .md 缺失 → anchorMissing warn；materialRef 不可解析不再静默 no-op
 *   （CR-4a 同 warn 路径可感知）；
 * - readFile null / 抛错 → warn / error；
 * - 全局车道 clipboard 路径复制兜底（成功 info / 写入拒绝 error）。
 *
 * mock 形态照 spec/ui/testing.md + deconPage.test.tsx 谱：useI18n mock（t 返回键名+插值串）
 * + hand-made vi.fn 挂桥 + data-* 锚 + 真实 useAppStore 落种；openFile 走 store 注入缝
 * （zustand spy 纪律——setState 注入 + afterEach 回位，不用 spyOn getState）。
 */
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/shared/i18n/useI18n', () => ({
  useI18n: (locale: string) => ({
    // 插值形 mock：键名 + 变量值拼接（toast 载荷可断言 para/path 占位）。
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

import { DeconJobPanel } from '../src/features/decon/DeconJobPanel';
import { useAppStore } from '../src/shared/store/appStore';
import { useDeconStore } from '../src/shared/store/deconStore';
import { useToastStore } from '../src/shared/store/toastStore';
import type {
  DeconJob,
  DeconJobDetail,
  DeconReportRow,
  MaterialSummary,
} from '@closure/shared-contracts';

const JOB_ID = 'decon-aaaaaaaaaaaa';
const MATERIAL_ID = 'mat-aaaaaaaaaaaa';
const DERIVED_ABS = 'C:/proj-1/materials/.derived/novel.md';

// ── fixtures（mirror deconPage.test.tsx）──

function jobFixture(over: Partial<DeconJob> = {}): DeconJob {
  return {
    jobId: JOB_ID,
    materialRef: 'project:00001:mat-aaaaaaaaaaaa',
    tier: 'fine',
    dimensions: ['qingxu'],
    status: 'done',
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
    passStates: [],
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
    materialId: MATERIAL_ID,
    scope: 'project',
    projectId: '00001',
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

/** 报告锚点（DeconSpan 契约无 quote 字段——测试带/不带 quote 两形态经防御读注入）。 */
const seededAnchors = (): unknown[] => [
  { chapterIndex: 0, charStart: 0, charEnd: 8, paraStart: 2, paraEnd: 3, quote: '引文快照' },
  { chapterIndex: 1, charStart: 9, charEnd: 20, paraStart: 4, paraEnd: 4 },
];

const reportContentFixture = (anchors: unknown): DeconReportRow => ({
  jobId: JOB_ID,
  kind: 'book_reading',
  unit: 'all',
  contentMd: '# 读法\n\n正文',
  anchors: anchors as DeconReportRow['anchors'],
  dimension: null,
  updatedAt: '2026-09-05T00:00:00.000Z',
});

// ── 桥 mock（文件级单 mock）──

const getJobSpy = vi.fn(async (): Promise<DeconJobDetail | null> => detailFixture());
const reportsSpy = vi.fn(async () => ({ fresh: true, list: [], report: null }));
const getMaterialSpy = vi.fn(async () => ({
  material: materialFixture(),
  derivedAbsPath: DERIVED_ABS,
  sourceAbsPath: 'C:/proj-1/materials/novel.txt',
}));
const readFileSpy = vi.fn(async (): Promise<string | null> => '# 原文正文');
const listMaterialsSpy = vi.fn(async (): Promise<MaterialSummary[]> => [materialFixture()]);
const craftCardListSpy = vi.fn(async () => []);

function installBridge() {
  (window as any).closureDesktop = {
    decon: {
      deconGet: getJobSpy,
      deconReports: reportsSpy,
      onDeconProgress: () => () => {},
      deconList: vi.fn(async () => []),
    },
    assets: { getMaterial: getMaterialSpy, listMaterials: listMaterialsSpy },
    fs: { readFile: readFileSpy },
    craft: { craftCardList: craftCardListSpy },
  };
}

/** openFile 走 store 注入缝（zustand spy 纪律——不用 spyOn getState）。 */
const openFileSpy = vi.fn();
const originalOpenFile = useAppStore.getState().openFile;

function seedState(over: Record<string, unknown> = {}) {
  const { currentProject: nextProject, ...restOver } = over;
  useAppStore.setState({
    currentProject:
      'currentProject' in over
        ? nextProject
        : { projectId: '00001', name: 'P1', path: '/proj-1', type: 'novel' },
    resolvedLocale: 'zh-CN',
    mainView: 'page',
    activePage: 'decon',
    agentPanelOpen: false,
  } as any);
  useDeconStore.setState({
    deconWizardOpen: false,
    deconSelectedJobId: JOB_ID,
    deconOutputTab: 'reading',
    deconJobsLoaded: true,
    deconJobs: [jobFixture()],
    deconJobsLoading: false,
    deconJobsError: null,
    deconDetail: detailFixture(),
    deconDetailLoading: false,
    deconDetailError: null,
    deconProgress: {},
    deconProducts: {},
    deconProductsLoading: false,
    deconReportMetas: [
      { kind: 'book_reading', unit: 'all', dimension: null, updatedAt: '2026-09-05T00:00:00.000Z' },
    ],
    deconReportMetasLoadedFor: JOB_ID,
    deconReportsLoading: false,
    deconReportContent: reportContentFixture(seededAnchors()),
    deconReportContentKey: 'book_reading:all',
    deconReportContentLoading: false,
    ...restOver,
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

async function openPanel(over: Record<string, unknown> = {}) {
  seedState(over);
  await act(async () => {
    render(<DeconJobPanel materialNames={{ [MATERIAL_ID]: '小说一' }} />);
  });
  await waitFor(() => {
    expect(document.querySelector(`[data-decon-panel="${JOB_ID}"]`)).not.toBeNull();
  });
  // 报告正文锚点区落场。
  await waitFor(() => {
    expect(document.querySelector('[data-decon-report-anchors="2"]')).not.toBeNull();
  });
}

function clickJump(idx = 0) {
  fireEvent.click(query(`[data-decon-anchor-jump="${idx}"]`));
}

beforeEach(() => {
  vi.clearAllMocks();
  installBridge();
  useAppStore.setState({ openFile: openFileSpy as typeof originalOpenFile });
  useToastStore.setState({ toasts: [] });
});

afterEach(() => {
  cleanup();
  useAppStore.setState({ openFile: originalOpenFile });
  // clipboard 注入拆除（下一测重挂）。
  delete (navigator as any).clipboard;
});

describe('项目车道（readFile + openFile 应用内打开）', () => {
  it('quote 快照在场 → reveal.text 定位 + 成功 toast（CR-4b/4c——mirror craft anchorOpened）', async () => {
    await openPanel();
    clickJump(0);
    await waitFor(() => {
      expect(openFileSpy).toHaveBeenCalledTimes(1);
    });
    const [, name, content, options] = openFileSpy.mock.calls[0] as [
      string,
      string,
      string,
      { reveal: { line: number; text?: string } },
    ];
    expect(name).toBe('novel.md');
    expect(content).toBe('# 原文正文');
    expect(options.reveal.line).toBe(1);
    expect(options.reveal.text).toBe('引文快照');
    expect(lastToast()?.level).toBe('success');
    expect(lastToast()?.message).toContain('decon.output.anchorOpened');
    expect(lastToast()?.message).toContain('2–3');
  });

  it('quote 缺席（契约今日无 quote 字段）→ reveal 不传空串 text（CR-4c）', async () => {
    await openPanel();
    clickJump(1);
    await waitFor(() => {
      expect(openFileSpy).toHaveBeenCalledTimes(1);
    });
    const options = openFileSpy.mock.calls[0]?.[3] as { reveal: { line: number; text?: string } };
    expect(options.reveal.line).toBe(1);
    expect('text' in options.reveal).toBe(false);
    expect(lastToast()?.level).toBe('success');
  });

  it('readFile null（派生 .md 缺失）→ anchorMissing warn，零 openFile', async () => {
    readFileSpy.mockResolvedValue(null);
    await openPanel();
    clickJump(0);
    await waitFor(() => {
      expect(lastToast()?.message).toContain('decon.output.anchorMissing');
    });
    expect(lastToast()?.level).toBe('warning');
    expect(openFileSpy).not.toHaveBeenCalled();
    readFileSpy.mockResolvedValue('# 原文正文');
  });

  it('readFile 抛错 → anchorOpenFailed error', async () => {
    readFileSpy.mockRejectedValue(new Error('disk-gone'));
    await openPanel();
    clickJump(0);
    await waitFor(() => {
      expect(lastToast()?.message).toContain('decon.output.anchorOpenFailed');
    });
    expect(lastToast()?.level).toBe('error');
    expect(openFileSpy).not.toHaveBeenCalled();
    readFileSpy.mockResolvedValue('# 原文正文');
  });
});

describe('材料缺席感知（CR-4a——不再静默 no-op）', () => {
  it('materialRef 不可解析（materialId null）→ anchorMissing warn，零 getMaterial', async () => {
    await openPanel({
      deconDetail: detailFixture({ job: jobFixture({ materialRef: 'not-a-ref' }) }),
    });
    clickJump(0);
    await waitFor(() => {
      expect(lastToast()?.message).toContain('decon.output.anchorMissing');
    });
    expect(lastToast()?.level).toBe('warning');
    expect(getMaterialSpy).not.toHaveBeenCalled();
    expect(openFileSpy).not.toHaveBeenCalled();
  });

  it('材料已删（getMaterial 落空）→ anchorMissing warn', async () => {
    getMaterialSpy.mockResolvedValue(null);
    await openPanel();
    clickJump(0);
    await waitFor(() => {
      expect(lastToast()?.message).toContain('decon.output.anchorMissing');
    });
    expect(lastToast()?.level).toBe('warning');
    expect(openFileSpy).not.toHaveBeenCalled();
    getMaterialSpy.mockResolvedValue({
      material: materialFixture(),
      derivedAbsPath: DERIVED_ABS,
      sourceAbsPath: 'C:/proj-1/materials/novel.txt',
    });
  });
});

describe('全局车道（clipboard 路径复制兜底）', () => {
  function installClipboard(impl: (text: string) => Promise<void>) {
    (navigator as any).clipboard = { writeText: vi.fn(impl) };
  }

  it('全局库材料（路径闸外）→ 复制路径 + anchorPathCopied info toast', async () => {
    installClipboard(async () => {});
    await openPanel({
      currentProject: null,
      deconDetail: detailFixture({
        job: jobFixture({ materialRef: 'global:mat-aaaaaaaaaaaa' }),
      }),
    });
    clickJump(0);
    await waitFor(() => {
      expect(lastToast()?.message).toContain('decon.output.anchorPathCopied');
    });
    expect(lastToast()?.level).toBe('info');
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(DERIVED_ABS);
    expect(openFileSpy).not.toHaveBeenCalled();
  });

  it('clipboard 写入拒绝 → anchorOpenFailed error（不谎称已复制）', async () => {
    installClipboard(async () => {
      throw new Error('denied');
    });
    await openPanel({
      currentProject: null,
      deconDetail: detailFixture({
        job: jobFixture({ materialRef: 'global:mat-aaaaaaaaaaaa' }),
      }),
    });
    clickJump(0);
    await waitFor(() => {
      expect(lastToast()?.message).toContain('decon.output.anchorOpenFailed');
    });
    expect(lastToast()?.level).toBe('error');
  });
});
