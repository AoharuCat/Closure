import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IndexStatus, SdkNwmSettingsStatus } from '@closure/shared-contracts';
import { embeddingStatus } from './localEmbeddingFixtures';
import { KbIndexSettingsPage } from '../src/features/kb-index/KbIndexSettingsPage';
import { useAppStore } from '../src/shared/store/appStore';
import { translate } from '../src/shared/i18n/useI18n';

const tFake = (key: string) => key;
const tZh = (key: string, vars?: Record<string, string | number>) => translate('zh-CN', key, vars);

const SAMPLE_STATUS: IndexStatus = {
  embeddingConfiguredModelId: 'embed-m',
  craft: { count: 7, pending: 1, model: 'craft-m', degraded: false },
  story: {
    projectId: '00001',
    projectAssets: 3,
    assetCards: 4,
    settingMd: 2,
    chapterChunks: 5,
    chapterSummaries: 2,
    pending: 2,
    model: 'embed-m',
    degraded: false,
  },
};

describe('KbIndexSettingsPage', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  beforeEach(() => {
    (globalThis.window as any) = globalThis.window ?? {};
    (window as any).closureDesktop = {
      chapter: { getIndexStatus: vi.fn(async () => SAMPLE_STATUS), rebuildStoryIndex: vi.fn() },
      craft: { rebuildCraftKb: vi.fn() },
    };
  });

  it('renders craft + story sections with counts and fetches status on mount', async () => {
    const fetchIndexStatus = vi.fn(async () => {
      useAppStore.setState({ indexStatus: SAMPLE_STATUS } as any);
    });
    useAppStore.setState({
      indexStatus: SAMPLE_STATUS,
      indexLoading: false,
      indexRebuilding: null,
      fetchIndexStatus,
      rebuildCraftIndex: vi.fn(),
      rebuildStoryIndex: vi.fn(),
      currentProject: { projectId: '00001' },
    } as any);

    render(<KbIndexSettingsPage t={tFake} />);

    expect(screen.getByText('kbIndex.craftTitle')).toBeTruthy();
    expect(screen.getByText('kbIndex.storyTitle')).toBeTruthy();
    expect(screen.getByText('kbIndex.projectAssets')).toBeTruthy();
    expect(screen.getByText('kbIndex.assetCards')).toBeTruthy();
    expect(screen.getByText('kbIndex.settingMd')).toBeTruthy();
    await waitFor(() => expect(fetchIndexStatus).toHaveBeenCalled());
  });

  it('shows the no-project hint when no project is open', () => {
    useAppStore.setState({
      indexStatus: null,
      indexLoading: false,
      indexRebuilding: null,
      fetchIndexStatus: vi.fn(async () => undefined),
      rebuildCraftIndex: vi.fn(),
      rebuildStoryIndex: vi.fn(),
      currentProject: null,
    } as any);

    render(<KbIndexSettingsPage t={tFake} />);
    expect(screen.getByText('kbIndex.noProjectHint')).toBeTruthy();
  });

  it('向量模型格：model 空且 pending>0 显示待补向量而非未配置', () => {
    const status: IndexStatus = {
      embeddingConfiguredModelId: 'embed-m',
      craft: { count: 7, pending: 0, model: 'craft-m', degraded: false },
      story: {
        projectId: '00001',
        projectAssets: 3,
        assetCards: 4,
        settingMd: 2,
        chapterChunks: 5,
        chapterSummaries: 2,
        pending: 6,
        model: null,
        degraded: true,
      },
    };
    useAppStore.setState({
      indexStatus: status,
      indexLoading: false,
      indexRebuilding: null,
      fetchIndexStatus: vi.fn(async () => undefined),
      rebuildCraftIndex: vi.fn(),
      rebuildStoryIndex: vi.fn(),
      currentProject: { projectId: '00001' },
    } as any);

    render(<KbIndexSettingsPage t={tFake} />);
    expect(screen.getByText('kbIndex.modelPending')).toBeTruthy();
    expect(screen.queryByText('kbIndex.modelNone')).toBeNull();
    expect(screen.getByText('craft-m')).toBeTruthy();
  });

  it('当前作品尚未建索引（0 片段）且本地内置 EmbeddingGemma 2 就绪时，干净展示「EmbeddingGemma 2」且无多余括号后缀', () => {
    const status: IndexStatus = {
      embeddingConfiguredModelId: 'onnx-community/embeddinggemma-2-ONNX',
      craft: { count: 0, pending: 0, model: null, degraded: false },
      story: {
        projectId: '00001',
        projectAssets: 0,
        assetCards: 0,
        settingMd: 0,
        chapterChunks: 0,
        chapterSummaries: 0,
        pending: 0,
        model: null,
        degraded: false,
      },
    };
    useAppStore.setState({
      currentProject: { projectId: '00001' },
    } as any);
    useAppStore.setState({
      indexStatus: status,
      localEmbeddingStatus: embeddingStatus({
        backend: 'local',
        activeBackend: 'local',
        runtime: { phase: 'ready', errorCode: null },
        vectorAdmission: true,
      }),
      indexLoading: false,
      indexRebuilding: null,
      fetchIndexStatus: vi.fn(async () => undefined),
      rebuildCraftIndex: vi.fn(),
      rebuildStoryIndex: vi.fn(),
    } as any);

    render(<KbIndexSettingsPage t={tZh} />);
    expect(screen.getByText('EmbeddingGemma 2')).toBeTruthy();
    expect(screen.queryByText(/待首次建索引/)).toBeNull();
    useAppStore.setState({ localEmbeddingStatus: null } as any);
  });

  it('story degraded → 显示降级横幅（标题/明细/指引），craft 非降级不显示', () => {
    const status: IndexStatus = {
      embeddingConfiguredModelId: 'embed-new',
      craft: { count: 7, pending: 0, model: 'embed-new', degraded: false },
      story: {
        projectId: '00001',
        projectAssets: 3,
        assetCards: 4,
        settingMd: 2,
        chapterChunks: 5,
        chapterSummaries: 2,
        pending: 4,
        model: 'embed-old',
        degraded: true,
        storedModels: ['embed-old'],
      },
    };
    useAppStore.setState({
      indexStatus: status,
      indexLoading: false,
      indexRebuilding: null,
      fetchIndexStatus: vi.fn(async () => undefined),
      rebuildCraftIndex: vi.fn(),
      rebuildStoryIndex: vi.fn(),
      currentProject: { projectId: '00001' },
    } as any);

    render(<KbIndexSettingsPage t={tFake} />);
    expect(screen.getByText('kbIndex.degradedTitle')).toBeTruthy();
    expect(screen.getByText('kbIndex.degradedModel')).toBeTruthy();
    expect(screen.getByText('kbIndex.degradedPending')).toBeTruthy();
    expect(screen.getByText('kbIndex.degradedAction')).toBeTruthy();
    const banners = screen.getAllByText('kbIndex.degradedTitle');
    expect(banners).toHaveLength(1);
  });

  it('degraded 但该段重建进行中 → 横幅不显示（计数实时下降期不闪）', () => {
    const status: IndexStatus = {
      embeddingConfiguredModelId: 'embed-m',
      craft: { count: 0, pending: 0, model: null, degraded: false },
      story: {
        projectId: '00001',
        projectAssets: 3,
        assetCards: 4,
        settingMd: 2,
        chapterChunks: 5,
        chapterSummaries: 2,
        pending: 4,
        model: null,
        degraded: true,
      },
    };
    useAppStore.setState({
      indexStatus: status,
      indexLoading: false,
      indexRebuilding: 'story',
      fetchIndexStatus: vi.fn(async () => undefined),
      rebuildCraftIndex: vi.fn(),
      rebuildStoryIndex: vi.fn(),
      currentProject: { projectId: '00001' },
    } as any);

    render(<KbIndexSettingsPage t={tFake} />);
    expect(screen.queryByText('kbIndex.degradedTitle')).toBeNull();
  });

  it('未配置模型时 degraded=false → 无横幅（pending 是预期 FTS-only 态，非降级）', () => {
    const status: IndexStatus = {
      embeddingConfiguredModelId: null,
      craft: { count: 0, pending: 0, model: null, degraded: false },
      story: {
        projectId: '00001',
        projectAssets: 3,
        assetCards: 4,
        settingMd: 2,
        chapterChunks: 5,
        chapterSummaries: 2,
        pending: 9,
        model: null,
        degraded: false,
      },
    };
    useAppStore.setState({
      indexStatus: status,
      indexLoading: false,
      indexRebuilding: null,
      fetchIndexStatus: vi.fn(async () => undefined),
      rebuildCraftIndex: vi.fn(),
      rebuildStoryIndex: vi.fn(),
      currentProject: { projectId: '00001' },
    } as any);

    render(<KbIndexSettingsPage t={tFake} />);
    expect(screen.queryByText('kbIndex.degradedTitle')).toBeNull();
  });

  it('CR-T2-006: 混合存量（多模型、零 pending）→ degradedMixed 行，非 degradedModel 单模型行', () => {
    const status: IndexStatus = {
      embeddingConfiguredModelId: 'embed-new',
      craft: { count: 0, pending: 0, model: null, degraded: false, storedModels: [] },
      story: {
        projectId: '00001',
        projectAssets: 3,
        assetCards: 4,
        settingMd: 2,
        chapterChunks: 5,
        chapterSummaries: 2,
        pending: 0,
        model: 'embed-new',
        degraded: true,
        storedModels: ['embed-new', 'embed-old'],
      },
    };
    useAppStore.setState({
      indexStatus: status,
      indexLoading: false,
      indexRebuilding: null,
      fetchIndexStatus: vi.fn(async () => undefined),
      rebuildCraftIndex: vi.fn(),
      rebuildStoryIndex: vi.fn(),
      currentProject: { projectId: '00001' },
    } as any);

    render(<KbIndexSettingsPage t={tFake} />);
    expect(screen.getByText('kbIndex.degradedTitle')).toBeTruthy();
    expect(screen.getByText('kbIndex.degradedMixed')).toBeTruthy();
    expect(screen.queryByText('kbIndex.degradedModel')).toBeNull();
    expect(screen.queryByText('kbIndex.degradedPending')).toBeNull();
  });

  it('CR-T2-014: sweepInflight（indexRebuilding=null）→ 横幅不显示 + 两段按钮呈重建中', () => {
    const status: IndexStatus = {
      embeddingConfiguredModelId: 'embed-m',
      sweepInflight: true,
      craft: { count: 0, pending: 3, model: null, degraded: true, storedModels: [] },
      story: {
        projectId: '00001',
        projectAssets: 3,
        assetCards: 4,
        settingMd: 2,
        chapterChunks: 5,
        chapterSummaries: 2,
        pending: 4,
        model: null,
        degraded: true,
        storedModels: [],
      },
    };
    useAppStore.setState({
      indexStatus: status,
      indexLoading: false,
      indexRebuilding: null,
      fetchIndexStatus: vi.fn(async () => undefined),
      rebuildCraftIndex: vi.fn(),
      rebuildStoryIndex: vi.fn(),
      currentProject: { projectId: '00001' },
    } as any);

    render(<KbIndexSettingsPage t={tFake} />);
    expect(screen.queryByText('kbIndex.degradedTitle')).toBeNull();
    expect(screen.getAllByText('kbIndex.rebuilding')).toHaveLength(2);
    expect(screen.queryByText('kbIndex.rebuildStory')).toBeNull();
    expect(screen.queryByText('kbIndex.rebuildCraft')).toBeNull();
    expect(document.querySelector('[data-kb-rebuilding-banner="true"]')?.textContent).toContain(
      'kbIndex.errorSweepInProgress',
    );
    expect(document.querySelector('[data-kb-rebuilding-banner="true"]')?.textContent).toContain(
      'kbIndex.pendingHint',
    );
  });

  it('重建轮询防重叠：前一次 fetchIndexStatus 未完成时，下一次 2s tick 不堆积并发 IPC', async () => {
    vi.useFakeTimers();
    try {
      let resolvePending!: () => void;
      let calls = 0;
      const fetchIndexStatus = vi.fn(() => {
        calls += 1;
        if (calls === 2) {
          return new Promise<void>((resolve) => {
            resolvePending = resolve;
          });
        }
        return Promise.resolve();
      });
      useAppStore.setState({
        indexStatus: { ...SAMPLE_STATUS, sweepInflight: true },
        indexLoading: false,
        indexRebuilding: null,
        fetchIndexStatus,
        rebuildCraftIndex: vi.fn(),
        rebuildStoryIndex: vi.fn(),
        currentProject: { projectId: '00001' },
      } as any);

      render(<KbIndexSettingsPage t={tFake} />);
      await act(async () => {});
      expect(calls).toBe(1);

      // 1st poll starts and stays in-flight.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });
      expect(calls).toBe(2);

      // While 1st poll is still in-flight, 2 more intervals must NOT stack overlapping calls.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4000);
      });
      expect(calls).toBe(2);

      // Once in-flight poll resolves, the next 2s tick fires normally.
      await act(async () => {
        resolvePending();
        await Promise.resolve();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });
      expect(calls).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('重建进行中每 2s 轮询状态，rebuilding 归 null 停表', async () => {
    vi.useFakeTimers();
    try {
      const fetchIndexStatus = vi.fn(async () => undefined);
      useAppStore.setState({
        indexStatus: SAMPLE_STATUS,
        indexLoading: false,
        indexRebuilding: 'story',
        fetchIndexStatus,
        rebuildCraftIndex: vi.fn(),
        rebuildStoryIndex: vi.fn(),
        currentProject: { projectId: '00001' },
      } as any);

      render(<KbIndexSettingsPage t={tFake} />);
      await act(async () => {});
      const afterMount = fetchIndexStatus.mock.calls.length;
      expect(afterMount).toBeGreaterThanOrEqual(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });
      expect(fetchIndexStatus.mock.calls.length).toBeGreaterThanOrEqual(afterMount + 2);

      act(() => {
        useAppStore.setState({ indexRebuilding: null } as any);
      });
      const stopped = fetchIndexStatus.mock.calls.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6000);
      });
      expect(fetchIndexStatus.mock.calls.length).toBe(stopped);
    } finally {
      vi.useRealTimers();
    }
  });

  it('fires rebuild actions when the rebuild buttons are clicked', async () => {
    const rebuildCraftIndex = vi.fn().mockResolvedValue(undefined);
    const rebuildStoryIndex = vi.fn().mockResolvedValue(undefined);
    useAppStore.setState({
      indexStatus: SAMPLE_STATUS,
      indexLoading: false,
      indexRebuilding: null,
      fetchIndexStatus: vi.fn(async () => undefined),
      rebuildCraftIndex,
      rebuildStoryIndex,
      currentProject: { projectId: '00001' },
    } as any);

    render(<KbIndexSettingsPage t={tFake} />);

    await userEvent.click(screen.getByRole('button', { name: 'kbIndex.rebuildCraft' }));
    expect(rebuildCraftIndex).toHaveBeenCalled();

    await userEvent.click(screen.getByRole('button', { name: 'kbIndex.rebuildStory' }));
    expect(rebuildStoryIndex).toHaveBeenCalled();
  });
});

describe('kbIndex 无向量模型提示的指路文案', () => {
  it.each(['zh-CN', 'en-US'])('%s：errorNoEmbeddingModel 指向「模型分工」', (locale) => {
    const text = translate(locale, 'kbIndex.errorNoEmbeddingModel');
    if (locale === 'zh-CN') {
      expect(text).toContain('模型分工');
      expect(text).not.toContain('模型配置');
    } else {
      expect(text).toContain('Model roles');
    }
  });
});

describe('UI4-A index truth and original entry', () => {
  afterEach(() => cleanup());
  it('missing index status displays unknown rather than zero or configured', () => {
    useAppStore.setState({
      indexStatus: null,
      indexError: null,
      indexLoading: false,
      indexRebuilding: null,
      localEmbeddingStatus: undefined as any,
      fetchIndexStatus: vi.fn(async () => {}),
      currentProject: { projectId: 'a', path: 'C:/works/A', name: 'A', type: 'novel' },
    });
    render(<KbIndexSettingsPage t={tFake} />);
    expect(screen.getAllByText('embeddingSettings.unknown')).toHaveLength(7);
    expect(screen.queryByText('0')).toBeNull();
    expect(screen.queryByText('kbIndex.modelNone')).toBeNull();
    expect(screen.getByText('embeddingSettings.indexSeparate')).toBeTruthy();
  });

  it('refreshes when the open page switches project and crossnavigates to Models', async () => {
    const fetch = vi.fn(async () => {});
    const open = vi.fn();
    useAppStore.setState({
      indexStatus: null,
      indexError: null,
      indexLoading: false,
      indexRebuilding: null,
      fetchIndexStatus: fetch,
      currentProject: { projectId: 'a', path: 'C:/works/A', name: 'A', type: 'novel' },
    });
    render(<KbIndexSettingsPage t={tFake} onOpenModels={open} />);
    await waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    act(() => {
      useAppStore.setState({
        currentProject: { projectId: 'b', path: 'C:/works/B', name: 'B', type: 'novel' },
      });
    });
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    await userEvent.click(screen.getByRole('button', { name: 'embeddingSettings.openModels' }));
    expect(open).toHaveBeenCalledOnce();
  });
});

it('shows target failure independently from the original indexed model', () => {
  useAppStore.setState({ currentProject: null });
  useAppStore.setState({
    indexStatus: SAMPLE_STATUS,
    indexError: null,
    indexLoading: false,
    indexRebuilding: null,
    localEmbeddingStatus: embeddingStatus({
      backend: 'local',
      activeBackend: 'remote',
      activeSelectionRevision: 'old-selection',
      activation: { phase: 'failed', errorCode: 'target-failed' },
    }),
    fetchIndexStatus: vi.fn(async () => {}),
  });
  const view = render(<KbIndexSettingsPage t={tFake} />);
  expect(screen.getByText('embeddingSettings.activationPhase.failed')).toBeTruthy();
  expect(screen.getByText('craft-m')).toBeTruthy();
  expect(screen.queryByText('embeddingSettings.activationPhase.active')).toBeNull();
  view.unmount();
});

describe('Built-in Story World Graph Engine UI (minimal automatic mode, clean model name, zero manual form)', () => {
  afterEach(() => {
    cleanup();
    delete (window as any).closureDesktop;
    useAppStore.setState({ localEmbeddingStatus: null } as any);
  });

  it('stays completely silent without a project: removes status pills, parenthetical suffix, and manual build forms while preserving anchor', async () => {
    const currentStatus: SdkNwmSettingsStatus = {
      schemaVersion: 2,
      revision: 'rev-empty-1',
      enabled: true,
      closing: false,
      projects: [],
    };
    const read = vi.fn(async () => structuredClone(currentStatus));
    const command = vi.fn(async () => ({
      ok: true as const,
      status: structuredClone(currentStatus),
    }));
    const buildIndex = vi.fn();
    const cancelIndex = vi.fn();
    const onChanged = vi.fn(() => () => {});

    (window as any).closureDesktop = {
      localMl: {
        sdkNwmRead: read,
        sdkNwmCommand: command,
        sdkNwmBuildIndex: buildIndex,
        sdkNwmCancelIndex: cancelIndex,
        sdkNwmOnChanged: onChanged,
      },
    };

    useAppStore.setState({
      currentProject: null,
      indexStatus: null,
      localEmbeddingStatus: embeddingStatus({
        backend: 'local',
        activeBackend: 'local',
        runtime: { phase: 'ready', errorCode: null },
        vectorAdmission: true,
      }),
      indexError: null,
      indexLoading: false,
      indexRebuilding: null,
      fetchIndexStatus: vi.fn(async () => {}),
    } as any);

    const { container } = render(<KbIndexSettingsPage t={tZh} />);
    await waitFor(() => expect(read).toHaveBeenCalledOnce());

    // 保留锚点与单张极简自动模式卡片
    expect(container.querySelector('#kb-index-sdk-nwm-section')).not.toBeNull();
    expect(screen.getByText('内置故事世界图谱引擎')).toBeTruthy();
    expect(screen.getByText('自动维护全书世界图谱')).toBeTruthy();
    expect(screen.getByText(/打开作品与写作保存时自动在后台构建并维护全书世界图谱/)).toBeTruthy();
    expect(container.querySelector('[data-sdk-nwm-enabled="true"]')).not.toBeNull();
    const nwmSwitch = container.querySelector('[data-sdk-nwm-toggle-enabled]') as HTMLInputElement;
    expect(nwmSwitch?.checked).toBe(true);
    expect(screen.queryByText('已启用')).toBeNull();

    // 彻底删除红圈 1 状态胶囊、红圈 2 括号后缀与全部手动建图表单
    expect(container.querySelector('.kb-index-status-pills')).toBeNull();
    expect(container.querySelector('[data-sdk-nwm-phase]')).toBeNull();
    expect(container.querySelector('[data-sdk-nwm-index-state]')).toBeNull();
    expect(screen.queryByText('请先打开作品')).toBeNull();
    expect(screen.queryByText('待首次建图')).toBeNull();
    expect(container.querySelector('[data-sdk-nwm-embedding]')?.textContent).toBe(
      'EmbeddingGemma 2',
    );
    expect(screen.queryByText(/待首次建索引|本地内置已就绪/)).toBeNull();
    expect(container.querySelector('.kb-index-coverage-meter')).toBeNull();
    expect(container.querySelector('[data-sdk-nwm-scope-builder]')).toBeNull();
    expect(container.querySelector('[data-sdk-nwm-h-boundary]')).toBeNull();
    expect(container.querySelector('[data-sdk-nwm-pov]')).toBeNull();
    expect(container.querySelector('[data-sdk-nwm-t-mode]')).toBeNull();
    expect(screen.queryByText(/一键全书建图|按章节 \/ 角色视角构建|立即构建故事图谱/)).toBeNull();

    // 未打开作品时彻底静音：不渲染底部统计或重建按钮
    expect(container.querySelector('[data-story-graph-project-footer]')).toBeNull();
    expect(container.querySelector('[data-sdk-nwm-build-index]')).toBeNull();
  });

  it('shows clean model name, automatic status, subtle whole-book rebuild with cancel/stats, and runtime retry when project is open', async () => {
    let currentStatus: SdkNwmSettingsStatus = {
      schemaVersion: 2,
      revision: 'rev-v2-1',
      enabled: true,
      closing: false,
      projects: [
        {
          projectId: 'proj-alpha',
          phase: 'ready',
          errorCode: null,
          sdkVersion: 'embedded-sqlite-v1',
          connection: 'not-checked',
          index: 'scope-required',
          embedding: {
            modelName: 'onnx-community/embeddinggemma-2-ONNX',
            recipeId: 'embeddinggemma-2-v1',
            dimension: 768,
            selectionRevision: 'emb-rev-1',
          },
          activeGeneration: null,
        },
      ],
    };

    let statusListener: ((next: SdkNwmSettingsStatus) => void) | null = null;
    const read = vi.fn(async () => structuredClone(currentStatus));
    const command = vi.fn(async (cmd: any) => {
      if (cmd.action === 'set-enabled') {
        currentStatus = {
          ...currentStatus,
          revision: 'rev-v2-2',
          enabled: cmd.enabled,
        };
      } else if (cmd.action === 'retry') {
        currentStatus = {
          ...currentStatus,
          projects: [
            {
              ...currentStatus.projects[0]!,
              phase: 'ready',
              errorCode: null,
            },
          ],
        };
      }
      return { ok: true as const, status: structuredClone(currentStatus) };
    });

    let resolveBuildIndex: ((res: any) => void) | null = null;
    const buildIndex = vi.fn(
      () =>
        new Promise<any>((resolve) => {
          resolveBuildIndex = resolve;
        }),
    );
    const cancelIndex = vi.fn(async () => ({ cancelled: true }));
    const onChanged = vi.fn((cb: (next: SdkNwmSettingsStatus) => void) => {
      statusListener = cb;
      return () => {
        statusListener = null;
      };
    });

    (window as any).closureDesktop = {
      localMl: {
        sdkNwmRead: read,
        sdkNwmCommand: command,
        sdkNwmBuildIndex: buildIndex,
        sdkNwmCancelIndex: cancelIndex,
        sdkNwmOnChanged: onChanged,
      },
    };

    useAppStore.setState({
      currentProject: {
        projectId: 'proj-alpha',
        path: 'C:/works/Alpha',
        name: 'Alpha',
        type: 'novel',
      },
      indexStatus: {
        embeddingConfiguredModelId: 'onnx-community/embeddinggemma-2-ONNX',
        craft: { count: 0, pending: 0, model: null, degraded: false },
        story: {
          projectId: 'proj-alpha',
          projectAssets: 0,
          assetCards: 0,
          settingMd: 0,
          chapterChunks: 0,
          chapterSummaries: 0,
          pending: 0,
          model: null,
          degraded: false,
        },
      },
      localEmbeddingStatus: embeddingStatus({
        backend: 'local',
        activeBackend: 'local',
        runtime: { phase: 'ready', errorCode: null },
        vectorAdmission: true,
      }),
      indexError: null,
      indexLoading: false,
      indexRebuilding: null,
      fetchIndexStatus: vi.fn(async () => {}),
    } as any);

    const { container } = render(<KbIndexSettingsPage t={tZh} />);
    await waitFor(() => expect(read).toHaveBeenCalledOnce());

    // 1. 干净模型名、无状态胶囊与手动表单
    expect(container.querySelector('[data-sdk-nwm-embedding]')?.textContent).toBe(
      'EmbeddingGemma 2',
    );
    expect(container.querySelector('.kb-index-status-pills')).toBeNull();
    expect(container.querySelector('[data-sdk-nwm-scope-builder]')).toBeNull();
    expect(container.querySelector('[data-story-graph-auto-idle]')?.textContent).toBe(
      '后台自动维护中',
    );

    // 2. 点击低调次级排障按钮「重新构建」固定走全书自动构建，无需任何下拉选择
    const rebuildBtn = container.querySelector('[data-sdk-nwm-build-index]') as HTMLButtonElement;
    expect(rebuildBtn).not.toBeNull();
    expect(rebuildBtn.textContent).toContain('重新构建');
    expect(rebuildBtn.querySelector('svg')).not.toBeNull();

    await userEvent.click(rebuildBtn);
    expect(buildIndex).toHaveBeenCalledTimes(1);
    const sentIndexReq = buildIndex.mock.calls[0]![0];
    expect(sentIndexReq).toMatchObject({
      projectId: 'proj-alpha',
      selection: {
        version: 1,
        hBoundary: 'whole-book-author-plan',
        pov: 'author',
      },
    });
    expect(sentIndexReq.targetEpisodeId).toBeUndefined();
    expect(container.querySelector('[data-story-graph-syncing]')?.textContent).toBe(
      '正在后台同步故事图谱…',
    );

    // 3. 取消请求送达后等待 buildIndex Promise 落定
    await userEvent.click(
      container.querySelector('[data-sdk-nwm-cancel-index]') as HTMLButtonElement,
    );
    expect(cancelIndex).toHaveBeenCalledWith({
      projectId: 'proj-alpha',
      actionId: sentIndexReq.actionId,
    });
    expect(container.querySelector('[data-sdk-nwm-cancel-status="requested"]')).not.toBeNull();

    // 4. 落定成功后展示单行轻量图谱统计（节点数/关系数）
    currentStatus = {
      ...currentStatus,
      projects: [
        {
          ...currentStatus.projects[0]!,
          index: 'indexed',
          activeGeneration: {
            generationId: 'gen-ok',
            scopeKey: 'scope-ok',
            viewKey: 'view-ok',
            counts: { chunks: 12, entities: 5, relations: 7 },
            nodeCount: 17,
            edgeCount: 15,
          },
        },
      ],
    };
    await act(async () => {
      resolveBuildIndex?.({
        ok: true,
        generationId: 'gen-ok',
        scopeKey: 'scope-ok',
        viewKey: 'view-ok',
        counts: { chunks: 12, entities: 5, relations: 7 },
      });
    });

    await waitFor(() =>
      expect(
        container
          .querySelector('[data-story-graph-node-count]')
          ?.getAttribute('data-story-graph-node-count'),
      ).toBe('17'),
    );
    const statsHost = container.querySelector('[data-story-graph-node-count="17"]') as HTMLElement;
    expect(statsHost.getAttribute('data-story-graph-edge-count')).toBe('15');
    const statsInfoBtn = container.querySelector(
      '.story-graph-status .fui-InfoLabel__infoButton',
    ) as HTMLButtonElement;
    expect(statsInfoBtn).not.toBeNull();
    await userEvent.click(statsInfoBtn);
    const statsEl = await waitFor(() => {
      const el = document.querySelector('[data-sdk-nwm-result-counts]');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(statsEl.getAttribute('data-story-graph-edge-count')).toBe('15');
    expect(statsEl.textContent).toContain('当前图谱：17 个节点 · 15 条关系');

    // 5. 运行出错时保留错误提示与重试按钮
    act(() => {
      currentStatus = {
        ...currentStatus,
        projects: [
          {
            ...currentStatus.projects[0]!,
            phase: 'failed',
            errorCode: 'runtime-failed',
          },
        ],
      };
      statusListener?.(structuredClone(currentStatus));
    });
    expect(container.querySelector('[data-sdk-nwm-project-error="runtime-failed"]')).not.toBeNull();
    const retryBtn = container.querySelector('[data-sdk-nwm-action="retry"]') as HTMLButtonElement;
    expect(retryBtn).not.toBeNull();
    await userEvent.click(retryBtn);
    expect(command).toHaveBeenCalledWith({ action: 'retry', projectId: 'proj-alpha' });
    await waitFor(() => expect(container.querySelector('[data-sdk-nwm-project-error]')).toBeNull());
  });

  it('WP-9: places refreshIndex button inside SettingsPageHeader actions alongside openModels', async () => {
    const fetchIndexStatus = vi.fn(async () => undefined);
    const onOpenModels = vi.fn();
    useAppStore.setState({
      indexStatus: SAMPLE_STATUS,
      indexLoading: false,
      indexRebuilding: null,
      fetchIndexStatus,
      rebuildCraftIndex: vi.fn(),
      rebuildStoryIndex: vi.fn(),
      currentProject: { projectId: '00001' },
    } as any);

    const { container } = render(<KbIndexSettingsPage t={tFake} onOpenModels={onOpenModels} />);
    const headerActions = container.querySelector(
      '.closure-settings-page-header__actions',
    ) as HTMLElement;
    expect(headerActions).not.toBeNull();

    const refreshBtn = screen.getByRole('button', { name: 'embeddingSettings.refreshIndex' });
    const openModelsBtn = screen.getByRole('button', { name: 'embeddingSettings.openModels' });
    expect(headerActions.contains(refreshBtn)).toBe(true);
    expect(headerActions.contains(openModelsBtn)).toBe(true);

    fetchIndexStatus.mockClear();
    await userEvent.click(refreshBtn);
    expect(fetchIndexStatus).toHaveBeenCalledTimes(1);
  });
});
