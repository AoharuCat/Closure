/**
 * 「材料」页组件测试（Story 10.1 Wave D）。
 *
 * 覆盖：
 * - 列表渲染：行徽章（格式 / 来源类别 / 质量 / low-confidence 琥珀徽章
 *   data-low-confidence——F-09 章界挂起检索照常；method='none' 伪章中性 chip 不挂琥珀
 *   徽章——CR-015；failed 红徽章 + parseNotes 锚——CR-030/CR-012）；
 * - scope 切换：tab 态 + 无项目时 project tab 禁用 + 页面 data-materials-scope 锚；
 * - 导入回报：materialsImportFeedback 三档拒收分类呈现（rejectedKind 键 + 拒收清单）；
 * - 导入来源引导（C9/F3）：反馈区「选来源（可跳过）」——medium/tier 下拉 →
 *   updateMaterialProvenance partial patch；跳过零调用；失败 toast + 回跳占位；
 * - F1 belt：busy（重摄取在途）行分章列冻结预 busy 值——清单重拉中间态不闪「0 章」；
 * - 删除流：行删除钮 → 全局确认框（confirmStore）→ 确认 → 桥 deleteMaterial + toast；
 * - provenance 表单：medium 下拉受控词表 + **回声抑制保草稿**（编辑中 detail 服务器刷新
 *   不覆写草稿）+ blur 落盘（updateMaterialProvenance 桥 partial patch）。
 *
 * mock 形态照 spec/ui/testing.md + settingPage.test.tsx 谱：真实 useAppStore 两步落种 +
 * useI18n mock（t 返回键名——断言不依赖翻译文案）+ hand-made vi.fn 挂桥 + data-* 锚。
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/shared/i18n/useI18n', () => ({
  useI18n: (locale: string) => ({
    t: (key: string) => key,
    tOr: (_key: string, fallback: string) => fallback,
    tArray: () => [],
    ready: true,
  }),
  translate: (locale: string, key: string) => key,
  detectSystemLocale: () => 'zh-CN',
  availableLocales: ['zh-CN', 'en-US'],
}));

import { MaterialsPage } from '../src/features/materials/MaterialsPage';
import { MaterialRow } from '../src/features/materials/MaterialRow';
import { useAppStore } from '../src/shared/store/appStore';
import { useDeconStore } from '../src/shared/store/deconStore';
import { useMaterialsStore } from '../src/shared/store/materialsStore';
import { useConfirmStore } from '../src/shared/store/confirmStore';
import { useToastStore } from '../src/shared/store/toastStore';
import type { Material, MaterialSummary } from '@closure/shared-contracts';

function openMoreMenu(index = 0): void {
  const triggers = document.querySelectorAll<HTMLButtonElement>(
    '[data-materials-more-menu="true"]',
  );
  const trigger = triggers[index];
  if (!trigger) throw new Error(`Missing [data-materials-more-menu="true"] at index ${index}`);
  fireEvent.click(trigger);
}

function getRowMenuItem(name: string, rowIndex = 0): HTMLElement {
  openMoreMenu(rowIndex);
  return screen.getByRole('menuitem', { name });
}

// ── fixtures ──

function summaryFixture(over: Partial<MaterialSummary> = {}): MaterialSummary {
  return {
    materialId: 'mat-aaaaaaaaaaaa',
    scope: 'project',
    projectId: '00001',
    kind: 'prose',
    name: 'novel',
    format: 'txt',
    medium: 'novel_text',
    tier: 'unspecified',
    author: null,
    lang: null,
    originDate: null,
    sourcePath: 'materials/novel.txt',
    status: 'ready',
    charCount: 12000,
    chapterCount: 4,
    chapterMethod: 'regex',
    chapterConfidence: 'high',
    scanned: false,
    nonUtf8: false,
    parseNotes: [],
    ingestedAt: '2026-09-02T08:00:00.000Z',
    ...over,
  };
}

function materialFixture(over: Partial<Material> = {}): Material {
  return {
    materialId: 'mat-aaaaaaaaaaaa',
    scope: 'project',
    projectId: '00001',
    kind: 'prose',
    name: 'novel',
    format: 'txt',
    provenance: {
      medium: 'novel_text',
      tier: 'unspecified',
      sourcePath: 'materials/novel.txt',
      via: 'direct-read',
      extractor: 'builtin-text',
      ingestedAt: '2026-09-02T08:00:00.000Z',
      author: '原作者甲',
      lang: null,
      originDate: null,
      description: null,
    },
    quality: {
      ok: true,
      scanned: false,
      nonUtf8: false,
      parseNotes: [],
      charCount: 12000,
      chapterDetection: { method: 'regex', confidence: 'high', matchedFormats: [] },
    },
    chapters: [],
    chunkSpans: [],
    contentHash: `sha256:${'a'.repeat(64)}`,
    status: 'ready',
    ...over,
  };
}

// ── 桥 mock（文件级单 mock）──

const listMaterialsSpy = vi.fn(async (): Promise<MaterialSummary[]> => []);
const getMaterialSpy = vi.fn(async () => ({
  material: materialFixture(),
  derivedAbsPath: 'C:/proj-1/materials/.derived/novel.md',
  sourceAbsPath: 'C:/proj-1/materials/novel.txt',
}));
const deleteMaterialSpy = vi.fn(async () => ({
  ok: true,
  removedSourceFile: true,
  removedDerivedFile: true,
}));
const updateProvenanceSpy = vi.fn(async () => ({ ok: true, material: materialFixture() }));
const readFileSpy = vi.fn(async () => null);
const pathForFileSpy = vi.fn(() => '');

function installBridge() {
  (window as any).closureDesktop = {
    assets: {
      listMaterials: listMaterialsSpy,
      getMaterial: getMaterialSpy,
      deleteMaterial: deleteMaterialSpy,
      reingestMaterial: vi.fn(async () => ({
        ok: true,
        outcome: 'reused',
        materialId: 'mat-aaaaaaaaaaaa',
      })),
      importMaterials: vi.fn(),
      updateMaterialProvenance: updateProvenanceSpy,
      onMaterialChanged: () => () => {},
    },
    fs: { pathForFile: pathForFileSpy, readFile: readFileSpy },
    system: { showItemInFolder: vi.fn() },
  };
}

/** 两步落种（mirror settingPage.test.tsx：先 currentProject 触发项目订阅 reset，后落数据）。 */
function seedState(over: Record<string, unknown> = {}, withProject = true) {
  if (Array.isArray(over.materialsList)) {
    listMaterialsSpy.mockResolvedValue(over.materialsList as MaterialSummary[]);
  }
  useAppStore.setState({
    ...(withProject
      ? { currentProject: { projectId: '00001', name: 'P1', path: '/proj-1', type: 'novel' } }
      : { currentProject: null }),
    resolvedLocale: 'zh-CN',
    agentPanelOpen: false,
    mainView: 'page',
    activePage: 'materials',
  } as any);
  useMaterialsStore.setState({
    materialsScope: 'project',
    materialsListLoadedFor: withProject ? 'project:00001' : null,
    materialsList: [],
    materialsListLoading: false,
    materialsListError: null,
    materialDetail: null,
    materialDetailId: null,
    materialDetailLoading: false,
    materialDetailError: null,
    materialsImporting: false,
    materialsImportProgress: null,
    materialsImportFeedback: null,
    ...over,
  } as any);
}

beforeEach(() => {
  vi.clearAllMocks();
  listMaterialsSpy.mockResolvedValue([]);
  installBridge();
  useToastStore.setState({ toasts: [] });
  useConfirmStore.setState({ confirmOpen: false, confirmOptions: null, confirmResolve: null });
});

afterEach(() => {
  cleanup();
  delete (window as any).closureDesktop;
});

describe('材料页渲染（徽章 / scope / 导入回报）', () => {
  it('行徽章：格式 + 来源类别 + low-confidence 琥珀徽章（F-09）+ 质量警告双徽章', () => {
    seedState({
      materialsList: [
        summaryFixture(),
        summaryFixture({
          materialId: 'mat-bbbbbbbbbbbb',
          name: '讲义一',
          format: 'pdf',
          medium: 'criticism',
          status: 'low-confidence',
          chapterConfidence: 'low',
          chapterMethod: 'llm-fallback',
          chapterCount: 0,
          scanned: true,
        }),
      ],
    });
    const { container } = render(<MaterialsPage />);
    expect(container.querySelector('[data-material-id="mat-aaaaaaaaaaaa"]')).not.toBeNull();
    expect(container.querySelector('[data-material-id="mat-bbbbbbbbbbbb"]')).not.toBeNull();
    // 格式徽章 + 来源类别（i18n mock 的 t 回落键名 → mediumLabel 走未知值原样路径，
    // 断言 raw 词表值 'criticism' 在场即证 chip 渲染；真实 i18n 齐平由 materialsI18n 守卫）。
    expect(container.textContent).toContain('materials.format.pdf');
    expect(container.textContent).toContain('criticism');
    // 质量警告（scanned）+ low-confidence 琥珀徽章。
    expect(container.textContent).toContain('materials.quality.scanned');
    const lowBadge = container.querySelector('[data-low-confidence="true"]');
    expect(lowBadge).not.toBeNull();
    expect(lowBadge!.textContent).toContain('materials.chapter.lowConfidenceBadge');
    // 健康高置信行隐藏工程分章串与「质量正常」绿标，仅保留真实章数与字数。
    const healthyRow = container.querySelector('[data-material-id="mat-aaaaaaaaaaaa"]')!;
    expect(healthyRow.querySelector('[data-chapter-count="4"]')).not.toBeNull();
    expect(healthyRow.textContent).not.toContain('materials.chapter.method.regex');
    expect(healthyRow.textContent).not.toContain('materials.quality.ok');
  });

  it('method=none 伪章：中性「未分章」chip 不挂琥珀徽章；status=low-confidence 仍挂（CR-015）', () => {
    seedState({
      materialsList: [
        summaryFixture({
          materialId: 'mat-cccccccccccc',
          status: 'ready',
          chapterMethod: 'none',
          chapterConfidence: 'low',
          chapterCount: 1,
        }),
        summaryFixture({
          materialId: 'mat-dddddddddddd',
          status: 'low-confidence',
          chapterMethod: 'none',
          chapterConfidence: 'low',
          chapterCount: 1,
        }),
      ],
    });
    const { container } = render(<MaterialsPage />);
    // 伪章常态行（F-09 终态）：无琥珀徽章，中性 method chip 呈现「未分章」。
    const noneRow = container.querySelector('[data-material-id="mat-cccccccccccc"]')!;
    expect(noneRow.querySelector('[data-low-confidence="true"]')).toBeNull();
    expect(noneRow.textContent).toContain('materials.chapter.method.none');
    // status='low-confidence'（登记行显式挂起）不受 method=none 豁免——仍挂徽章。
    const lowRow = container.querySelector('[data-material-id="mat-dddddddddddd"]')!;
    expect(lowRow.querySelector('[data-low-confidence="true"]')).not.toBeNull();
  });

  it('failed 行：红徽章 + parseNotes 锚（CR-030/CR-012——「质量正常」不与失败并排）', () => {
    seedState({
      materialsList: [
        summaryFixture({
          status: 'failed',
          scanned: false,
          nonUtf8: false,
          parseNotes: ['LLM 兜底挂起：候选行 320 超预算 300', 'PDF 端点探活失败，降级内置文本层'],
        }),
      ],
    });
    const { container } = render(<MaterialsPage />);
    const failedBadge = container.querySelector('[data-failed="true"]');
    expect(failedBadge).not.toBeNull();
    expect(failedBadge!.textContent).toContain('materials.quality.failed');
    // 失败行不再并排「质量正常」（矛盾态）。
    expect(container.textContent).not.toContain('materials.quality.ok');
    // parseNotes 服务器原文入 DOM 锚 = 质量 tooltip 组料单源（CR-012 契约兑现）。
    const notesAnchor = container.querySelector('[data-quality-notes]');
    expect(notesAnchor).not.toBeNull();
    expect(notesAnchor!.getAttribute('data-quality-notes')).toContain('候选行 320 超预算 300');
    expect(notesAnchor!.getAttribute('data-quality-notes')).toContain('PDF 端点探活失败');
  });

  it('健康无异常行静默：无质量报平安绿标且无 parseNotes 锚', () => {
    seedState({ materialsList: [summaryFixture()] });
    const { container } = render(<MaterialsPage />);
    expect(container.querySelector('[data-quality-notes]')).toBeNull();
    expect(container.textContent).not.toContain('materials.quality.ok');
    expect(container.textContent).not.toContain('materials.chapter.method.regex');
  });

  it('scope tabs：切换写 store + data 锚；无项目时自动切全局库并隐藏 project tab', async () => {
    seedState({ materialsList: [summaryFixture()] });
    const { container } = render(<MaterialsPage />);
    expect(container.querySelector('[data-materials-scope="project"]')).not.toBeNull();
    const globalTab = screen.getByRole('tab', { name: 'materials.scope.global' });
    fireEvent.click(globalTab);
    expect(useMaterialsStore.getState().materialsScope).toBe('global');

    cleanup();
    seedState({}, false);
    const dead = render(<MaterialsPage />).container;
    await waitFor(() => expect(useMaterialsStore.getState().materialsScope).toBe('global'));
    expect(dead.querySelector('[data-materials-scope-tab="project"]')).toBeNull();
    expect(dead.querySelector('[data-materials-scope-tab="global"]')).not.toBeNull();
  });

  it('import accept 面含字幕三扩展（10.2a W4.4——白名单 UI 面与 shell 强制面同步）', () => {
    seedState({ materialsList: [summaryFixture()] });
    const { container } = render(<MaterialsPage />);
    const input = container.querySelector('input.materials-fileinput') as HTMLInputElement | null;
    expect(input).not.toBeNull();
    const accept = (input!.getAttribute('accept') ?? '').split(',').map((s) => s.trim());
    // 既有五格式 + 字幕三扩展全在（缺项 = UI 过滤面落后 shell 白名单——用户拖不进新格式）。
    for (const ext of [
      '.txt',
      '.md',
      '.markdown',
      '.docx',
      '.pdf',
      '.epub',
      '.srt',
      '.ass',
      '.vtt',
    ]) {
      expect(accept).toContain(ext);
    }
  });

  it('导入回报：六档拒收分类 + 拒收/失败清单呈现（key 带 idx——CR-027）', () => {
    seedState({
      materialsImportFeedback: {
        ok: true as const,
        imported: [
          {
            name: 'a.txt',
            relPath: 'a.txt',
            materialId: 'mat-aaaaaaaaaaaa',
            outcome: 'registered' as const,
          },
        ],
        rejected: [
          { name: 'b.mp4', kind: 'unsupported-format' as const },
          { name: 'c.zip', kind: 'unsupported-format' as const },
          { name: 'd.pdf', kind: 'too-large' as const },
          { name: 'e.txt', kind: 'batch-overflow' as const },
          { name: 'foo.md', kind: 'stem-conflict' as const },
          { name: 'secret.txt', kind: 'sensitive' as const },
          { name: 'gone.txt', kind: 'missing' as const },
        ],
        failed: [{ name: 'f.txt', relPath: 'f.txt', reason: '摄取失败：parse-failed' }],
      },
    });
    const { container } = render(<MaterialsPage />);
    const feedback = container.querySelector('[data-materials-import-feedback="true"]');
    expect(feedback).not.toBeNull();
    // 六档分类文案键（i18n mock → 键名锚；同名同类拒收项两份共存——CR-027 key 带 idx 防冲突）。
    expect(feedback!.textContent).toContain('materials.import.rejectedKind.unsupported-format');
    expect(feedback!.textContent).toContain('materials.import.rejectedKind.too-large');
    expect(feedback!.textContent).toContain('materials.import.rejectedKind.batch-overflow');
    expect(feedback!.textContent).toContain('materials.import.rejectedKind.stem-conflict');
    expect(feedback!.textContent).toContain('materials.import.rejectedKind.sensitive');
    expect(feedback!.textContent).toContain('materials.import.rejectedKind.missing');
    const rejectedList = container.querySelector('[data-rejected-list="true"]')!;
    expect(rejectedList.children).toHaveLength(7);
    expect(rejectedList.querySelectorAll('li')[0]!.textContent).toContain('b.mp4');
    expect(rejectedList.querySelectorAll('li')[1]!.textContent).toContain('c.zip');
    expect(container.querySelector('[data-failed-list="true"]')!.textContent).toContain('f.txt');
  });

  it('进度条：importing + progress 呈现 done/total', () => {
    seedState({ materialsImporting: true, materialsImportProgress: { done: 2, total: 5 } });
    const { container } = render(<MaterialsPage />);
    const progress = container.querySelector('[data-import-progress="2/5"]');
    expect(progress).not.toBeNull();
    expect(progress!.textContent).toContain('materials.import.progress');
  });

  it('拖入不可读条目 → pathUnavailable 警告；零文件空拖静默（CR-026 / Round 11 buffers 契约）', async () => {
    seedState({ materialsList: [] });
    const { container } = render(<MaterialsPage />);
    const dropzone = container.querySelector('[data-materials-dropzone="true"]')!;
    // 拖入不可读条目（如目录/权限拒绝导致 arrayBuffer() 拒）→ toast 警告且零 IPC。
    const unreadable = new File(['x'], 'folder-entry', { type: '' });
    Object.defineProperty(unreadable, 'arrayBuffer', {
      value: vi.fn(async () => {
        throw new DOMException('Not readable', 'NotReadableError');
      }),
    });
    fireEvent.drop(dropzone, { dataTransfer: { files: [unreadable] } });
    await waitFor(() => {
      expect(useToastStore.getState().toasts[0]?.message).toContain(
        'materials.toast.pathUnavailable',
      );
    });
    expect(pathForFileSpy).not.toHaveBeenCalled();
    expect((window as any).closureDesktop.assets.importMaterials).not.toHaveBeenCalled();
    // 零文件 drop（jsdom 误触发形态）不打扰。
    fireEvent.drop(dropzone, { dataTransfer: { files: [] } });
    expect(useToastStore.getState().toasts).toHaveLength(1);
  });
});

describe('删除流（D8：确认弹窗归 UI，IPC 不二次确认）', () => {
  it.each([
    [false, true],
    [true, false],
    [false, false],
  ])('删除仅部分完成(%s/%s)不展示已删除', async (removedSourceFile, removedDerivedFile) => {
    deleteMaterialSpy.mockResolvedValueOnce({ ok: true, removedSourceFile, removedDerivedFile });
    seedState({ materialsList: [summaryFixture()] });
    render(<MaterialsPage />);
    fireEvent.click(getRowMenuItem('materials.action.delete'));
    await act(async () => {
      useConfirmStore.getState().resolveConfirm(true);
    });
    await waitFor(() =>
      expect(useToastStore.getState().toasts[0]?.message).toContain(
        'materials.toast.deletePending',
      ),
    );
    expect(
      useToastStore
        .getState()
        .toasts.some((toast) => toast.message.includes('materials.toast.deleted')),
    ).toBe(false);
  });

  it('真实待删状态有独立标记，重摄取与蒸馏禁用，重新删除需要新的确认', () => {
    seedState({ materialsList: [summaryFixture({ status: 'delete-pending' })] });
    const { container } = render(<MaterialsPage />);
    expect(container.querySelector('[data-delete-pending="true"]')).toHaveTextContent(
      'materials.action.deletePending',
    );
    openMoreMenu();
    expect(
      screen.getByRole('menuitem', { name: 'materials.action.deleteAgain' }),
    ).not.toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByRole('menuitem', { name: 'materials.action.reingest' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(container.querySelector('[data-distill-run="true"]')).toBeDisabled();
    expect(deleteMaterialSpy).not.toHaveBeenCalled();
  });

  it.each([false, true])('待删材料明确重新确认(%s)，确认前不提交', async (confirmed) => {
    seedState({ materialsList: [summaryFixture({ status: 'delete-pending' })] });
    render(<MaterialsPage />);
    fireEvent.click(getRowMenuItem('materials.action.deleteAgain'));
    expect(useConfirmStore.getState().confirmOptions).toMatchObject({
      title: 'materials.action.deleteAgainTitle',
      message: 'materials.action.deleteAgainMessage',
      confirmLabel: 'materials.action.deleteAgain',
      preserveLineBreaks: true,
      variant: 'danger',
    });
    expect(deleteMaterialSpy).not.toHaveBeenCalled();
    await act(async () => {
      useConfirmStore.getState().resolveConfirm(confirmed);
    });
    expect(deleteMaterialSpy).toHaveBeenCalledTimes(confirmed ? 1 : 0);
  });

  it.each(['project', 'scope', 'path', 'status', 'removed'] as const)(
    '确认期间%s改变后恢复也不复用旧确认',
    async (kind) => {
      seedState({ materialsList: [summaryFixture({ status: 'delete-pending' })] });
      render(<MaterialsPage />);
      fireEvent.click(getRowMenuItem('materials.action.deleteAgain'));
      const original = useAppStore.getState();
      const originalMaterials = useMaterialsStore.getState();
      act(() => {
        if (kind === 'project') {
          useAppStore.setState({
            currentProject: { ...original.currentProject!, projectId: '00002', path: '/proj-2' },
          });
          useAppStore.setState({ currentProject: original.currentProject });
        } else if (kind === 'scope') {
          useMaterialsStore.setState({ materialsScope: 'global' });
          useMaterialsStore.setState({ materialsScope: originalMaterials.materialsScope });
        } else {
          useMaterialsStore.setState({
            materialsList:
              kind === 'removed'
                ? []
                : [
                    summaryFixture({
                      status: kind === 'status' ? 'ready' : 'delete-pending',
                      sourcePath:
                        kind === 'path' ? 'materials/replacement.txt' : 'materials/novel.txt',
                    }),
                  ],
          });
        }
        useMaterialsStore.setState({ materialsList: originalMaterials.materialsList });
      });
      await act(async () => {
        useConfirmStore.getState().resolveConfirm(true);
      });
      expect(deleteMaterialSpy).not.toHaveBeenCalled();
      expect(useToastStore.getState().toasts).toHaveLength(0);
    },
  );

  it('确认期间卸载，不在新页面继续删除', async () => {
    seedState({ materialsList: [summaryFixture()] });
    const view = render(<MaterialsPage />);
    fireEvent.click(getRowMenuItem('materials.action.delete'));
    view.unmount();
    await act(async () => {
      useConfirmStore.getState().resolveConfirm(true);
    });
    expect(deleteMaterialSpy).not.toHaveBeenCalled();
  });

  it('同一确认等待期间点击另一个材料，不替换确认或重复提交', async () => {
    seedState({
      materialsList: [
        summaryFixture(),
        summaryFixture({ materialId: 'mat-bbbbbbbbbbbb', name: 'second' }),
      ],
    });
    render(<MaterialsPage />);
    fireEvent.click(getRowMenuItem('materials.action.delete', 0));
    const resolve = useConfirmStore.getState().confirmResolve;
    fireEvent.click(getRowMenuItem('materials.action.delete', 1));
    expect(useConfirmStore.getState().confirmResolve).toBe(resolve);
    await act(async () => {
      useConfirmStore.getState().resolveConfirm(true);
    });
    expect(deleteMaterialSpy).toHaveBeenCalledTimes(1);
    expect(deleteMaterialSpy).toHaveBeenCalledWith({ materialId: 'mat-aaaaaaaaaaaa' });
  });

  it('提交后切换作品，不把旧删除结果显示到新作品，也不自动重发', async () => {
    let settle!: (result: {
      ok: boolean;
      removedSourceFile: boolean;
      removedDerivedFile: boolean;
    }) => void;
    deleteMaterialSpy.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          settle = resolve;
        }),
    );
    seedState({ materialsList: [summaryFixture()] });
    render(<MaterialsPage />);
    fireEvent.click(getRowMenuItem('materials.action.delete'));
    await act(async () => {
      useConfirmStore.getState().resolveConfirm(true);
    });
    expect(deleteMaterialSpy).toHaveBeenCalledTimes(1);
    act(() => {
      useAppStore.setState({
        currentProject: { projectId: '00002', name: 'P2', path: '/proj-2', type: 'novel' },
      });
    });
    await act(async () => {
      settle({ ok: true, removedSourceFile: true, removedDerivedFile: true });
    });
    expect(useToastStore.getState().toasts).toHaveLength(0);
    expect(deleteMaterialSpy).toHaveBeenCalledTimes(1);
  });

  it('删除钮 → 全局确认 → 确认 → 桥 deleteMaterial + 成功 toast', async () => {
    seedState({ materialsList: [summaryFixture()] });
    render(<MaterialsPage />);
    fireEvent.click(getRowMenuItem('materials.action.delete'));
    // 确认框弹起（confirmStore）——确认后删除继续。
    expect(useConfirmStore.getState().confirmOpen).toBe(true);
    await act(async () => {
      useConfirmStore.getState().resolveConfirm(true);
    });
    await waitFor(() => {
      expect(deleteMaterialSpy).toHaveBeenCalledWith({ materialId: 'mat-aaaaaaaaaaaa' });
    });
    await waitFor(() => {
      expect(useToastStore.getState().toasts[0]?.message).toContain('materials.toast.deleted');
    });
  });

  it('取消确认 → 零 IPC', async () => {
    seedState({ materialsList: [summaryFixture()] });
    render(<MaterialsPage />);
    fireEvent.click(getRowMenuItem('materials.action.delete'));
    await act(async () => {
      useConfirmStore.getState().resolveConfirm(false);
    });
    expect(deleteMaterialSpy).not.toHaveBeenCalled();
  });
});

describe('provenance 表单（F-05 五字段 + 回声抑制保草稿）', () => {
  it('打开表单 → 服务器值装载 → 编辑不被 detail 刷新覆写 → blur 落盘 partial patch', async () => {
    seedState({ materialsList: [summaryFixture()] });
    const { container } = render(<MaterialsPage />);
    fireEvent.click(getRowMenuItem('materials.action.editProvenance'));

    // 表单装载（getMaterial 桥回 detail）——author 服务器值入输入框。
    const authorInput = await waitFor(() => {
      const el = container.querySelector(
        '[data-provenance-field="author"]',
      ) as HTMLInputElement | null;
      expect(el).not.toBeNull();
      return el!;
    });
    await waitFor(() => {
      expect(authorInput.value).toBe('原作者甲');
    });

    // 编辑（dirty）→ 模拟 material:changed 驱动的 detail 刷新（服务器旧值）——草稿不被覆写。
    fireEvent.change(authorInput, { target: { value: '新作者' } });
    act(() => {
      useMaterialsStore.setState({
        materialDetail: {
          material: materialFixture(), // 服务器仍是旧值「原作者甲」
          derivedAbsPath: null,
          sourceAbsPath: null,
        },
      });
    });
    expect(authorInput.value).toBe('新作者'); // 🔙 回声抑制：编辑中不重置基线

    // blur 落盘：只 patch 改动字段（partial——author only）。
    fireEvent.blur(authorInput);
    await waitFor(() => {
      expect(updateProvenanceSpy).toHaveBeenCalledWith({
        materialId: 'mat-aaaaaaaaaaaa',
        patch: { author: '新作者' },
      });
    });
  });

  it('medium 下拉：受控词表渲染 + change 即落盘', async () => {
    seedState({ materialsList: [summaryFixture()] });
    const { container } = render(<MaterialsPage />);
    fireEvent.click(getRowMenuItem('materials.action.editProvenance'));
    const select = await waitFor(() => {
      const el = container.querySelector(
        '[data-provenance-field="medium"]',
      ) as HTMLSelectElement | null;
      expect(el).not.toBeNull();
      return el!;
    });
    await waitFor(() => {
      expect(select.value).toBe('novel_text');
    });
    // 词表含 V1 六值 + R1 预留五值。
    for (const m of [
      'novel_text',
      'lecture',
      'interview',
      'criticism',
      'wiki',
      'other',
      'game_files',
      'video',
    ]) {
      expect(container.textContent).toContain(`materials.medium.${m}`);
    }
    fireEvent.change(select, { target: { value: 'lecture' } });
    await waitFor(() => {
      expect(updateProvenanceSpy).toHaveBeenCalledWith({
        materialId: 'mat-aaaaaaaaaaaa',
        patch: { medium: 'lecture' },
      });
    });
  });
});

function feedbackFixture(
  imported: Array<{
    name: string;
    relPath: string;
    materialId: string | null;
    outcome: 'registered' | 'reused' | 'orphaned';
  }>,
) {
  return { ok: true as const, imported, rejected: [], failed: [] };
}

describe('导入来源引导（C9/F3——反馈区选来源可跳过，落库走 update-provenance）', () => {
  it('成功导入项渲染 medium/tier 下拉；orphaned（materialId=null）不渲染行', () => {
    seedState({
      materialsImportFeedback: feedbackFixture([
        { name: 'a.txt', relPath: 'a.txt', materialId: 'mat-aaaaaaaaaaaa', outcome: 'registered' },
        { name: 'b.txt', relPath: 'b.txt', materialId: null, outcome: 'orphaned' },
      ]),
    });
    const { container } = render(<MaterialsPage />);
    expect(
      container.querySelector('[data-import-source-medium="mat-aaaaaaaaaaaa"]'),
    ).not.toBeNull();
    expect(container.querySelector('[data-import-source-tier="mat-aaaaaaaaaaaa"]')).not.toBeNull();
    // orphaned 项无 materialId 可 patch——零行渲染（反馈摘要已计其数）。
    const rows = container.querySelectorAll('[data-import-source-row]');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.textContent).toContain('a.txt');
  });

  it('全部 orphaned（无 materialId）→ 整区不渲染', () => {
    seedState({
      materialsImportFeedback: feedbackFixture([
        { name: 'b.txt', relPath: 'b.txt', materialId: null, outcome: 'orphaned' },
      ]),
    });
    const { container } = render(<MaterialsPage />);
    expect(container.querySelector('[data-import-source-pick="true"]')).toBeNull();
  });

  it('medium 选择 → partial patch {medium}（复用 update-provenance 零新通道）', async () => {
    seedState({
      materialsImportFeedback: feedbackFixture([
        { name: 'a.txt', relPath: 'a.txt', materialId: 'mat-aaaaaaaaaaaa', outcome: 'registered' },
      ]),
    });
    const { container } = render(<MaterialsPage />);
    const select = container.querySelector(
      '[data-import-source-medium="mat-aaaaaaaaaaaa"]',
    ) as HTMLSelectElement;
    fireEvent.change(select, { target: { value: 'lecture' } });
    await waitFor(() => {
      expect(updateProvenanceSpy).toHaveBeenCalledWith({
        materialId: 'mat-aaaaaaaaaaaa',
        patch: { medium: 'lecture' },
      });
    });
    // 保存成功回执 → 「已保存」标记可见。
    await waitFor(() => {
      expect(
        container.querySelector('[data-import-source-saved="mat-aaaaaaaaaaaa"]'),
      ).not.toBeNull();
    });
  });

  it('tier 选择 → partial patch {tier}', async () => {
    seedState({
      materialsImportFeedback: feedbackFixture([
        { name: 'a.txt', relPath: 'a.txt', materialId: 'mat-aaaaaaaaaaaa', outcome: 'registered' },
      ]),
    });
    const { container } = render(<MaterialsPage />);
    const select = container.querySelector(
      '[data-import-source-tier="mat-aaaaaaaaaaaa"]',
    ) as HTMLSelectElement;
    fireEvent.change(select, { target: { value: 'original' } });
    await waitFor(() => {
      expect(updateProvenanceSpy).toHaveBeenCalledWith({
        materialId: 'mat-aaaaaaaaaaaa',
        patch: { tier: 'original' },
      });
    });
  });

  it('跳过路径：两项均不选 → 零 patch 调用（保持摄取缺省不强制）', () => {
    seedState({
      materialsImportFeedback: feedbackFixture([
        { name: 'a.txt', relPath: 'a.txt', materialId: 'mat-aaaaaaaaaaaa', outcome: 'registered' },
      ]),
    });
    render(<MaterialsPage />);
    expect(updateProvenanceSpy).not.toHaveBeenCalled();
  });

  it('patch 失败 → 错误 toast + 选择回跳「跳过」占位（下拉不谎报已存值）', async () => {
    updateProvenanceSpy.mockImplementationOnce(async () => ({
      ok: false,
      error: 'invalid-input',
      message: '坏值',
    }));
    seedState({
      materialsImportFeedback: feedbackFixture([
        { name: 'a.txt', relPath: 'a.txt', materialId: 'mat-aaaaaaaaaaaa', outcome: 'registered' },
      ]),
    });
    const { container } = render(<MaterialsPage />);
    const select = container.querySelector(
      '[data-import-source-medium="mat-aaaaaaaaaaaa"]',
    ) as HTMLSelectElement;
    fireEvent.change(select, { target: { value: 'lecture' } });
    await waitFor(() => {
      expect(useToastStore.getState().toasts[0]?.message).toContain(
        'materials.import.sourceSaveFailed',
      );
    });
    await waitFor(() => {
      expect(select.value).toBe('');
    });
    // 失败路径无「已保存」标记。
    expect(container.querySelector('[data-import-source-saved="mat-aaaaaaaaaaaa"]')).toBeNull();
  });
});

describe('F1 belt：busy 行分章列冻结预 busy 值（dogfood R3）', () => {
  it('重摄取在途时清单重拉读到 0 章中间态不闪变；busy 结束回清新鲜值', async () => {
    seedState({ materialsList: [summaryFixture()] });
    // 重摄取挂起（busy 窗口敞开——deferred 控 resolve）。
    let resolveReingest: (v: unknown) => void = () => {};
    (window as any).closureDesktop.assets.reingestMaterial = () =>
      new Promise((resolve) => {
        resolveReingest = resolve;
      });
    // busy 结束后终局重拉回 0 章新值（断言「解冻回鲜」用）。
    listMaterialsSpy.mockImplementation(async () => [
      summaryFixture({
        chapterCount: 0,
        chapterMethod: 'none',
        chapterConfidence: 'low',
        status: 'low-confidence',
      }),
    ]);
    const { container } = render(<MaterialsPage />);
    fireEvent.click(getRowMenuItem('materials.action.reingest'));

    // busy 窗口内：material:changed 驱动的清单重拉读到 0 章中间态（W3b 根治前的假态形状）。
    act(() => {
      useMaterialsStore.setState({
        materialsList: [
          summaryFixture({
            chapterCount: 0,
            chapterMethod: 'none',
            chapterConfidence: 'low',
            status: 'low-confidence',
          }),
        ],
      });
    });
    const busyRow = container.querySelector('[data-material-id="mat-aaaaaaaaaaaa"]')!;
    // 分章列仍显预 busy 值（4 章在场、无琥珀徽章、不闪 0 章）。
    expect(busyRow.querySelector('[data-chapter-count="4"]')).not.toBeNull();
    expect(busyRow.textContent).not.toContain('materials.chapter.method.none');
    expect(busyRow.querySelector('[data-low-confidence="true"]')).toBeNull();

    // busy 结束：冻结解除，清新鲜值呈现（0 章 + 琥珀徽章出现）。
    await act(async () => {
      resolveReingest({ ok: true, outcome: 'reused', materialId: 'mat-aaaaaaaaaaaa' });
    });
    await waitFor(() => {
      const fresh = container.querySelector('[data-material-id="mat-aaaaaaaaaaaa"]')!;
      expect(fresh.querySelector('[data-low-confidence="true"]')).not.toBeNull();
      expect(fresh.querySelector('[data-chapter-count="0"]')).not.toBeNull();
    });
  });
});

describe('F1 belt seenIdle 守卫（CR-20——挂载即 busy 不冻结中间态快照）', () => {
  const healthy = summaryFixture(); // 4 章 · regex · high
  const zeroChapter = summaryFixture({
    chapterCount: 0,
    chapterMethod: 'none',
    chapterConfidence: 'low',
    status: 'low-confidence',
  });

  function rowEl(row: MaterialSummary, busy: boolean) {
    return (
      <MaterialRow
        row={row}
        expanded={false}
        onToggleProvenance={() => {}}
        onReingest={() => {}}
        onDelete={() => {}}
        onOpenDerived={() => {}}
        onReveal={() => {}}
        busy={busy}
      />
    );
  }

  it('挂载即 busy（scope 切换/页面重进重挂）：如实呈现实时行，不冻结挂载瞬间的 0 章快照', () => {
    // busy 窗内挂载——行本身已是中间态（0 章/low-confidence 挂起）。
    const view = render(rowEl(zeroChapter, true));
    expect(view.container.querySelector('[data-low-confidence="true"]')).not.toBeNull();
    expect(view.container.querySelector('[data-chapter-count="0"]')).not.toBeNull();

    // busy 未断，清单已收敛回健康值——无 idle 瞬照可冻结 → 实时呈现新值（4 章且无琥珀徽章）。
    view.rerender(rowEl(healthy, true));
    expect(view.container.querySelector('[data-chapter-count="4"]')).not.toBeNull();
    expect(view.container.querySelector('[data-low-confidence="true"]')).toBeNull();
  });

  it('busy 前有 idle 瞬照：冻结生效（belt 语义不变——预 busy 值扛中间态重拉）', () => {
    const view = render(rowEl(healthy, false));
    expect(view.container.querySelector('[data-chapter-count="4"]')).not.toBeNull();

    // 进入 busy + 清单重拉读到 0 章中间态——冻结预 busy 值（4 章在场、无琥珀徽章）。
    view.rerender(rowEl(zeroChapter, true));
    expect(view.container.querySelector('[data-chapter-count="4"]')).not.toBeNull();
    expect(view.container.querySelector('[data-low-confidence="true"]')).toBeNull();

    // busy 结束回实时（解冻——中间态形状如实呈现）。
    view.rerender(rowEl(zeroChapter, false));
    expect(view.container.querySelector('[data-low-confidence="true"]')).not.toBeNull();
    expect(view.container.querySelector('[data-chapter-count="0"]')).not.toBeNull();
  });
});

describe('导入来源引导批次语义（CR-13——新导入批重置 + 已保存可回跳）', () => {
  it('同文件重导（新导入批）：选择态/「已保存」标记重置回跳过占位，不显陈旧值', async () => {
    seedState({
      materialsImportFeedback: feedbackFixture([
        { name: 'a.txt', relPath: 'a.txt', materialId: 'mat-aaaaaaaaaaaa', outcome: 'registered' },
      ]),
    });
    const { container } = render(<MaterialsPage />);
    const select = container.querySelector(
      '[data-import-source-medium="mat-aaaaaaaaaaaa"]',
    ) as HTMLSelectElement;
    fireEvent.change(select, { target: { value: 'lecture' } });
    await waitFor(() => {
      expect(
        container.querySelector('[data-import-source-saved="mat-aaaaaaaaaaaa"]'),
      ).not.toBeNull();
    });
    expect(select.value).toBe('lecture');

    // 同 materialId 再次导入（新批反馈落地——store 换新 imported 数组）。
    act(() => {
      useMaterialsStore.setState({
        materialsImportFeedback: feedbackFixture([
          { name: 'a.txt', relPath: 'a.txt', materialId: 'mat-aaaaaaaaaaaa', outcome: 'reused' },
        ]),
      });
    });
    const fresh = container.querySelector(
      '[data-import-source-medium="mat-aaaaaaaaaaaa"]',
    ) as HTMLSelectElement;
    expect(fresh.value).toBe(''); // 回跳过占位，不显上一批的旧草稿
    expect(container.querySelector('[data-import-source-saved="mat-aaaaaaaaaaaa"]')).toBeNull();
  });

  it('「已保存」后可回跳跳过占位：纯 UI 复位零 patch，落库值不撤销', async () => {
    seedState({
      materialsImportFeedback: feedbackFixture([
        { name: 'a.txt', relPath: 'a.txt', materialId: 'mat-aaaaaaaaaaaa', outcome: 'registered' },
      ]),
    });
    const { container } = render(<MaterialsPage />);
    const select = container.querySelector(
      '[data-import-source-medium="mat-aaaaaaaaaaaa"]',
    ) as HTMLSelectElement;
    fireEvent.change(select, { target: { value: 'lecture' } });
    await waitFor(() => {
      expect(
        container.querySelector('[data-import-source-saved="mat-aaaaaaaaaaaa"]'),
      ).not.toBeNull();
    });

    // 回跳占位（option 不再禁用）：'' 不触发 patch（非合法 medium 值——纯 UI 复位）。
    fireEvent.change(select, { target: { value: '' } });
    await waitFor(() => {
      expect(select.value).toBe('');
    });
    expect(updateProvenanceSpy).toHaveBeenCalledTimes(1); // 只有 lecture 那一次
    // 落库值未撤销——「已保存」标记仍在。
    expect(container.querySelector('[data-import-source-saved="mat-aaaaaaaaaaaa"]')).not.toBeNull();
  });
});

describe('F8 材料 → 拆书 预填入口（deconSlice 意图 + 页内切换；§7.11 按材料类型启用并解释）', () => {
  function seedDeconView() {
    // deconSlice 无项目 reset（机器级）——本 describe 逐测显式归零防跨测意图泄漏。
    useDeconStore.setState({ deconWizardOpen: false, deconMaterialIntent: null });
    useAppStore.setState({ activePage: 'materials' } as any);
  }

  beforeEach(seedDeconView);

  it('合格材料：拆书钮可点 → 意图携带 materialId/scope/projectId + 向导开 + activePage 切 decon', async () => {
    seedState({ materialsList: [summaryFixture()] }); // ready · 4 章 · high → 合格
    render(<MaterialsPage />);
    const item = getRowMenuItem('materials.action.decon');
    expect(item).not.toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(item);
    const state = useAppStore.getState();
    const deconState = useDeconStore.getState();
    expect(deconState.deconWizardOpen).toBe(true);
    expect(state.activePage).toBe('decon');
    expect(deconState.deconMaterialIntent).toEqual({
      materialId: 'mat-aaaaaaaaaaaa',
      scope: 'project',
      projectId: '00001',
    });
  });

  it('不合格材料（low-confidence 挂起）：拆书钮禁用（deconView 资格单源客户端前置）', () => {
    seedState({
      materialsList: [
        summaryFixture({
          status: 'low-confidence',
          chapterConfidence: 'low',
          chapterCount: 0,
          chapterMethod: 'none',
        }),
      ],
    });
    render(<MaterialsPage />);
    const item = getRowMenuItem('materials.action.decon');
    expect(item).toHaveAttribute('aria-disabled', 'true');
    // 禁用态仍点击（jsdom 不触发 handler 语义守卫）→ 零意图零导航。
    expect(useDeconStore.getState().deconMaterialIntent).toBeNull();
    expect(useAppStore.getState().activePage).toBe('materials');
  });

  it('不合格材料（pending 未就绪）：拆书钮禁用', () => {
    seedState({ materialsList: [summaryFixture({ status: 'pending' })] });
    render(<MaterialsPage />);
    const item = getRowMenuItem('materials.action.decon');
    expect(item).toHaveAttribute('aria-disabled', 'true');
  });
});

describe('F8 导入组键盘路径（check 回归——组内按钮 Enter/Space 不串触 dropzone 文件选择）', () => {
  it('在线导入钮上的 Enter 只走按钮自身动作——不冒泡触发 dropzone 文件选择；dropzone 本体 Enter 仍可达', () => {
    seedState({ materialsList: [] });
    const { container } = render(<MaterialsPage />);
    const dropzone = container.querySelector('[data-materials-dropzone="true"]') as HTMLElement;
    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    const clickSpy = vi.spyOn(fileInput, 'click').mockImplementation(() => {});
    const onlineBtn = container.querySelector(
      '[data-materials-online-import="true"]',
    ) as HTMLElement;
    // 组内钮按键：keydown 冒泡被 actions 容器拦截——文件选择不得双开（在线弹窗另走 click）。
    fireEvent.keyDown(onlineBtn, { key: 'Enter' });
    fireEvent.keyDown(onlineBtn, { key: ' ' });
    expect(clickSpy).not.toHaveBeenCalled();
    // dropzone 本体 Enter 仍开文件选择（键盘可达性不回退）。
    fireEvent.keyDown(dropzone, { key: 'Enter' });
    expect(clickSpy).toHaveBeenCalledTimes(1);
    clickSpy.mockRestore();
  });
});

describe('WP-6 统一库页面外壳与 Master-Detail 右栏（PanelShell + Fluent TabList + DetailPane）', () => {
  it('PanelHeader 计数与主导入按钮 + Fluent TabList 单行工具栏 + 右侧 DetailPane 与左列列表并存', async () => {
    seedState({ materialsList: [summaryFixture()] });
    const { container } = render(<MaterialsPage />);
    expect(container.querySelector('.closure-panel.materials-page--shell')).not.toBeNull();
    expect(
      container.querySelector('.closure-panel__header [data-materials-import-btn="true"]'),
    ).not.toBeNull();
    expect(container.querySelector('.closure-panel__count')?.textContent).toBe('1');
    expect(container.querySelector('.closure-panel__toolbar .fui-TabList')).not.toBeNull();

    // 打开出处编辑 → 右侧 DetailPane 挂载，同时左列材料列表保持可见（不再拆断表格行或挤走列表）。
    fireEvent.click(getRowMenuItem('materials.action.editProvenance'));
    await waitFor(() => {
      expect(
        container.querySelector('[data-materials-detail-pane="mat-aaaaaaaaaaaa"]'),
      ).not.toBeNull();
      expect(
        container.querySelector('.closure-detail-pane [data-material-form="mat-aaaaaaaaaaaa"]'),
      ).not.toBeNull();
    });
    expect(container.querySelector('[data-material-id="mat-aaaaaaaaaaaa"]')).not.toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'materials.detail.close' }));
    await waitFor(() => {
      expect(container.querySelector('[data-materials-detail-pane]')).toBeNull();
    });
  });
});

describe('转入全局库菜单与沙盒/状态反馈', () => {
  it('仅项目材料显示转入全局库；确认后调用 promoteMaterialToGlobal 并提示成功或未初始化', async () => {
    const promoteSpy = vi.fn(async () => ({
      ok: true,
      oldMaterialId: 'mat-aaaaaaaaaaaa',
      newMaterialId: 'mat-bbbbbbbbbbbb',
      newMaterialRef: 'global:mat-bbbbbbbbbbbb',
      migratedDeconJobs: 1,
      migratedCraftRefs: 2,
    }));
    const refreshSpy = vi.fn(async () => []);
    (window as any).closureDesktop.assets.promoteMaterialToGlobal = promoteSpy;
    (window as any).closureDesktop.assets.listMaterials = refreshSpy;

    seedState({ materialsList: [summaryFixture({ scope: 'project' })] });
    const { unmount } = render(<MaterialsPage />);
    fireEvent.click(getRowMenuItem('materials.promoteGlobal.action'));
    await waitFor(() => expect(useConfirmStore.getState().confirmOpen).toBe(true));
    act(() => useConfirmStore.getState().resolveConfirm(true));
    await waitFor(() => {
      expect(promoteSpy).toHaveBeenCalledWith({
        materialId: 'mat-aaaaaaaaaaaa',
        projectPath: '/proj-1',
        projectId: '00001',
      });
      expect(
        useToastStore
          .getState()
          .toasts.some((toast) => toast.message === 'materials.promoteGlobal.succeeded'),
      ).toBe(true);
    });
    unmount();

    promoteSpy.mockResolvedValueOnce({
      ok: false,
      error: 'global-library-uninitialized',
      message: 'not ready',
    } as any);
    seedState({ materialsList: [summaryFixture({ scope: 'project' })] });
    const second = render(<MaterialsPage />);
    fireEvent.click(getRowMenuItem('materials.promoteGlobal.action'));
    await waitFor(() => expect(useConfirmStore.getState().confirmOpen).toBe(true));
    act(() => useConfirmStore.getState().resolveConfirm(true));
    await waitFor(() => {
      expect(
        useToastStore
          .getState()
          .toasts.some((toast) => toast.message === 'materials.promoteGlobal.libraryUninitialized'),
      ).toBe(true);
    });
    second.unmount();

    promoteSpy.mockResolvedValueOnce({
      ok: false,
      error: 'pipeline-inflight',
      message: 'busy',
    } as any);
    seedState({ materialsList: [summaryFixture({ scope: 'project' })] });
    const third = render(<MaterialsPage />);
    fireEvent.click(getRowMenuItem('materials.promoteGlobal.action'));
    await waitFor(() => expect(useConfirmStore.getState().confirmOpen).toBe(true));
    act(() => useConfirmStore.getState().resolveConfirm(true));
    await waitFor(() => {
      expect(
        useToastStore
          .getState()
          .toasts.some((toast) => toast.message === 'materials.promoteGlobal.pipelineInflight'),
      ).toBe(true);
    });
    third.unmount();
  });

  it('全局库材料隐藏转入全局库；00000 沙盒禁用转入全局库', () => {
    seedState({
      materialsScope: 'global',
      materialsListLoadedFor: 'global',
      materialsList: [summaryFixture({ scope: 'global', projectId: null })],
    });
    const globalView = render(<MaterialsPage />);
    openMoreMenu(0);
    expect(screen.queryByRole('menuitem', { name: 'materials.promoteGlobal.action' })).toBeNull();
    globalView.unmount();

    useAppStore.setState({
      currentProject: { projectId: '00000', name: 'Sandbox', path: '/sandbox', type: 'novel' },
      resolvedLocale: 'zh-CN',
      agentPanelOpen: false,
      mainView: 'page',
      activePage: 'materials',
    } as any);
    useMaterialsStore.setState({
      materialsScope: 'project',
      materialsListLoadedFor: 'project:00000',
      materialsList: [summaryFixture({ scope: 'project', projectId: '00000' })],
      materialsListLoading: false,
      materialsListError: null,
    });
    render(<MaterialsPage />);
    expect(getRowMenuItem('materials.promoteGlobal.action')).toHaveAttribute(
      'aria-disabled',
      'true',
    );
  });
});
