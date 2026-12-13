// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { AgentWelcome } from '../src/features/agent-panel/AgentWelcome';
import { CraftPage } from '../src/features/craft/CraftPage';
import { AtlasWorkspace } from '../src/features/atlas/AtlasWorkspace';
import { presetHubApi } from '../src/shared/api/presetHubApi';
import { loadLocale, translate } from '../src/shared/i18n/useI18n';
import { useAppStore } from '../src/shared/store/appStore';

describe('Wave 9B Batch 2：Windows 路径去重 / 热切语言 / 手艺全部卡一致 / Atlas 卸载静音', () => {
  const initialState = useAppStore.getState();

  beforeEach(() => {
    cleanup();
    useAppStore.setState(initialState, true);
    useAppStore.setState({ resolvedLocale: 'zh-CN' });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('BUG-W9B-P2-03：Windows 盘符大小写与斜杠差异下 recentProjects 自动去重不产生重复卡片', () => {
    const store = useAppStore.getState();
    store.clearRecentProjects();

    store.replaceRecentProjects([
      { path: 'c:\\Users\\Author\\BookA', name: '测试书 A', type: 'novel', projectId: '00002' },
      {
        path: 'C:/Users/Author/BookA/',
        name: '测试书 A（大写盘符）',
        type: 'novel',
        projectId: '00002',
      },
      { path: 'C:\\Users\\Author\\BookB', name: '测试书 B', type: 'novel', projectId: '00003' },
    ]);
    expect(useAppStore.getState().recentProjects).toHaveLength(2);

    store.addRecentProject({
      path: 'C:\\Users\\Author\\BookA',
      name: '测试书 A（最新）',
      type: 'novel',
      projectId: '00002',
    });
    expect(useAppStore.getState().recentProjects).toHaveLength(2);
    expect(useAppStore.getState().recentProjects[0]?.name).toBe('测试书 A（最新）');

    store.removeRecentProject('c:/users/author/booka');
    expect(useAppStore.getState().recentProjects).toHaveLength(1);
    expect(useAppStore.getState().recentProjects[0]?.projectId).toBe('00003');
  });

  it('BUG-W9B-P2-04：AgentWelcome 热切语言不残留旧语言快捷词，且 ja-JP 与全部 10 语完成 Connect model / Import Reference Materials 翻译', async () => {
    const onChip = vi.fn();
    const { container, rerender } = render(
      <ClosureFluentProvider>
        <AgentWelcome
          locale="zh-CN"
          greeting="你好"
          title="开始构思"
          chips={['帮我想个主角', '定一个世界观']}
          onChip={onChip}
        />
      </ClosureFluentProvider>,
    );
    expect(container.querySelectorAll('button.agent-empty-chip')).toHaveLength(2);
    expect(container.textContent).toContain('帮我想个主角');

    // 热切为日语：按钮数量严格为 2，绝不残留上一语种按钮
    rerender(
      <ClosureFluentProvider>
        <AgentWelcome
          locale="ja-JP"
          greeting="こんにちは"
          title="構想を始めましょう"
          chips={['主人公を考えたい', '世界観を決めたい']}
          onChip={onChip}
        />
      </ClosureFluentProvider>,
    );
    const chipsAfterSwitch = Array.from(container.querySelectorAll('button.agent-empty-chip')).map(
      (b) => b.textContent,
    );
    expect(chipsAfterSwitch).toEqual(['主人公を考えたい', '世界観を決めたい']);
    expect(container.textContent).not.toContain('帮我想个主角');

    // ja-JP 与全部非 en-US 语种均不再泄漏英文 Connect model / Import Reference Materials
    for (const loc of [
      'zh-CN',
      'zh-TW',
      'ja-JP',
      'ko-KR',
      'es-ES',
      'fr-FR',
      'de-DE',
      'pt-BR',
      'ru-RU',
    ]) {
      await loadLocale(loc);
      expect(translate(loc, 'enhancedRuntime.capsule.unconfigured')).not.toBe('Connect model');
      expect(translate(loc, 'enhancedRuntime.capsule.tooltipUnconfigured')).not.toContain(
        'No model provider',
      );
      expect(translate(loc, 'craft.queue.importMaterialsCta')).not.toBe(
        'Import Reference Materials',
      );
    }
  });

  it('BUG-W9B-P2-05：手艺页「全部卡」同步展示并计入用户手动新建的手艺卡（user_overlay），不再保存后仍显 0', async () => {
    vi.spyOn(presetHubApi, 'listDocs').mockResolvedValue({
      docs: [
        {
          id: 'custom-hook-1',
          title: '黄金三章开篇钩子',
          craftType: 'qiaoduan',
          ratingScope: 'general',
          source: 'user_overlay',
          hasUserOverlay: true,
          summary: '前三章建立强冲突与读者期待',
          tags: ['开篇', '钩子'],
          genreTags: [],
          relativePath: 'custom-hook-1.md',
        },
        {
          id: 'builtin-guide-1',
          title: '内置官方指南',
          craftType: 'pattern',
          ratingScope: 'general',
          source: 'bundled',
          hasUserOverlay: false,
          summary: '官方内置',
          tags: [],
          genreTags: [],
          relativePath: 'builtin-guide-1.md',
        },
      ],
      totalCount: 2,
      overlayCount: 1,
    });
    vi.spyOn(presetHubApi, 'listSkills').mockResolvedValue({ skills: [], totalCount: 0 });
    vi.spyOn(presetHubApi, 'listPacks').mockResolvedValue({ packs: [], totalCount: 0 });

    useAppStore.setState({
      craftTab: 'all',
      craftCards: [],
      craftCardsLoaded: true,
      craftCardsLoading: false,
      craftCardsError: null,
      loadCraftCards: vi.fn(async () => {}),
      loadCraftTerms: vi.fn(async () => {}),
      loadCraftMergeReviews: vi.fn(async () => {}),
      loadCraftDistillLedgers: vi.fn(async () => {}),
      loadCraftMaterialNames: vi.fn(async () => {}),
    } as never);

    const { container } = render(
      <ClosureFluentProvider>
        <CraftPage />
      </ClosureFluentProvider>,
    );

    await waitFor(() => {
      const manualRow = container.querySelector('[data-craft-manual-card="custom-hook-1"]');
      expect(manualRow).not.toBeNull();
    });
    expect(container.textContent).toContain('黄金三章开篇钩子');
    expect(container.querySelector('[data-craft-empty="all"]')).toBeNull();
  });

  it('BUG-W9B-P2-07：退出项目瞬间 AtlasWorkspace 卸载调 atlas:close 遇 project-unassociated 不刷 console.warn', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const atlasClose = vi.fn(async () => {
      throw new Error('native IPC: project-unassociated');
    });
    const atlasOpen = vi.fn(async () => ({
      session: { projectPath: 'C:/Projects/BookA', atlas: null },
    }));
    (window as unknown as { closureDesktop: Record<string, unknown> }).closureDesktop = {
      atlasOpen,
      atlasClose,
    };

    useAppStore.setState({
      currentProject: {
        path: 'C:/Projects/BookA',
        name: '测试书 A',
        type: 'novel',
        projectId: '00002',
      } as never,
    });

    const { unmount } = render(
      <ClosureFluentProvider>
        <AtlasWorkspace />
      </ClosureFluentProvider>,
    );

    // 模拟切出项目并卸载 AtlasWorkspace
    act(() => {
      useAppStore.setState({ currentProject: null });
    });
    unmount();
    await new Promise((r) => setTimeout(r, 10));

    expect(warnSpy).not.toHaveBeenCalledWith('atlas:close', expect.anything());
  });
});
