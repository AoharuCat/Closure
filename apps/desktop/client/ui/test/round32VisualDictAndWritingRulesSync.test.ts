// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BUILTIN_COMMUNITY_DICTIONARY_PACK_CATALOG,
  createDefaultWritingRulesConfig,
  type CommunityDictionaryPackDescriptor,
  type PersonalCodexSourceSummary,
  type WritingRulesConfig,
} from '@closure/shared-contracts';
import type { VisualDictionaryStats } from '../src/shared/api/visualStudioApi';
import { StudioDictionarySettingsPage } from '../src/shared/components/settings/StudioDictionarySettingsPage';
import { ExportDialog } from '../src/shared/components/ExportDialog';
import { PublishBundleWorkspace } from '../src/features/editor/visualAssets/studio/PublishBundleWorkspace';
import {
  clearCachedWritingRules,
  getCachedWritingRules,
  resolveExportWritingRules,
  setCachedWritingRules,
} from '../src/features/writing-rules/writingRulesApi';
import { isWritingRulesPath, useToolEvents } from '../src/shared/hooks/useToolEvents';
import { translate } from '../src/shared/i18n/useI18n';
import { useAppStore, type ProjectMeta } from '../src/shared/store/appStore';
import { useVisualStudioStore } from '../src/shared/store/visualStudioStore';
import { normalizeProjectPathForCompare } from '../src/shared/store/projectRunBusy';
import { runProjectResets } from '../src/shared/store/resetRegistry';
import { useToastStore } from '../src/shared/store/toastStore';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function ToolEventsHarness() {
  useToolEvents();
  return null;
}

const tZh = (key: string, vars?: Record<string, string | number>) => translate('zh-CN', key, vars);

const PROJ_R18: ProjectMeta = {
  projectId: '00501',
  name: 'R18 测试书',
  path: 'C:/Projects/BookR18',
  type: 'novel',
};

const PROJ_ALL_AGES: ProjectMeta = {
  projectId: '00502',
  name: '全龄测试书',
  path: 'C:/Projects/BookAllAges',
  type: 'novel',
};

const PROJ_SANDBOX: ProjectMeta = {
  projectId: '00000',
  name: '示范书',
  path: 'C:/Projects/Sandbox00000',
  type: 'novel',
};

const R18_STATS: VisualDictionaryStats = {
  builtinDbPath: '/db/builtin.sqlite',
  builtinConnected: true,
  tagsGeneral: 52701,
  recipesGeneral: 3960,
  guidesGeneral: 12,
  creditsTotal: 20,
  localProfileConnected: true,
  includeLocalAdultRail: true,
  personalCodexGeneral: 10,
  personalCodexAdultOnly: 77,
  communityDictGeneral: 20,
  communityDictAdultOnly: 33,
};

const ALL_AGES_STATS: VisualDictionaryStats = {
  builtinDbPath: '/db/builtin.sqlite',
  builtinConnected: true,
  tagsGeneral: 52701,
  recipesGeneral: 3960,
  guidesGeneral: 12,
  creditsTotal: 20,
  localProfileConnected: true,
  includeLocalAdultRail: false,
  personalCodexGeneral: 10,
  personalCodexAdultOnly: 0,
  communityDictGeneral: 20,
  communityDictAdultOnly: 0,
};

const R18_CODEX_SOURCES: PersonalCodexSourceSummary[] = [
  {
    sourceId: 'src-r18-secret',
    label: '成人私藏画师词典',
    mode: 'directory',
    rootPaths: ['D:/SecretR18Codex'],
    enabled: true,
    generalEntryCount: 5,
    adultOnlyEntryCount: 77,
    importedAt: '2026-11-27T00:00:00.000Z',
  },
];

const ALL_AGES_CODEX_SOURCES: PersonalCodexSourceSummary[] = [
  {
    sourceId: 'src-general-only',
    label: '公开水彩风景词典',
    mode: 'directory',
    rootPaths: ['D:/PublicWatercolor'],
    enabled: true,
    generalEntryCount: 10,
    adultOnlyEntryCount: 0,
    importedAt: '2026-11-27T00:00:00.000Z',
  },
];

const R18_PACKS: CommunityDictionaryPackDescriptor[] =
  BUILTIN_COMMUNITY_DICTIONARY_PACK_CATALOG.map((p, idx) => ({
    ...p,
    installed: idx === 0,
    installedEntryCount: idx === 0 ? 53 : 0,
  }));

const ALL_AGES_PACKS: CommunityDictionaryPackDescriptor[] =
  BUILTIN_COMMUNITY_DICTIONARY_PACK_CATALOG.map((p) => ({
    ...p,
    installed: false,
    installedEntryCount: 0,
  }));

function makeVisualBridge(overrides: Record<string, unknown> = {}) {
  return {
    dictionaryStats: vi.fn(async () => ALL_AGES_STATS),
    getScopePrefs: vi.fn(async () => ({
      includeLocalAdultRail: false,
      linkSafeVisualBlurShield: false,
      enabledCommunityPackIds: [],
      enabledCodexSourceIds: [],
    })),
    listCommunityPacks: vi.fn(async () => ALL_AGES_PACKS),
    codexListSources: vi.fn(async () => ALL_AGES_CODEX_SOURCES),
    creditsList: vi.fn(async () => []),
    publishToolsStatus: vi.fn(async () => ({
      tools: [],
      autoMosaicsHook: { bundled: false, enabled: false, executablePath: null, extraArgs: [] },
    })),
    onCommunityDictInstallProgress: vi.fn(() => () => {}),
    onToolDownloadProgress: vi.fn(() => () => {}),
    ...overrides,
  };
}

describe('Round 32 (P1C28) — Macro P1-2 前端双轨词典隔离与 Macro P2-1 WritingRules 全链路同步', () => {
  const initialAppState = useAppStore.getState();

  beforeEach(() => {
    vi.clearAllMocks();
    clearCachedWritingRules();
    localStorage.clear();
    document.documentElement.dataset.motion = 'reduced';
    useToastStore.setState({ toasts: [] });
    useAppStore.setState(initialAppState, true);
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
  });

  afterEach(() => {
    cleanup();
    clearCachedWritingRules();
    useAppStore.setState(initialAppState, true);
    delete (window as unknown as { closureDesktop?: unknown }).closureDesktop;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe('Macro P1-2 前端: visualStudioSlice 切项目重置与 refreshVisualProfileResources epoch/seq 守卫', () => {
    it('切项目触发 runProjectResets() 同步清空 visualCodexSources / visualCommunityPacks / visualDictionaryStats，并向 dictionaryStats 透传 projectPath', async () => {
      const bridge = makeVisualBridge({
        dictionaryStats: vi.fn(async () => R18_STATS),
        listCommunityPacks: vi.fn(async () => R18_PACKS),
        codexListSources: vi.fn(async () => R18_CODEX_SOURCES),
      });
      (window as unknown as { closureDesktop?: unknown }).closureDesktop = { visualStudio: bridge };

      useAppStore.setState({ currentProject: { ...PROJ_R18 }, projectOpenEpoch: 1 } as never);
      await useVisualStudioStore.getState().refreshVisualProfileResources();

      expect(bridge.dictionaryStats).toHaveBeenCalledWith({ projectPath: PROJ_R18.path });
      expect(useVisualStudioStore.getState().visualDictionaryStats?.personalCodexAdultOnly).toBe(
        77,
      );
      expect(useVisualStudioStore.getState().visualCodexSources).toHaveLength(1);
      expect(useVisualStudioStore.getState().visualCommunityPacks[0]?.installed).toBe(true);

      // 切换至全龄 / 00000 示范书，runProjectResets 必须立即清空三项敏感状态
      runProjectResets();

      expect(useVisualStudioStore.getState().visualDictionaryStats).toBeNull();
      expect(useVisualStudioStore.getState().visualCodexSources).toEqual([]);
      expect(useVisualStudioStore.getState().visualCommunityPacks).toEqual([]);
      expect(useVisualStudioStore.getState().visualProfileLoading).toBe(false);
      expect(useVisualStudioStore.getState().visualProfileError).toBeNull();
    });

    it('丢弃切项目（runProjectResets / projectOpenEpoch 变更）后晚到的 R18 refreshVisualProfileResources 响应，以及同项目内慢响应', async () => {
      const slowR18Stats = deferred<VisualDictionaryStats>();
      const slowR18Sources = deferred<PersonalCodexSourceSummary[]>();
      const slowR18Packs = deferred<CommunityDictionaryPackDescriptor[]>();

      const bridge = makeVisualBridge({
        dictionaryStats: vi.fn(() => slowR18Stats.promise),
        codexListSources: vi.fn(() => slowR18Sources.promise),
        listCommunityPacks: vi.fn(() => slowR18Packs.promise),
      });
      (window as unknown as { closureDesktop?: unknown }).closureDesktop = { visualStudio: bridge };

      useAppStore.setState({ currentProject: { ...PROJ_R18 }, projectOpenEpoch: 10 } as never);
      const r18Flight = useVisualStudioStore.getState().refreshVisualProfileResources();
      expect(useVisualStudioStore.getState().visualProfileLoading).toBe(true);

      // 切到 00000 示范书
      useAppStore.setState({ currentProject: { ...PROJ_SANDBOX }, projectOpenEpoch: 11 } as never);
      runProjectResets();

      // 旧 R18 响应晚到 -> 必须整包丢弃，不得污染 00000 示范书状态
      slowR18Stats.resolve(R18_STATS);
      slowR18Sources.resolve(R18_CODEX_SOURCES);
      slowR18Packs.resolve(R18_PACKS);
      await r18Flight;

      expect(useVisualStudioStore.getState().visualDictionaryStats).toBeNull();
      expect(useVisualStudioStore.getState().visualCodexSources).toEqual([]);
      expect(useVisualStudioStore.getState().visualCommunityPacks).toEqual([]);

      // 同项目并发两次刷新：第 1 次慢响应不得覆盖第 2 次新响应
      const firstStats = deferred<VisualDictionaryStats>();
      const secondStats = deferred<VisualDictionaryStats>();
      bridge.dictionaryStats = vi
        .fn()
        .mockImplementationOnce(() => firstStats.promise)
        .mockImplementationOnce(() => secondStats.promise);
      bridge.codexListSources = vi.fn(async () => ALL_AGES_CODEX_SOURCES);
      bridge.listCommunityPacks = vi.fn(async () => ALL_AGES_PACKS);

      const flight1 = useVisualStudioStore.getState().refreshVisualProfileResources();
      const flight2 = useVisualStudioStore.getState().refreshVisualProfileResources();

      secondStats.resolve(ALL_AGES_STATS);
      await flight2;
      expect(useVisualStudioStore.getState().visualDictionaryStats?.personalCodexAdultOnly).toBe(0);

      firstStats.resolve(R18_STATS);
      await flight1;
      expect(useVisualStudioStore.getState().visualDictionaryStats?.personalCodexAdultOnly).toBe(0);
    });

    it('仅 projectOpenEpoch 递增（同路径重开）时亦丢弃旧 refreshVisualProfileResources 响应', async () => {
      const staleStats = deferred<VisualDictionaryStats>();
      const bridge = makeVisualBridge({
        dictionaryStats: vi.fn(() => staleStats.promise),
        codexListSources: vi.fn(async () => R18_CODEX_SOURCES),
        listCommunityPacks: vi.fn(async () => R18_PACKS),
      });
      (window as unknown as { closureDesktop?: unknown }).closureDesktop = { visualStudio: bridge };

      useAppStore.setState({ currentProject: { ...PROJ_R18 }, projectOpenEpoch: 20 } as never);
      const flight = useVisualStudioStore.getState().refreshVisualProfileResources();

      // 模拟同路径重开递增 projectOpenEpoch（即使尚未显式调用 runProjectResets）
      useAppStore.setState({ projectOpenEpoch: 21 } as never);

      staleStats.resolve(R18_STATS);
      await flight;

      expect(useVisualStudioStore.getState().visualDictionaryStats).toBeNull();
      expect(useVisualStudioStore.getState().visualCodexSources).toEqual([]);
    });
  });

  describe('Macro P1-2 UI: StudioDictionarySettingsPage 项目切换重载与过期响应丢弃', () => {
    it('从 R18 切到全龄项目时立刻清空旧源/统计并重载，丢弃晚到的 R18 响应', async () => {
      const r18LateStats = deferred<VisualDictionaryStats>();
      const allAgesStatsGate = deferred<VisualDictionaryStats>();
      const allAgesSourcesGate = deferred<PersonalCodexSourceSummary[]>();

      const bridge = makeVisualBridge({
        dictionaryStats: vi.fn(async (input?: { projectPath?: string }) => {
          if (input?.projectPath === PROJ_R18.path) return R18_STATS;
          return allAgesStatsGate.promise;
        }),
        codexListSources: vi.fn(async () => {
          const cur = useAppStore.getState().currentProject?.path;
          if (cur === PROJ_R18.path) return R18_CODEX_SOURCES;
          return allAgesSourcesGate.promise;
        }),
        listCommunityPacks: vi.fn(async () => {
          const cur = useAppStore.getState().currentProject?.path;
          return cur === PROJ_R18.path ? R18_PACKS : ALL_AGES_PACKS;
        }),
      });
      (window as unknown as { closureDesktop?: unknown }).closureDesktop = { visualStudio: bridge };

      useAppStore.setState({ currentProject: { ...PROJ_R18 }, projectOpenEpoch: 1 } as never);

      render(
        createElement(
          FluentProvider,
          { theme: webLightTheme },
          createElement(StudioDictionarySettingsPage, { t: tZh }),
        ),
      );

      // 展开内置词典统计折叠卡，确认 R18 初始加载完成：总计含成人条数 10+77=87
      const expander = screen.getByTestId('visual-settings-kb-stats-expander');
      const toggleBtn = expander.querySelector<HTMLButtonElement>('button');
      if (toggleBtn) fireEvent.click(toggleBtn);
      await waitFor(() => {
        expect(screen.getByTestId('visual-settings-kb-stats').textContent).toContain('87');
      });

      // 切到个人词典 Tab 确认 R18 源展示
      fireEvent.click(screen.getByTestId('visual-settings-tab-codex-importer'));
      expect(await screen.findByText('成人私藏画师词典')).toBeInTheDocument();

      // 再手动触发一次留在途中的 R18 慢刷新，随即切到全龄项目
      bridge.dictionaryStats.mockImplementationOnce(() => r18LateStats.promise);
      fireEvent.click(screen.getByTestId('visual-settings-refresh-btn'));

      // 切换到全龄项目：切换瞬间旧 R18 源必须立即清屏（不得残留）
      act(() => {
        useAppStore.setState({
          currentProject: { ...PROJ_ALL_AGES },
          projectOpenEpoch: 2,
        } as never);
      });

      await waitFor(() => {
        expect(screen.queryByText('成人私藏画师词典')).toBeNull();
      });

      // 旧 R18 慢响应晚到 -> 必须丢弃
      await act(async () => {
        r18LateStats.resolve(R18_STATS);
        await Promise.resolve();
      });
      expect(screen.queryByText('成人私藏画师词典')).toBeNull();

      // 全龄项目响应完成 -> 展示全龄源与全龄统计（10+0=10，绝非 87）
      await act(async () => {
        allAgesStatsGate.resolve(ALL_AGES_STATS);
        allAgesSourcesGate.resolve(ALL_AGES_CODEX_SOURCES);
        await Promise.resolve();
      });

      expect(await screen.findByText('公开水彩风景词典')).toBeInTheDocument();
      expect(screen.queryByText('成人私藏画师词典')).toBeNull();

      fireEvent.click(screen.getByTestId('visual-settings-tab-builtin-kb'));
      const refreshedExpander = screen.getByTestId('visual-settings-kb-stats-expander');
      const refreshedToggle = refreshedExpander.querySelector<HTMLButtonElement>('button');
      if (refreshedToggle) fireEvent.click(refreshedToggle);
      await waitFor(() => {
        const statsText = screen.getByTestId('visual-settings-kb-stats').textContent ?? '';
        expect(statsText).not.toContain('87');
        expect(statsText).toContain('10');
      });
    });
  });

  describe('Macro P2-1: writingRulesApi 缓存重置、IPC 优先、epoch 守卫、useToolEvents 失效刷新与 agentSettingsSlice 竞态', () => {
    it('isWritingRulesPath 兼容 / 与 \\、前导斜杠/点斜杠与 Windows 绝对路径，并拒收跨项目或其他目录路径', () => {
      expect(isWritingRulesPath('settings/writing-rules.json', 'C:/Projects/BookA')).toBe(true);
      expect(isWritingRulesPath('settings\\writing-rules.json', 'C:/Projects/BookA')).toBe(true);
      expect(isWritingRulesPath('/settings/writing-rules.json', 'C:/Projects/BookA')).toBe(true);
      expect(isWritingRulesPath('./settings/writing-rules.json', 'C:/Projects/BookA')).toBe(true);
      expect(
        isWritingRulesPath(
          'C:\\Projects\\BookA\\settings\\writing-rules.json',
          'C:/Projects/BookA',
        ),
      ).toBe(true);
      expect(
        isWritingRulesPath('c:/projects/booka/Settings/Writing-Rules.JSON', 'C:\\Projects\\BookA'),
      ).toBe(true);

      expect(
        isWritingRulesPath(
          'C:\\Projects\\BookB\\settings\\writing-rules.json',
          'C:/Projects/BookA',
        ),
      ).toBe(false);
      expect(isWritingRulesPath('chapters/settings/writing-rules.json', 'C:/Projects/BookA')).toBe(
        false,
      );
      expect(isWritingRulesPath('settings/writing-rules.json.bak', 'C:/Projects/BookA')).toBe(
        false,
      );
    });

    it('writingRulesApi 接入 registerProjectReset，且 clearCachedWritingRules(projectPath) 精准清理单项目缓存', () => {
      const r18Rules = createDefaultWritingRulesConfig({
        bookDistributionProfile: 'adult_native_r18',
      });
      const pubRules = createDefaultWritingRulesConfig({
        bookDistributionProfile: 'public_serialized',
      });
      setCachedWritingRules(PROJ_R18.path, r18Rules);
      setCachedWritingRules(PROJ_ALL_AGES.path, pubRules);

      expect(getCachedWritingRules(PROJ_R18.path)?.bookDistributionProfile).toBe(
        'adult_native_r18',
      );
      expect(getCachedWritingRules(PROJ_ALL_AGES.path)?.bookDistributionProfile).toBe(
        'public_serialized',
      );

      // 定向清理仅移除目标项目
      clearCachedWritingRules(PROJ_R18.path);
      expect(getCachedWritingRules(PROJ_R18.path)).toBeNull();
      expect(getCachedWritingRules(PROJ_ALL_AGES.path)?.bookDistributionProfile).toBe(
        'public_serialized',
      );

      // runProjectResets 触发全清
      runProjectResets();
      expect(getCachedWritingRules(PROJ_ALL_AGES.path)).toBeNull();
    });

    it('resolveExportWritingRules 优先读主进程 IPC 刷新过期缓存且不触碰 fs.readFile；IPC 不可用时降级缓存；跨项目/epoch 变更直接丢弃', async () => {
      const staleR18 = createDefaultWritingRulesConfig({
        bookDistributionProfile: 'adult_native_r18',
      });
      const freshPub = createDefaultWritingRulesConfig({
        bookDistributionProfile: 'public_serialized',
      });
      const readFileSpy = vi.fn(async () => JSON.stringify(freshPub));
      const ipcReadSpy = vi.fn(async () => freshPub);

      useAppStore.setState({ currentProject: { ...PROJ_R18 }, projectOpenEpoch: 5 } as never);
      setCachedWritingRules(PROJ_R18.path, staleR18);

      (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
        setting: { loadWritingRules: ipcReadSpy },
        fs: { readFile: readFileSpy },
      };

      const resolved = await resolveExportWritingRules(PROJ_R18.path);
      expect(ipcReadSpy).toHaveBeenCalledTimes(1);
      expect(readFileSpy).not.toHaveBeenCalled();
      expect(resolved?.bookDistributionProfile).toBe('public_serialized');
      expect(getCachedWritingRules(PROJ_R18.path)?.bookDistributionProfile).toBe(
        'public_serialized',
      );
      expect(
        useAppStore.getState().projectWritingRulesByPath[
          normalizeProjectPathForCompare(PROJ_R18.path)
        ]?.bookDistributionProfile,
      ).toBe('public_serialized');

      (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
        fs: { readFile: readFileSpy },
      };
      const fallback = await resolveExportWritingRules(PROJ_R18.path);
      expect(readFileSpy).not.toHaveBeenCalled();
      expect(fallback?.bookDistributionProfile).toBe('public_serialized');

      const slowIpc = deferred<WritingRulesConfig>();
      (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
        setting: { loadWritingRules: vi.fn(() => slowIpc.promise) },
      };
      const pending = resolveExportWritingRules(PROJ_R18.path);
      useAppStore.setState({ currentProject: { ...PROJ_ALL_AGES }, projectOpenEpoch: 6 } as never);
      runProjectResets();

      slowIpc.resolve(staleR18);
      const staleResult = await pending;
      expect(staleResult).toBeNull();
      expect(getCachedWritingRules(PROJ_R18.path)).toBeNull();

      // 4. 在途 resolveExportWritingRules 期间命中单项目 clearCachedWritingRules(projectPath) -> 返回 null 而非回吐过期配置，且不回写缓存/store
      const normR18 = normalizeProjectPathForCompare(PROJ_R18.path);
      useAppStore.setState({
        currentProject: { ...PROJ_R18 },
        projectOpenEpoch: 7,
        projectWritingRulesByPath: {},
      } as never);
      const invalidatedRead1 = deferred<WritingRulesConfig>();
      const freshRead2 = deferred<WritingRulesConfig>();
      (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
        setting: {
          loadWritingRules: vi
            .fn()
            .mockImplementationOnce(() => invalidatedRead1.promise)
            .mockImplementationOnce(() => freshRead2.promise),
        },
      };

      const inFlightExportRead = resolveExportWritingRules(PROJ_R18.path);
      // 外部改动触发单项目定向失效，同时启动新读 #2（尚未返回）
      clearCachedWritingRules(PROJ_R18.path);
      const newerExportRead = resolveExportWritingRules(PROJ_R18.path);

      // 旧读 #1 先返回过期 adult_native_r18 -> 必须返回 null，绝不回落 ?? parsed 或污染缓存/store
      invalidatedRead1.resolve(staleR18);
      const invalidatedResult = await inFlightExportRead;
      expect(invalidatedResult).toBeNull();
      expect(getCachedWritingRules(PROJ_R18.path)).toBeNull();
      expect(useAppStore.getState().projectWritingRulesByPath[normR18]).toBeUndefined();

      // 新读 #2 返回最新 public_serialized -> 正常落地并回刷缓存与 store
      freshRead2.resolve(freshPub);
      const freshResult = await newerExportRead;
      expect(freshResult?.bookDistributionProfile).toBe('public_serialized');
      expect(getCachedWritingRules(PROJ_R18.path)?.bookDistributionProfile).toBe(
        'public_serialized',
      );
      expect(
        useAppStore.getState().projectWritingRulesByPath[normR18]?.bookDistributionProfile,
      ).toBe('public_serialized');
    });

    it('useToolEvents 收到 settings/writing-rules.json（/ 与 \\）的 file:changed 时清空缓存并触发 loadProjectWritingRulesConfig 刷新', async () => {
      let emitToolEvent: ((event: { type: string; [key: string]: unknown }) => void) | null = null;
      const staleR18 = createDefaultWritingRulesConfig({
        bookDistributionProfile: 'adult_native_r18',
      });
      const freshDual = createDefaultWritingRulesConfig({
        bookDistributionProfile: 'dual_track_hybrid',
      });
      const freshPub = createDefaultWritingRulesConfig({
        bookDistributionProfile: 'public_serialized',
      });
      const ipcRead = vi.fn().mockResolvedValueOnce(freshDual).mockResolvedValueOnce(freshPub);

      const normKey = normalizeProjectPathForCompare(PROJ_R18.path);
      useAppStore.setState({
        currentProject: { ...PROJ_R18 },
        projectOpenEpoch: 3,
        projectWritingRulesByPath: { [normKey]: staleR18 },
      } as never);
      setCachedWritingRules(PROJ_R18.path, staleR18);

      (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
        agent: {
          onToolEvent: vi.fn((cb: (event: { type: string; [key: string]: unknown }) => void) => {
            emitToolEvent = cb;
            return vi.fn();
          }),
        },
        setting: { loadWritingRules: ipcRead },
        fs: { wordCount: vi.fn(async () => 0) },
      };

      render(createElement(ToolEventsHarness));

      // Windows 反斜杠路径触发失效并刷新为 dual_track_hybrid
      act(() => {
        emitToolEvent?.({
          type: 'file:changed',
          projectPath: PROJ_R18.path,
          path: 'settings\\writing-rules.json',
        });
      });

      await waitFor(() => {
        expect(
          useAppStore.getState().projectWritingRulesByPath[normKey]?.bookDistributionProfile,
        ).toBe('dual_track_hybrid');
      });
      expect(getCachedWritingRules(PROJ_R18.path)?.bookDistributionProfile).toBe(
        'dual_track_hybrid',
      );

      // POSIX paths 数组格式触发再次刷新为 public_serialized
      act(() => {
        emitToolEvent?.({
          type: 'file:changed',
          projectPath: PROJ_R18.path,
          paths: ['settings/writing-rules.json'],
        });
      });

      await waitFor(() => {
        expect(
          useAppStore.getState().projectWritingRulesByPath[normKey]?.bookDistributionProfile,
        ).toBe('public_serialized');
      });
      expect(getCachedWritingRules(PROJ_R18.path)?.bookDistributionProfile).toBe(
        'public_serialized',
      );

      // 其他项目的 file:changed 必须被忽略
      act(() => {
        emitToolEvent?.({
          type: 'file:changed',
          projectPath: PROJ_ALL_AGES.path,
          path: 'settings/writing-rules.json',
        });
      });
      await Promise.resolve();
      expect(ipcRead).toHaveBeenCalledTimes(2);
    });

    it('agentSettingsSlice.loadProjectWritingRulesConfig 具备 projectOpenEpoch 与单调 seq 守卫，防慢请求覆写新状态', async () => {
      const slowOld = deferred<WritingRulesConfig>();
      const fastNew = deferred<WritingRulesConfig>();
      const staleR18 = createDefaultWritingRulesConfig({
        bookDistributionProfile: 'adult_native_r18',
      });
      const freshPub = createDefaultWritingRulesConfig({
        bookDistributionProfile: 'public_serialized',
      });

      const ipcRead = vi
        .fn()
        .mockImplementationOnce(() => slowOld.promise)
        .mockImplementationOnce(() => fastNew.promise);

      (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
        setting: { loadWritingRules: ipcRead },
      };

      const normA = normalizeProjectPathForCompare(PROJ_R18.path);
      useAppStore.setState({
        currentProject: { ...PROJ_R18 },
        projectOpenEpoch: 7,
        projectWritingRulesByPath: {},
      } as never);

      // 同项目内并发两次加载：req1 先发起挂起（慢请求 R18），req2 后发起并先返回（新值 public）
      const p1 = useAppStore.getState().loadProjectWritingRulesConfig(PROJ_R18.path);
      await vi.waitFor(() => expect(ipcRead).toHaveBeenCalledTimes(1));
      const p2 = useAppStore.getState().loadProjectWritingRulesConfig(PROJ_R18.path);
      await vi.waitFor(() => expect(ipcRead).toHaveBeenCalledTimes(2));

      fastNew.resolve(freshPub);
      await p2;
      expect(useAppStore.getState().projectWritingRulesByPath[normA]?.bookDistributionProfile).toBe(
        'public_serialized',
      );

      slowOld.resolve(staleR18);
      await p1;
      expect(useAppStore.getState().projectWritingRulesByPath[normA]?.bookDistributionProfile).toBe(
        'public_serialized',
      );

      // 跨项目切换（projectOpenEpoch 递增）后旧请求晚到不得写入 projectWritingRulesByPath
      const crossProjectSlow = deferred<WritingRulesConfig>();
      (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
        setting: { loadWritingRules: vi.fn(() => crossProjectSlow.promise) },
      };
      useAppStore.setState({
        currentProject: { ...PROJ_R18 },
        projectOpenEpoch: 8,
        projectWritingRulesByPath: {},
      } as never);
      const staleCrossFlight = useAppStore.getState().loadProjectWritingRulesConfig(PROJ_R18.path);

      useAppStore.setState({
        currentProject: { ...PROJ_ALL_AGES },
        projectOpenEpoch: 9,
      } as never);
      runProjectResets();

      crossProjectSlow.resolve(staleR18);
      await staleCrossFlight;
      expect(useAppStore.getState().projectWritingRulesByPath[normA]).toBeUndefined();
    });

    it('ExportDialog 与 PublishBundleWorkspace 面对过期内存缓存时通过 resolveExportWritingRules 读取主进程最新规则', async () => {
      const staleR18 = createDefaultWritingRulesConfig({
        bookDistributionProfile: 'adult_native_r18',
      });
      const freshDual = createDefaultWritingRulesConfig({
        bookDistributionProfile: 'dual_track_hybrid',
      });
      const ipcRead = vi.fn(async () => freshDual);

      useAppStore.setState({
        currentProject: { ...PROJ_R18 },
        projectOpenEpoch: 12,
        resolvedLocale: 'zh-CN',
        novelChapters: [],
        creativeFields: {},
        visualAssets: [],
        visualProposals: [],
        visualOptionalTools: [],
        projectWritingRulesByPath: {},
      } as never);
      setCachedWritingRules(PROJ_R18.path, staleR18);

      (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
        setting: { loadWritingRules: ipcRead },
        visualStudio: {
          assetsList: vi.fn(async () => ({ assets: [] })),
          exportVisualPreflight: vi.fn(async () => ({
            checkedAtMs: Date.now(),
            readyToExport: true,
            hasCover: false,
            volumeCoverCoverage: { covered: 0, total: 0 },
            chapterIllustrationCount: 0,
            sceneIllustrationCount: 0,
            characterGalleryCount: 0,
            atlasInsertCount: 0,
            redactedHiddenCount: 0,
            estimatedMediaBytes: 0,
            issues: [],
          })),
        },
      };
      // ExportDialog 挂载后应由过期 adult_native_r18 更新为 dual_track_hybrid 护栏
      const { unmount } = render(
        createElement(
          FluentProvider,
          { theme: webLightTheme },
          createElement(ExportDialog, { onClose: vi.fn() }),
        ),
      );
      expect(await screen.findByTestId('export-dual-track-guard')).toBeInTheDocument();
      expect(screen.queryByTestId('export-r18-native-badge')).toBeNull();
      unmount();
      // PublishBundleWorkspace 面对重新注入的过期缓存亦应读取主进程最新 dual_track_hybrid
      setCachedWritingRules(PROJ_R18.path, staleR18);
      render(
        createElement(
          FluentProvider,
          { theme: webLightTheme },
          createElement(PublishBundleWorkspace, {
            projectId: PROJ_R18.projectId!,
            projectPath: PROJ_R18.path,
            t: tZh,
          }),
        ),
      );
      expect(await screen.findByTestId('vs-publish-dual-track-guard')).toBeInTheDocument();
      expect(screen.queryByTestId('vs-publish-r18-native-badge')).toBeNull();
    });
  });
});
