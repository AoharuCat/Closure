import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDefaultLeaderPersonaConfig,
  createDefaultWritingRulesConfig,
} from '@closure/shared-contracts';
import { ProjectTree } from '../src/features/project-tree/ProjectTree';
import {
  clearCachedWritingRules,
  setCachedWritingRules,
} from '../src/features/writing-rules/writingRulesApi';
import {
  useChapterAlignedReference,
  type ExtendedNovelChapterMeta,
} from '../src/features/writing/referenceDrawer/useChapterAlignedReference';
import {
  CHAPTER_SETTINGS_CHANGED_EVENT,
  isChapterConsultationModesPath,
  isChapterRuleOverridesPath,
  isLeaderPersonaPath,
  useToolEvents,
} from '../src/shared/hooks/useToolEvents';
import { useAppStore } from '../src/shared/store/appStore';
import { canonicalProjectPath } from '../src/shared/store/canonicalProjectPath';
import { useConfirmStore } from '../src/shared/store/confirmStore';
import { DocumentBufferRegistry } from '../src/shared/store/documentBufferRegistry';
import { readTypedStorage, STORAGE_KEYS, writeTypedStorage } from '../src/shared/store/storage';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';

function ToolEventsHarness() {
  useToolEvents();
  return null;
}

describe('Wave R1: SafeDelete guard, DocumentBufferRegistry Windows keys, WritingRules & ToolEvents sync', () => {
  beforeEach(() => {
    localStorage.clear();
    clearCachedWritingRules();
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
    useAppStore.setState({
      resolvedLocale: 'en-US',
      currentProject: null,
      openFiles: [],
      activeFilePath: null,
      mainView: 'files',
      novelChapters: [],
      creativeFields: {},
      projectWritingRulesByPath: {},
      projectLeaderPersonaByPath: {},
    } as any);
  });

  afterEach(() => {
    cleanup();
    clearCachedWritingRules();
    delete (window as any).closureDesktop;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe('P0-1: ProjectTree chapter context menu hides bare delete and keeps SafeDelete', () => {
    const setupTree = (projectPath = '/book-r1') => {
      const deleteEntry = vi.fn(async () => true);
      const readDirectory = vi.fn(async () => [
        {
          name: 'chapters',
          path: '/chapters',
          isDir: true,
          children: [{ name: 'ch-0001.md', path: '/chapters/ch-0001.md', isDir: false }],
        },
        {
          name: 'materials',
          path: '/materials',
          isDir: true,
          children: [{ name: 'ref.md', path: '/materials/ref.md', isDir: false }],
        },
        {
          name: 'research',
          path: '/research',
          isDir: true,
          children: [{ name: 'note.md', path: '/research/note.md', isDir: false }],
        },
        {
          name: 'settings',
          path: '/settings',
          isDir: true,
          children: [{ name: 'style.md', path: '/settings/style.md', isDir: false }],
        },
      ]);
      (window as any).closureDesktop = {
        fs: { readDirectory, deleteEntry },
        project: { watchProject: vi.fn(), unwatchProject: vi.fn() },
      };
      useAppStore.setState({
        resolvedLocale: 'en-US',
        currentProject: {
          projectId: 'book-r1',
          name: 'Book R1',
          path: projectPath,
          type: 'novel',
        },
        novelChapters: [
          {
            id: 'ch-0001',
            title: 'Chapter 1',
            sortOrder: 0,
            status: 'draft',
            sections: [{ id: 'sec-1', sortOrder: 0, contentFile: 'chapters/ch-0001.md' }],
          },
        ],
      } as any);
      return { deleteEntry, readDirectory };
    };

    it('hides generic bare delete on chapters/ch-0001.md and chapters/ dir, keeping SafeDelete entries', async () => {
      const { deleteEntry } = setupTree('/book-r1');
      render(
        <ClosureFluentProvider>
          <ProjectTree />
        </ClosureFluentProvider>,
      );

      // Expand chapters folder and right-click chapters/ch-0001.md
      const chaptersLabel = await screen.findByText('Chapters');
      fireEvent.click(chaptersLabel);
      const chapterNode = await screen.findByText('ch-0001.md');
      fireEvent.contextMenu(chapterNode);

      expect(screen.queryByRole('menuitem', { name: /^Delete$/i })).toBeNull();
      expect(screen.getByTestId('ctx-safe-delete-chapter')).toBeInTheDocument();
      expect(screen.getByTestId('ctx-rollback-latest-chapter')).toBeInTheDocument();
      expect(deleteEntry).not.toHaveBeenCalled();

      // Right-click chapters directory itself: bare Delete is also hidden
      fireEvent.contextMenu(chaptersLabel);
      expect(screen.queryByRole('menuitem', { name: /^Delete$/i })).toBeNull();
      expect(screen.getByTestId('ctx-rollback-latest-chapter')).toBeInTheDocument();
      expect(screen.getByTestId('ctx-open-trash-drawer')).toBeInTheDocument();
    });

    it('keeps generic delete menu item for non-chapter files (materials/, research/, settings/)', async () => {
      const { deleteEntry } = setupTree('/book-r1');
      render(
        <ClosureFluentProvider>
          <ProjectTree />
        </ClosureFluentProvider>,
      );

      const materialsFolder = await screen.findByText('materials');
      fireEvent.click(materialsFolder);
      const refFile = await screen.findByText('ref.md');
      fireEvent.contextMenu(refFile);

      const deleteMenuItem = screen.getByRole('menuitem', { name: /^Delete$/i });
      expect(deleteMenuItem).toBeInTheDocument();
      expect(screen.queryByTestId('ctx-safe-delete-chapter')).toBeNull();

      fireEvent.click(deleteMenuItem);
      await act(async () => {
        useConfirmStore.getState().resolveConfirm(true);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(deleteEntry).toHaveBeenCalledWith('/book-r1/materials/ref.md');

      const settingsFolder = await screen.findByText('Settings');
      fireEvent.click(settingsFolder);
      const styleFile = await screen.findByText('style.md');
      fireEvent.contextMenu(styleFile);
      expect(screen.getByRole('menuitem', { name: /^Delete$/i })).toBeInTheDocument();
    });

    it('hides bare delete for mixed-case Windows chapter paths (Chapters/CH-0001.MD)', async () => {
      (window as any).closureDesktop = {
        fs: {
          readDirectory: vi.fn(async () => [
            {
              name: 'Chapters',
              path: '/Chapters',
              isDir: true,
              children: [{ name: 'CH-0001.MD', path: '/Chapters/CH-0001.MD', isDir: false }],
            },
          ]),
          deleteEntry: vi.fn(async () => true),
        },
        project: { watchProject: vi.fn(), unwatchProject: vi.fn() },
      };
      useAppStore.setState({
        resolvedLocale: 'en-US',
        currentProject: {
          projectId: 'win-book',
          name: 'Win Book',
          path: 'C:\\Workspace\\Book',
          type: 'novel',
        },
      } as any);

      render(
        <ClosureFluentProvider>
          <ProjectTree />
        </ClosureFluentProvider>,
      );

      fireEvent.click(await screen.findByText('Chapters'));
      fireEvent.contextMenu(await screen.findByText('CH-0001.MD'));
      expect(screen.queryByRole('menuitem', { name: /^Delete$/i })).toBeNull();
    });

    it('hides bare delete for POSIX uppercase Chapters dir and nested chapters/*/*.md paths', async () => {
      (window as any).closureDesktop = {
        fs: {
          readDirectory: vi.fn(async () => [
            {
              name: 'Chapters',
              path: '/Chapters',
              isDir: true,
              children: [
                {
                  name: 'vol1',
                  path: '/Chapters/vol1',
                  isDir: true,
                  children: [
                    {
                      name: 'ch-0002.md',
                      path: '/Chapters/vol1/ch-0002.md',
                      isDir: false,
                    },
                  ],
                },
              ],
            },
          ]),
          deleteEntry: vi.fn(async () => true),
        },
        project: { watchProject: vi.fn(), unwatchProject: vi.fn() },
      };
      useAppStore.setState({
        resolvedLocale: 'en-US',
        currentProject: {
          projectId: 'posix-book',
          name: 'Posix Book',
          path: '/Users/writer/PosixBook',
          type: 'novel',
        },
      } as any);

      render(
        <ClosureFluentProvider>
          <ProjectTree />
        </ClosureFluentProvider>,
      );

      const chaptersDir = await screen.findByText('Chapters');
      fireEvent.contextMenu(chaptersDir);
      expect(screen.queryByRole('menuitem', { name: /^Delete$/i })).toBeNull();

      fireEvent.click(chaptersDir);
      const volDir = await screen.findByText('vol1');
      fireEvent.click(volDir);
      fireEvent.contextMenu(await screen.findByText('ch-0002.md'));
      expect(screen.queryByRole('menuitem', { name: /^Delete$/i })).toBeNull();
    });
  });

  describe('S-03: DocumentBufferRegistry canonicalizes Windows drive and path casing', () => {
    it('maps C:/Workspace/Book/chapters/ch-0001.md and c:\\Workspace\\Book\\chapters\\ch-0001.md to one shared buffer', () => {
      const reg = new DocumentBufferRegistry();
      const upperSlash = 'C:/Workspace/Book/chapters/ch-0001.md';
      const lowerBackslash = 'c:\\Workspace\\Book\\chapters\\ch-0001.md';
      const mixedCase = 'C:\\workspace\\BOOK\\Chapters\\CH-0001.MD';

      const listener = vi.fn();
      const unsub = reg.subscribe(lowerBackslash, listener);

      reg.set(upperSlash, '第一章初稿');
      expect(reg.has(lowerBackslash)).toBe(true);
      expect(reg.has(mixedCase)).toBe(true);
      expect(reg.getText(lowerBackslash)).toBe('第一章初稿');
      expect(reg.listPaths()).toHaveLength(1);
      expect(listener).toHaveBeenCalledTimes(1);

      const updated = reg.update(mixedCase, '第一章修订稿');
      expect(updated.dirty).toBe(true);
      expect(updated.version).toBe(2);
      expect(reg.getText(upperSlash)).toBe('第一章修订稿');
      expect(reg.getMeta(lowerBackslash)?.dirty).toBe(true);
      expect(listener).toHaveBeenCalledTimes(2);

      const saved = reg.markSaved(lowerBackslash);
      expect(saved?.dirty).toBe(false);
      expect(reg.getMeta(upperSlash)?.dirty).toBe(false);
      expect(reg.getSavedText(mixedCase)).toBe('第一章修订稿');
      expect(listener).toHaveBeenCalledTimes(3);

      const appended = reg.appendChunk(lowerBackslash, '\n续写段落', {
        totalBytes: 128,
        loadedBytes: 128,
        nextOffset: 128,
        eof: true,
        truncated: false,
        chunkCount: 2,
      });
      expect(appended.chunkMeta?.eof).toBe(true);
      expect(reg.getText(upperSlash)).toBe('第一章修订稿\n续写段落');
      expect(reg.listPaths()).toHaveLength(1);

      expect(reg.delete(mixedCase)).toBe(true);
      expect(reg.has(upperSlash)).toBe(false);
      expect(reg.listPaths()).toEqual([]);
      unsub();
    });

    it('preserves case sensitivity for distinct POSIX paths on non-darwin hosts', () => {
      const reg = new DocumentBufferRegistry();
      reg.set('/proj/chapters/Ch1.md', 'Upper');
      reg.set('/proj/chapters/ch1.md', 'Lower');
      expect(reg.getText('/proj/chapters/Ch1.md')).toBe('Upper');
      expect(reg.getText('/proj/chapters/ch1.md')).toBe('Lower');
      expect(reg.listPaths()).toHaveLength(2);
    });
  });

  describe('S-01 & S-04: useChapterAlignedReference live writingRules sync and full-replace overrides', () => {
    const ch1: ExtendedNovelChapterMeta = {
      id: 'ch-1',
      title: '第1章 起风',
      sortOrder: 0,
      status: 'draft',
      distributionMode: 'internal_unlocked',
      sections: [{ id: 's1', sortOrder: 0, contentFile: 'chapters/ch-1.md' }],
    };

    it('reacts immediately when writingRulesCache or projectWritingRulesByPath updates', () => {
      const projectPath = 'C:/Workspace/LiveRulesBook';
      const normKey = canonicalProjectPath(projectPath);
      const initialRules = createDefaultWritingRulesConfig({
        bookDistributionProfile: 'public_serialized',
      });
      setCachedWritingRules(projectPath, initialRules);
      useAppStore.setState({
        currentProject: { projectId: 'live-1', name: 'Live', path: projectPath, type: 'novel' },
        novelChapters: [ch1],
        creativeFields: {},
        projectWritingRulesByPath: { [normKey]: initialRules },
      } as any);

      const { result } = renderHook(() =>
        useChapterAlignedReference({
          activeChapter: ch1,
          manuscriptPath: `${projectPath}/chapters/ch-1.md`,
          manuscriptTextOverride: '正文内容',
          enabled: false,
        }),
      );

      expect(result.current.writingRules.bookDistributionProfile).toBe('public_serialized');
      expect(result.current.fullCanonMergeActive).toBe(false);

      // Simulate WritingRulesPage / saveProjectWritingRules updating writingRulesCache
      const dualRules = createDefaultWritingRulesConfig({
        bookDistributionProfile: 'dual_track_hybrid',
      });
      act(() => {
        setCachedWritingRules(projectPath, dualRules);
      });

      expect(result.current.writingRules.bookDistributionProfile).toBe('dual_track_hybrid');
      expect(result.current.fullCanonMergeActive).toBe(true);

      // Simulate store-only update on projectWritingRulesByPath (e.g. tool refresh / store action)
      const r18Rules = createDefaultWritingRulesConfig({
        bookDistributionProfile: 'adult_native_r18',
      });
      act(() => {
        useAppStore.setState({
          projectWritingRulesByPath: { [normKey]: r18Rules },
        } as any);
      });

      expect(result.current.writingRules.bookDistributionProfile).toBe('adult_native_r18');
      expect(result.current.dualTrackSanitizedActive).toBe(false);
      expect(result.current.fullCanonMergeActive).toBe(true);
    });

    it('replaces chapter-rule-overrides from disk instead of merging stale localStorage keys', async () => {
      const projectPath = '/book-overrides';
      let diskOverridesJson: string | null = JSON.stringify({
        'ch-1': { cameraDistance: 'wide_dispatch', customChapterNotes: '磁盘最新备注' },
      });
      let emitToolEvent: ((event: { type: string; [key: string]: unknown }) => void) | null = null;

      writeTypedStorage(
        STORAGE_KEYS.writingChapterOverrides(projectPath),
        JSON.stringify({
          'ch-1': { povMode: 'first_person_limited', customChapterNotes: '本地旧备注' },
          'ch-stale': { cameraDistance: 'wide_dispatch' },
        }),
      );

      (window as any).closureDesktop = {
        agent: {
          onToolEvent: vi.fn((cb) => {
            emitToolEvent = cb;
            return vi.fn();
          }),
        },
        fs: {
          readFile: vi.fn(async (fullPath: string) => {
            if (fullPath.replace(/\\/g, '/').endsWith('settings/chapter-rule-overrides.json')) {
              return diskOverridesJson;
            }
            return null;
          }),
          wordCount: vi.fn(async () => 0),
        },
      };

      useAppStore.setState({
        currentProject: { projectId: 'ov-1', name: 'Overrides', path: projectPath, type: 'novel' },
        creativeFields: {},
      } as any);
      await new Promise((r) => setTimeout(r, 0));
      useAppStore.setState({
        novelChapters: [
          {
            ...ch1,
            ruleOverrides: { povMode: 'first_person_limited' },
          },
        ],
      } as any);

      render(<ToolEventsHarness />);
      const { result } = renderHook(() => {
        const activeCh = useAppStore(
          (s) => s.novelChapters[0] ?? null,
        ) as ExtendedNovelChapterMeta | null;
        return useChapterAlignedReference({
          activeChapter: activeCh,
          manuscriptPath: `${projectPath}/chapters/ch-1.md`,
          manuscriptTextOverride: '正文',
          enabled: true,
        });
      });

      // Initial disk load replaces stale povMode & ch-stale completely
      await waitFor(() => {
        expect(result.current.chapterOverrides).toEqual({
          cameraDistance: 'wide_dispatch',
          customChapterNotes: '磁盘最新备注',
        });
      });
      const storedAfterLoad = JSON.parse(
        readTypedStorage(STORAGE_KEYS.writingChapterOverrides(projectPath)) ?? '{}',
      );
      expect(storedAfterLoad).toEqual({
        'ch-1': { cameraDistance: 'wide_dispatch', customChapterNotes: '磁盘最新备注' },
      });
      expect(storedAfterLoad['ch-stale']).toBeUndefined();

      // External deletion of settings/chapter-rule-overrides.json clears overrides via file:changed
      diskOverridesJson = null;
      act(() => {
        emitToolEvent?.({
          type: 'file:changed',
          projectPath,
          path: 'settings/chapter-rule-overrides.json',
        });
      });

      await waitFor(() => {
        expect(result.current.chapterOverrides).toEqual({});
      });
      expect(
        JSON.parse(readTypedStorage(STORAGE_KEYS.writingChapterOverrides(projectPath)) ?? '{}'),
      ).toEqual({});
    });
  });

  describe('S-04 & S-05: useToolEvents hot-refreshes leader-persona and chapter settings files', () => {
    it('matches settings json paths across separators/casing and rejects cross-project paths', () => {
      expect(isLeaderPersonaPath('settings/leader-persona.json', 'C:/Projects/BookA')).toBe(true);
      expect(isLeaderPersonaPath('settings\\leader-persona.json', 'C:/Projects/BookA')).toBe(true);
      expect(
        isLeaderPersonaPath(
          'c:\\projects\\booka\\Settings\\Leader-Persona.JSON',
          'C:/Projects/BookA',
        ),
      ).toBe(true);
      expect(
        isLeaderPersonaPath(
          'C:\\Projects\\BookB\\settings\\leader-persona.json',
          'C:/Projects/BookA',
        ),
      ).toBe(false);

      expect(
        isChapterRuleOverridesPath('settings\\chapter-rule-overrides.json', 'C:/Projects/BookA'),
      ).toBe(true);
      expect(
        isChapterConsultationModesPath(
          '/settings/chapter-consultation-modes.json',
          'C:/Projects/BookA',
        ),
      ).toBe(true);
      expect(
        isChapterConsultationModesPath(
          'chapters/settings/chapter-consultation-modes.json',
          'C:/Projects/BookA',
        ),
      ).toBe(false);
    });

    it('reloads projectLeaderPersonaByPath on settings/leader-persona.json file:changed while preserving reconcileTab()', async () => {
      const projectPath = 'C:/Projects/BookA';
      const normKey = canonicalProjectPath(projectPath);
      let emitToolEvent: ((event: { type: string; [key: string]: unknown }) => void) | null = null;

      const updatedOverride = {
        mode: 'override' as const,
        overrideConfig: {
          ...createDefaultLeaderPersonaConfig(),
          authorTitle: '星辰阁下',
          customName: '星辰主编',
          customPersonaPrompt: '锐评节奏与伏笔回收',
          customPersonas: [{ id: 'custom-star', name: '星辰主编', prompt: '锐评节奏与伏笔回收' }],
          activeCustomPersonaId: 'custom-star',
        },
      };
      const loadProjectLeaderPersonaOverride = vi.fn(async () => updatedOverride);
      const readFile = vi.fn(async () => '{"mode":"override","disk":"fresh"}');

      (window as any).closureDesktop = {
        agent: {
          onToolEvent: vi.fn((cb) => {
            emitToolEvent = cb;
            return vi.fn();
          }),
        },
        setting: {
          loadProjectLeaderPersona: loadProjectLeaderPersonaOverride,
        },
        fs: {
          readFile,
          wordCount: vi.fn(async () => 0),
        },
      };

      useAppStore.setState({
        currentProject: { projectId: 'book-a', name: 'Book A', path: projectPath, type: 'novel' },
        projectLeaderPersonaByPath: {
          [normKey]: { mode: 'inherit_global' },
        },
      } as any);
      useAppStore
        .getState()
        .openFile(
          `${projectPath}/settings/leader-persona.json`,
          'leader-persona.json',
          '{"mode":"inherit_global"}',
        );

      render(<ToolEventsHarness />);

      act(() => {
        emitToolEvent?.({
          type: 'file:changed',
          projectPath,
          path: 'settings\\leader-persona.json',
        });
      });

      await waitFor(() => {
        expect(useAppStore.getState().projectLeaderPersonaByPath[normKey]).toMatchObject({
          mode: 'override',
          overrideConfig: expect.objectContaining({
            authorTitle: '星辰阁下',
            customName: '星辰主编',
          }),
        });
      });
      expect(loadProjectLeaderPersonaOverride).toHaveBeenCalledWith(projectPath);

      // Open tab for settings/leader-persona.json still reconciled from disk
      await waitFor(() => {
        expect(useAppStore.getState().openFiles[0]?.content).toBe(
          '{"mode":"override","disk":"fresh"}',
        );
      });

      // Cross-project event is ignored
      act(() => {
        emitToolEvent?.({
          type: 'file:changed',
          projectPath: 'C:/Projects/BookB',
          path: 'settings/leader-persona.json',
        });
      });
      await Promise.resolve();
      expect(loadProjectLeaderPersonaOverride).toHaveBeenCalledTimes(1);
    });

    it('broadcasts chapter settings refresh and refreshes leader persona on consultation-modes and git:changed checkout', async () => {
      const projectPath = '/proj-git';
      const normKey = canonicalProjectPath(projectPath);
      let emitToolEvent: ((event: { type: string; [key: string]: unknown }) => void) | null = null;
      const receivedEvents: Array<{ projectPath: string; kind: string }> = [];
      const onRefresh = (e: Event) => {
        receivedEvents.push((e as CustomEvent<{ projectPath: string; kind: string }>).detail);
      };
      window.addEventListener(CHAPTER_SETTINGS_CHANGED_EVENT, onRefresh);

      writeTypedStorage(
        STORAGE_KEYS.writingConsultationModes(projectPath),
        JSON.stringify({ 'ch-1': 'force_on' }),
      );
      writeTypedStorage(
        STORAGE_KEYS.writingChapterOverrides(projectPath),
        JSON.stringify({ 'ch-1': { povMode: 'omniscient' } }),
      );

      const loadProjectLeaderPersonaOverride = vi.fn(async () => ({
        mode: 'inherit_global' as const,
      }));
      const reloadProjectAfterGitCheckout = vi.fn(async () => undefined);

      (window as any).closureDesktop = {
        agent: {
          onToolEvent: vi.fn((cb) => {
            emitToolEvent = cb;
            return vi.fn();
          }),
        },
        setting: {
          loadProjectLeaderPersona: loadProjectLeaderPersonaOverride,
        },
        git: {
          gitCurrentBranch: vi.fn(async () => 'main'),
        },
        fs: {
          wordCount: vi.fn(async () => 0),
        },
      };

      useAppStore.setState({
        currentProject: { projectId: 'g1', name: 'Git Book', path: projectPath, type: 'novel' },
        projectLeaderPersonaByPath: {
          [normKey]: {
            mode: 'override',
            overrideConfig: {
              ...createDefaultLeaderPersonaConfig(),
              authorTitle: '旧分支阁下',
            },
          },
        },
        reloadProjectAfterGitCheckout,
      } as any);

      render(<ToolEventsHarness />);

      // 1. file:changed on settings/chapter-consultation-modes.json clears stale localStorage & dispatches event
      act(() => {
        emitToolEvent?.({
          type: 'file:changed',
          projectPath,
          path: 'settings/chapter-consultation-modes.json',
        });
      });

      expect(readTypedStorage(STORAGE_KEYS.writingConsultationModes(projectPath))).toBeNull();
      expect(receivedEvents).toContainEqual({ projectPath, kind: 'consultation-modes' });

      // 2. git:changed checkout refreshes leader persona + invalidates overrides storage + dispatches 'all'
      act(() => {
        emitToolEvent?.({
          type: 'git:changed',
          projectPath,
          reason: 'checkout',
        });
      });

      await waitFor(() => {
        expect(useAppStore.getState().projectLeaderPersonaByPath[normKey]?.mode).toBe(
          'inherit_global',
        );
      });
      expect(reloadProjectAfterGitCheckout).toHaveBeenCalledWith(projectPath);
      expect(readTypedStorage(STORAGE_KEYS.writingChapterOverrides(projectPath))).toBeNull();
      expect(receivedEvents).toContainEqual({ projectPath, kind: 'all' });

      window.removeEventListener(CHAPTER_SETTINGS_CHANGED_EVENT, onRefresh);
    });
  });
});
