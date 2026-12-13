// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeconJob, MaterialSummary, TrashManifest } from '@closure/shared-contracts';

const desktopBridge = vi.hoisted(() => {
  const bridge: Record<string, Record<string, unknown>> = {
    fs: {},
    assets: {},
    decon: {},
    craft: {},
    agent: {},
    system: {},
  };
  (window as unknown as { closureDesktop: unknown }).closureDesktop = bridge;
  return bridge;
});

import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { AgentMessages } from '../src/features/agent-panel/AgentMessages';
import { AgentInput } from '../src/features/agent-panel/AgentInput';
import { DeconPage } from '../src/features/decon/DeconPage';
import { MaterialsPage } from '../src/features/materials/MaterialsPage';
import {
  SafeDeleteHost,
  unmountSafeDeletePortal,
  useSafeDeleteStore,
} from '../src/features/safe-delete';
import { translate } from '../src/shared/i18n/useI18n';
import { __clearAgentEventTracks } from '../src/shared/store/agentEvents';
import { useAppStore } from '../src/shared/store/appStore';
import { useConfirmStore } from '../src/shared/store/confirmStore';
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

function makeMaterial(over: Partial<MaterialSummary> = {}): MaterialSummary {
  return {
    materialId: 'mat-abcdef012345',
    scope: 'project',
    projectId: '00001',
    kind: 'prose',
    name: 'Project A Novel',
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
    ingestedAt: '2026-11-26T08:00:00.000Z',
    ...over,
  };
}

function makeDeconJob(over: Partial<DeconJob> = {}): DeconJob {
  return {
    jobId: 'decon-job-001',
    materialRef: 'project:00002:mat-abcdef012345',
    tier: 'fine',
    dimensions: ['qingxu'],
    status: 'running',
    budget: { totalTokens: null, perPass: {} },
    cost: { totalTokens: 1000, calls: 2, byPass: {}, estimated: true },
    materialContentHash: `sha256:${'a'.repeat(64)}`,
    derivedHash: `sha256:${'b'.repeat(64)}`,
    error: null,
    createdAt: '2026-11-26T00:00:00.000Z',
    updatedAt: '2026-11-26T00:00:00.000Z',
    ...over,
  };
}

function makeTrashEntry(over: Partial<TrashManifest> = {}): TrashManifest {
  return {
    version: 1,
    opId: 'op_default',
    createdAt: '2026-11-26T12:00:00.000Z',
    operationKind: 'safe_delete',
    projectId: '00001',
    target: { kind: 'chapter', id: 'ch-1', label: 'Chapter 1' },
    summaryZh: 'Deleted Chapter 1',
    backedUpFiles: [{ relativePath: 'chapters/ch-1.md', backupFile: '0_ch-1.md', existed: true }],
    backedUpSqliteRows: [],
    removedRefs: [],
    updatedRefs: [],
    ...over,
  };
}

function ReactiveAgentMessages() {
  const messages = useAppStore((s) => s.agentMessages);
  const error = useAppStore((s) => s.agentError);
  const loading = useAppStore((s) => s.activeSessionRunning);
  return <AgentMessages messages={messages} error={error} loading={loading} />;
}

describe('Round 18 (P1C14) — Cross-project UI async race guards & agentSessionStatus rollback', () => {
  const origAppState = useAppStore.getState();

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    window.localStorage.clear();
    __clearAgentEventTracks();
    useToastStore.setState({ toasts: [] });
    useConfirmStore.setState({ confirmOpen: false, confirmOptions: null, confirmResolve: null });
    unmountSafeDeletePortal();
    useSafeDeleteStore.getState().reset();
    useAppStore.setState(origAppState, true);

    if (typeof Element !== 'undefined' && !Element.prototype.scrollIntoView) {
      Element.prototype.scrollIntoView = vi.fn();
    }

    // Mutate properties on the hoisted bridge object so modules that captured `const api = window.closureDesktop` see every spy.
    (window as unknown as { closureDesktop: unknown }).closureDesktop = desktopBridge;
    desktopBridge.fs = {
      readFile: vi.fn(async () => null),
      writeFile: vi.fn(async () => true),
      listDeleteTrash: vi.fn(async () => ({ entries: [] })),
      restoreDeleteTrash: vi.fn(async () => ({
        ok: true,
        restored: true,
        opId: 'op_default',
        restoredFiles: [],
        restoredSqliteRows: 0,
      })),
    };
    desktopBridge.assets = {
      listMaterials: vi.fn(async () => []),
      getMaterial: vi.fn(async () => null),
      onMaterialChanged: () => () => {},
    };
    desktopBridge.decon = {
      deconList: vi.fn(async () => []),
      deconGet: vi.fn(async () => null),
      onDeconProgress: () => () => {},
    };
    desktopBridge.craft = {
      craftCardList: vi.fn(async () => []),
      craftDistillStatus: vi.fn(async () => []),
    };
    desktopBridge.agent = {
      onToolEvent: vi.fn(() => () => {}),
      createAgentSession: vi.fn(async () => ({
        id: 'sid-created',
        agentName: 'writer',
        projectPath: '/proj-a',
        status: 'idle',
        messages: [],
      })),
      streamAgentMessage: vi.fn(async () => ({ status: 'ok' })),
      listAgentSessions: vi.fn(async () => ({ sessions: [] })),
    };
    desktopBridge.system = {
      showItemInFolder: vi.fn(),
    };
  });

  afterEach(() => {
    cleanup();
    unmountSafeDeletePortal();
    useSafeDeleteStore.getState().reset();
    useToastStore.setState({ toasts: [] });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    useAppStore.setState(origAppState, true);
  });

  // ── 1. fileTabsSlice.reopenLastClosedFile ──

  describe('fileTabsSlice.reopenLastClosedFile cross-project & epoch race guard', () => {
    it('reopens the last closed tab normally within the same project', async () => {
      const readFile = vi.fn(async () => '# Fresh content from disk');
      desktopBridge.fs.readFile = readFile;

      useAppStore.setState({
        currentProject: { projectId: '00001', name: 'Proj A', path: '/proj-a', type: 'novel' },
      } as never);
      useAppStore.getState().openFile('/proj-a/ch1.md', 'ch1.md', '# Initial');
      useAppStore.getState().closeFile('/proj-a/ch1.md');
      expect(useAppStore.getState().recentlyClosed).toHaveLength(1);

      await useAppStore.getState().reopenLastClosedFile();

      const state = useAppStore.getState();
      expect(readFile).toHaveBeenCalledWith('/proj-a/ch1.md');
      expect(state.openFiles).toHaveLength(1);
      expect(state.openFiles[0]?.path).toBe('/proj-a/ch1.md');
      expect(state.openFiles[0]?.content).toBe('# Fresh content from disk');
      expect(state.recentlyClosed).toHaveLength(0);
    });

    it('drops stale readFile response after switching A -> B and protects Project B tabs and recentlyClosed', async () => {
      const readA = deferred<string | null>();
      desktopBridge.fs.readFile = vi.fn(() => readA.promise);

      useAppStore.setState({
        currentProject: { projectId: '00001', name: 'Proj A', path: '/proj-a', type: 'novel' },
      } as never);
      useAppStore.getState().openFile('/proj-a/a1.md', 'a1.md', 'A1');
      useAppStore.getState().closeFile('/proj-a/a1.md');

      const reopenPromise = useAppStore.getState().reopenLastClosedFile();

      // Switch to Project B while A's readFile is still in flight
      useAppStore.setState({
        currentProject: { projectId: '00002', name: 'Proj B', path: '/proj-b', type: 'novel' },
      } as never);
      useAppStore.getState().openFile('/proj-b/b1.md', 'b1.md', 'B1');
      useAppStore.getState().openFile('/proj-b/b2.md', 'b2.md', 'B2');
      useAppStore.getState().closeFile('/proj-b/b2.md');

      readA.resolve('STALE A CONTENT');
      await reopenPromise;

      const state = useAppStore.getState();
      expect(state.openFiles.map((f) => f.path)).toEqual(['/proj-b/b1.md']);
      expect(state.activeFilePath).toBe('/proj-b/b1.md');
      expect(state.recentlyClosed.map((t) => t.path)).toEqual(['/proj-b/b2.md']);
    });

    it('drops stale readFile response on A -> B -> A round-trip via projectEpoch guard (both string and null)', async () => {
      const readFirst = deferred<string | null>();
      const readSecond = deferred<string | null>();
      desktopBridge.fs.readFile = vi
        .fn()
        .mockImplementationOnce(() => readFirst.promise)
        .mockImplementationOnce(() => readSecond.promise);

      useAppStore.setState({
        currentProject: { projectId: '00001', name: 'Proj A', path: '/proj-a', type: 'novel' },
      } as never);
      useAppStore.getState().openFile('/proj-a/old.md', 'old.md', 'OLD');
      useAppStore.getState().closeFile('/proj-a/old.md');

      const reopenContentPromise = useAppStore.getState().reopenLastClosedFile();

      // Switch A -> B -> A so path matches again, but projectEpoch advanced
      useAppStore.setState({
        currentProject: { projectId: '00002', name: 'Proj B', path: '/proj-b', type: 'novel' },
      } as never);
      useAppStore.setState({
        currentProject: { projectId: '00001', name: 'Proj A', path: '/proj-a', type: 'novel' },
      } as never);
      useAppStore.getState().openFile('/proj-a/new.md', 'new.md', 'NEW');
      useAppStore.getState().closeFile('/proj-a/new.md');

      readFirst.resolve('STALE OLD CONTENT');
      await reopenContentPromise;

      expect(useAppStore.getState().openFiles).toHaveLength(0);
      expect(useAppStore.getState().recentlyClosed.map((t) => t.path)).toEqual(['/proj-a/new.md']);

      // Also verify null response after switch does not clobber new recentlyClosed
      const reopenNullPromise = useAppStore.getState().reopenLastClosedFile();
      useAppStore.setState({
        currentProject: { projectId: '00002', name: 'Proj B', path: '/proj-b', type: 'novel' },
      } as never);
      useAppStore.getState().openFile('/proj-b/keep.md', 'keep.md', 'KEEP');
      useAppStore.getState().closeFile('/proj-b/keep.md');

      readSecond.resolve(null);
      await reopenNullPromise;

      expect(useAppStore.getState().recentlyClosed.map((t) => t.path)).toEqual(['/proj-b/keep.md']);
    });
  });

  // ── 2. MaterialsPage.handleOpenDerived ──

  describe('MaterialsPage.handleOpenDerived cross-project & unmount race guard', () => {
    const openDerivedLabel = translate('zh-CN', 'materials.action.openDerived');

    function seedMaterialsProjectA(row: MaterialSummary = makeMaterial()) {
      useAppStore.setState({
        resolvedLocale: 'zh-CN',
        currentProject: { projectId: '00001', name: 'Proj A', path: '/proj-a', type: 'novel' },
        mainView: 'page',
        activePage: 'materials',
      } as never);
      useAppStore.setState({
        materialsScope: 'project',
        materialsListLoadedFor: 'project:00001',
        materialsList: [row],
        materialsListLoading: false,
        materialsListError: null,
        openFiles: [],
        activeFilePath: null,
      } as never);
    }

    it('opens derived markdown file in a tab when staying in the same project', async () => {
      desktopBridge.assets.getMaterial = vi.fn(async () => ({
        material: { materialId: 'mat-abcdef012345' },
        derivedAbsPath: 'C:/proj-a/materials/.derived/novel.md',
        sourceAbsPath: 'C:/proj-a/materials/novel.txt',
      }));
      desktopBridge.fs.readFile = vi.fn(async () => '# Derived markdown body');

      seedMaterialsProjectA();
      render(<MaterialsPage />);

      fireEvent.click(screen.getByRole('button', { name: openDerivedLabel }));

      await waitFor(() => {
        expect(useAppStore.getState().openFiles).toHaveLength(1);
      });
      expect(useAppStore.getState().openFiles[0]?.path).toBe(
        'C:/proj-a/materials/.derived/novel.md',
      );
      expect(useAppStore.getState().openFiles[0]?.content).toBe('# Derived markdown body');
    });

    it('drops stale getMaterialDetail and readFile completions when project switches mid-flight', async () => {
      const detailDeferred = deferred<{
        material: unknown;
        derivedAbsPath: string | null;
        sourceAbsPath: string | null;
      }>();
      const readDeferred = deferred<string | null>();
      const getMaterial = vi
        .fn()
        .mockImplementationOnce(() => detailDeferred.promise)
        .mockResolvedValueOnce({
          material: { materialId: 'mat-abcdef012345' },
          derivedAbsPath: 'C:/proj-a/materials/.derived/novel.md',
          sourceAbsPath: 'C:/proj-a/materials/novel.txt',
        });
      const readFile = vi.fn(() => readDeferred.promise);
      desktopBridge.assets.getMaterial = getMaterial;
      desktopBridge.fs.readFile = readFile;

      // Case 1: switch project while getMaterialDetail is pending
      seedMaterialsProjectA();
      const firstView = render(<MaterialsPage />);
      fireEvent.click(screen.getByRole('button', { name: openDerivedLabel }));
      expect(getMaterial).toHaveBeenCalledTimes(1);

      act(() => {
        useAppStore.setState({
          currentProject: { projectId: '00002', name: 'Proj B', path: '/proj-b', type: 'novel' },
        } as never);
      });
      await act(async () => {
        detailDeferred.resolve({
          material: { materialId: 'mat-abcdef012345' },
          derivedAbsPath: 'C:/proj-a/materials/.derived/novel.md',
          sourceAbsPath: 'C:/proj-a/materials/novel.txt',
        });
      });
      expect(readFile).not.toHaveBeenCalled();
      expect(useAppStore.getState().openFiles).toHaveLength(0);
      expect(useToastStore.getState().toasts).toHaveLength(0);
      firstView.unmount();

      // Case 2: switch project while readFile is pending
      seedMaterialsProjectA();
      render(<MaterialsPage />);
      fireEvent.click(screen.getByRole('button', { name: openDerivedLabel }));
      await waitFor(() => {
        expect(readFile).toHaveBeenCalledTimes(1);
      });

      act(() => {
        useAppStore.setState({
          currentProject: { projectId: '00002', name: 'Proj B', path: '/proj-b', type: 'novel' },
        } as never);
      });
      await act(async () => {
        readDeferred.resolve('# Stale Project A derived file');
      });

      expect(useAppStore.getState().openFiles).toHaveLength(0);
      expect(useToastStore.getState().toasts).toHaveLength(0);
    });

    it('drops stale readFile completion and error toast after component unmounts', async () => {
      const readDeferred = deferred<string | null>();
      desktopBridge.assets.getMaterial = vi.fn(async () => ({
        material: { materialId: 'mat-abcdef012345' },
        derivedAbsPath: 'C:/proj-a/materials/.derived/novel.md',
        sourceAbsPath: 'C:/proj-a/materials/novel.txt',
      }));
      desktopBridge.fs.readFile = vi.fn(() => readDeferred.promise);

      seedMaterialsProjectA();
      const view = render(<MaterialsPage />);
      fireEvent.click(screen.getByRole('button', { name: openDerivedLabel }));

      await waitFor(() => {
        expect(desktopBridge.fs.readFile).toHaveBeenCalledTimes(1);
      });
      view.unmount();

      await act(async () => {
        readDeferred.reject(new Error('disk vanished'));
      });

      expect(useAppStore.getState().openFiles).toHaveLength(0);
      expect(useToastStore.getState().toasts).toHaveLength(0);
    });
  });

  // ── 3. DeconPage.loadMaterialNames ──

  describe('DeconPage.loadMaterialNames reqSeqRef, originProjectPath & unmount guard', () => {
    it('discards slow Project A listMaterials response and rejection after switching to Project B', async () => {
      const projAList = deferred<MaterialSummary[]>();
      const projARejectList = deferred<MaterialSummary[]>();
      let projACallCount = 0;

      const listMaterials = vi.fn(
        async (input: { scope: 'global' | 'project'; projectId?: string }) => {
          if (input.scope === 'global') return [];
          if (input.projectId === '00001') {
            projACallCount += 1;
            return projACallCount === 1 ? projAList.promise : projARejectList.promise;
          }
          if (input.projectId === '00002') {
            return [
              makeMaterial({
                materialId: 'mat-abcdef012345',
                projectId: '00002',
                name: 'Project B Material Name',
              }),
            ];
          }
          return [];
        },
      );

      desktopBridge.assets.listMaterials = listMaterials;

      useAppStore.setState({
        resolvedLocale: 'zh-CN',
        currentProject: { projectId: '00001', name: 'Proj A', path: '/proj-a', type: 'novel' },
        mainView: 'page',
        activePage: 'decon',
      } as never);
      useAppStore.setState({
        deconJobsLoaded: true,
        deconJobs: [makeDeconJob()],
        deconJobsLoading: false,
        deconJobsError: null,
        deconSelectedJobId: null,
      } as never);

      render(<DeconPage />);

      await waitFor(() => {
        expect(listMaterials).toHaveBeenCalledWith({ scope: 'project', projectId: '00001' });
      });

      // Switch to Project B; Project B resolves immediately with its own material name
      act(() => {
        useAppStore.setState({
          currentProject: { projectId: '00002', name: 'Proj B', path: '/proj-b', type: 'novel' },
        } as never);
        useAppStore.setState({
          deconJobsLoaded: true,
          deconJobs: [makeDeconJob()],
          deconJobsLoading: false,
          deconJobsError: null,
          deconSelectedJobId: null,
        } as never);
      });

      await waitFor(() => {
        expect(document.querySelector('.decon-jobrow-name')?.textContent).toBe(
          'Project B Material Name',
        );
      });

      // Now slow Project A response arrives late -> must be dropped
      await act(async () => {
        projAList.resolve([
          makeMaterial({
            materialId: 'mat-abcdef012345',
            projectId: '00001',
            name: 'STALE Project A Material',
          }),
        ]);
      });

      expect(document.querySelector('.decon-jobrow-name')?.textContent).toBe(
        'Project B Material Name',
      );

      // Also verify unmount while a request is pending does not throw or leak
      act(() => {
        useAppStore.setState({
          currentProject: { projectId: '00001', name: 'Proj A', path: '/proj-a', type: 'novel' },
        } as never);
      });
      await waitFor(() => {
        expect(projACallCount).toBe(2);
      });
      cleanup();
      await act(async () => {
        projARejectList.reject(new Error('stale failure'));
      });
    });
  });

  // ── 4. TrashRestoreDrawer.loadEntries & executeRestore ──

  describe('TrashRestoreDrawer loadEntries & executeRestore cross-project race guards', () => {
    it('discards stale Project A listDeleteTrash response & error after switching to Project B', async () => {
      const listA = deferred<{ entries: TrashManifest[] }>();
      const listDeleteTrash = vi.fn(async (input: { projectPath: string; limit?: number }) => {
        if (input.projectPath === '/proj-a') return listA.promise;
        return {
          entries: [
            makeTrashEntry({
              opId: 'op_b_only',
              projectId: '00002',
              target: { kind: 'chapter', id: 'ch-b', label: 'Project B Chapter' },
            }),
          ],
        };
      });

      desktopBridge.fs.listDeleteTrash = listDeleteTrash;

      useAppStore.setState({
        resolvedLocale: 'zh-CN',
        currentProject: { projectId: '00001', name: 'Proj A', path: '/proj-a', type: 'novel' },
        creativeFields: {},
        novelChapters: [],
      } as never);

      render(
        <ClosureFluentProvider>
          <SafeDeleteHost />
        </ClosureFluentProvider>,
      );

      act(() => {
        useSafeDeleteStore.getState().openTrashDrawer({ projectPath: '/proj-a' });
      });

      await waitFor(() => {
        expect(listDeleteTrash).toHaveBeenCalledWith({ projectPath: '/proj-a', limit: 100 });
      });

      // Switch to Project B and open Project B's trash drawer
      act(() => {
        useAppStore.setState({
          currentProject: { projectId: '00002', name: 'Proj B', path: '/proj-b', type: 'novel' },
        } as never);
      });
      act(() => {
        useSafeDeleteStore.getState().openTrashDrawer({ projectPath: '/proj-b' });
      });

      expect(await screen.findByTestId('trash-entry-op_b_only')).toBeInTheDocument();

      // Now slow Project A list resolves late -> must NOT overwrite Project B's entries
      await act(async () => {
        listA.resolve({
          entries: [
            makeTrashEntry({
              opId: 'op_a_stale',
              projectId: '00001',
              target: { kind: 'chapter', id: 'ch-a', label: 'STALE Project A Chapter' },
            }),
          ],
        });
      });

      expect(screen.getByTestId('trash-entry-op_b_only')).toBeInTheDocument();
      expect(screen.queryByTestId('trash-entry-op_a_stale')).toBeNull();
      expect(screen.queryByTestId('trash-restore-error-banner')).toBeNull();
    });

    it('drops stale Project A executeRestore completion & never locks or pollutes Project B drawer', async () => {
      const restoreA = deferred<Record<string, unknown>>();
      const listDeleteTrash = vi.fn(async (input: { projectPath: string }) => {
        if (input.projectPath === '/proj-a') {
          return {
            entries: [
              makeTrashEntry({
                opId: 'op_a_restore',
                projectId: '00001',
                target: { kind: 'chapter', id: 'ch-a', label: 'Project A Chapter' },
              }),
            ],
          };
        }
        return {
          entries: [
            makeTrashEntry({
              opId: 'op_b_ready',
              projectId: '00002',
              target: { kind: 'chapter', id: 'ch-b', label: 'Project B Chapter' },
            }),
          ],
        };
      });
      const restoreDeleteTrash = vi.fn(async (input: { projectPath: string; opId: string }) => {
        if (input.projectPath === '/proj-a') return restoreA.promise;
        return {
          ok: true,
          restored: true,
          opId: input.opId,
          restoredFiles: ['chapters/ch-b.md'],
          restoredSqliteRows: 1,
          preRestoreGitCommitOid: 'bbbbbbb1234567890',
        };
      });

      desktopBridge.fs.listDeleteTrash = listDeleteTrash;
      desktopBridge.fs.restoreDeleteTrash = restoreDeleteTrash;

      useAppStore.setState({
        resolvedLocale: 'zh-CN',
        currentProject: { projectId: '00001', name: 'Proj A', path: '/proj-a', type: 'novel' },
        creativeFields: {},
        novelChapters: [],
        refreshWordCount: vi.fn(async () => undefined),
      } as never);

      render(
        <ClosureFluentProvider>
          <SafeDeleteHost />
        </ClosureFluentProvider>,
      );

      act(() => {
        useSafeDeleteStore.getState().openTrashDrawer({ projectPath: '/proj-a' });
      });

      const restoreBtnA = await screen.findByTestId('trash-restore-btn-op_a_restore');
      fireEvent.click(restoreBtnA);

      await waitFor(() => {
        expect(restoreDeleteTrash).toHaveBeenCalledWith({
          projectPath: '/proj-a',
          opId: 'op_a_restore',
        });
      });

      // Switch to Project B while Project A restore is still in flight
      act(() => {
        useAppStore.setState({
          currentProject: { projectId: '00002', name: 'Proj B', path: '/proj-b', type: 'novel' },
        } as never);
      });
      act(() => {
        useSafeDeleteStore.getState().openTrashDrawer({ projectPath: '/proj-b' });
      });

      const restoreBtnB = await screen.findByTestId('trash-restore-btn-op_b_ready');
      // Project B's restore button must NOT be locked by Project A's in-flight restore
      expect(restoreBtnB).not.toBeDisabled();

      // Now Project A's restore resolves with a Git anchor SHA -> must NOT pollute Project B's banner or toasts
      await act(async () => {
        restoreA.resolve({
          ok: true,
          restored: true,
          opId: 'op_a_restore',
          restoredFiles: ['chapters/ch-a.md'],
          restoredSqliteRows: 2,
          preRestoreGitCommitOid: 'aaaaaaa1234567890',
        });
      });

      expect(screen.queryByTestId('trash-restore-success-banner')).toBeNull();
      expect(screen.queryByTestId('trash-restore-git-anchor-badge')).toBeNull();
      expect(useToastStore.getState().toasts).toHaveLength(0);

      // Project B can still execute its own restore normally
      await act(async () => {
        fireEvent.click(restoreBtnB);
      });
      const successBanner = await screen.findByTestId('trash-restore-success-banner');
      expect(successBanner.textContent).toContain('bbbbbbb');
      expect(screen.getByTestId('trash-restore-git-anchor-badge').textContent).toContain('bbbbbbb');
    });
  });

  // ── 5. agentSessionSlice.sendAgentMessage busyRun pre-check & createAgentSession rollback ──

  describe('agentSessionSlice.sendAgentMessage busyRun pre-check & createAgentSession status rollback', () => {
    it('preserves agentSessionStatus="interrupted", interruptedWorkItems, and interrupted banner when blocked by local busyRun', async () => {
      const streamAgentMessage = vi.fn(async () => ({ status: 'ok' }));
      desktopBridge.agent.streamAgentMessage = streamAgentMessage;

      useAppStore.setState({
        resolvedLocale: 'zh-CN',
        currentProject: { projectId: '00001', name: 'Proj A', path: '/proj-a', type: 'novel' },
      } as never);
      useAppStore.setState({
        agentSessionId: 'sid-interrupted',
        agentSessionStatus: 'interrupted',
        activeSessionRunning: false,
        agentError: null,
        agentMessages: [{ id: 'u1', role: 'user', content: 'Write chapter 1', createdAt: 1000 }],
        interruptedWorkItems: [
          {
            id: 'turn:sid-interrupted',
            kind: 'dialogue-turn',
            projectPath: '/proj-a',
            sessionId: 'sid-interrupted',
            title: 'Interrupted turn',
            updatedAt: '2026-11-26T00:00:00Z',
          },
        ],
        agentRunStates: {
          'sid-other-running': {
            sessionId: 'sid-other-running',
            phase: 'running',
            projectPath: '/proj-a',
            updatedAt: Date.now(),
          },
        },
      } as never);

      const { container } = render(<ReactiveAgentMessages />);
      expect(container.querySelector('.agent-message-error--warning')).not.toBeNull();

      let sent = true;
      await act(async () => {
        sent = await useAppStore.getState().sendAgentMessage('Continue please');
      });

      expect(sent).toBe(false);
      expect(streamAgentMessage).not.toHaveBeenCalled();
      const state = useAppStore.getState();
      expect(state.activeSessionRunning).toBe(false);
      expect(state.agentSessionStatus).toBe('interrupted');
      expect(state.interruptedWorkItems).toHaveLength(1);
      expect(state.interruptedWorkItems[0]?.id).toBe('turn:sid-interrupted');
      // Interrupted recovery banner in AgentMessages.tsx:999 remains visible
      expect(container.querySelector('.agent-message-error--warning')).not.toBeNull();
      expect(useToastStore.getState().toasts.some((t) => t.level === 'warning')).toBe(true);
    });

    it('preserves agentSessionStatus="aborted", runOutcomeBySession, stopped line, and composer continue button when blocked by local busyRun', async () => {
      const streamAgentMessage = vi.fn(async () => ({ status: 'ok' }));
      desktopBridge.agent.streamAgentMessage = streamAgentMessage;

      useAppStore.setState({
        resolvedLocale: 'zh-CN',
        currentProject: { projectId: '00001', name: 'Proj A', path: '/proj-a', type: 'novel' },
      } as never);
      useAppStore.setState({
        agentSessionId: 'sid-aborted',
        agentSessionStatus: 'aborted',
        activeSessionRunning: false,
        agentError: null,
        pendingAttachments: [],
        attachmentUploadStates: {},
        runOutcomeBySession: { 'sid-aborted': 'aborted' },
        agentMessages: [
          { id: 'u1', role: 'user', content: 'Draft scene 1', createdAt: 1000 },
          {
            id: 'a1',
            role: 'assistant',
            content: 'Partial output',
            createdAt: 1001,
            kind: 'aborted_partial',
          },
        ],
        agentRunStates: {
          'sid-other-running': {
            sessionId: 'sid-other-running',
            phase: 'running',
            projectPath: '/proj-a',
            updatedAt: Date.now(),
          },
        },
      } as never);

      render(
        <>
          <ReactiveAgentMessages />
          <AgentInput />
        </>,
      );
      expect(screen.getByTestId('agent-turn-stopped-line')).toBeInTheDocument();
      expect(screen.getByTestId('agent-composer-continue-btn')).toBeInTheDocument();

      let sent = true;
      await act(async () => {
        sent = await useAppStore.getState().sendAgentMessage('Keep going');
      });

      expect(sent).toBe(false);
      expect(streamAgentMessage).not.toHaveBeenCalled();
      const state = useAppStore.getState();
      expect(state.activeSessionRunning).toBe(false);
      expect(state.agentSessionStatus).toBe('aborted');
      expect(state.runOutcomeBySession['sid-aborted']).toBe('aborted');
      // Quiet stopped line & composer continue button remain visible after busy rejection
      expect(screen.getByTestId('agent-turn-stopped-line')).toBeInTheDocument();
      expect(screen.getByTestId('agent-composer-continue-btn')).toBeInTheDocument();
    });

    it('sets agentSessionStatus="error" (not stuck "running") when createAgentSession fails and clears back to "idle"', async () => {
      const createAgentSession = vi.fn(async () => {
        throw new Error('sqlite readonly');
      });
      const streamAgentMessage = vi.fn(async () => ({ status: 'ok' }));
      desktopBridge.agent.createAgentSession = createAgentSession;
      desktopBridge.agent.streamAgentMessage = streamAgentMessage;

      useAppStore.setState({
        resolvedLocale: 'zh-CN',
        currentProject: { projectId: '00001', name: 'Proj A', path: '/proj-a', type: 'novel' },
      } as never);
      useAppStore.setState({
        agentSessionId: null,
        agentSessionStatus: null,
        activeSessionRunning: false,
        agentError: null,
        agentMessages: [],
        agentRunStates: {},
      } as never);

      const { container } = render(<ReactiveAgentMessages />);

      let sent = true;
      await act(async () => {
        sent = await useAppStore.getState().sendAgentMessage('Start fresh session');
      });

      expect(sent).toBe(false);
      expect(createAgentSession).toHaveBeenCalledTimes(1);
      expect(streamAgentMessage).not.toHaveBeenCalled();

      const state = useAppStore.getState();
      expect(state.activeSessionRunning).toBe(false);
      expect(state.agentSessionStatus).toBe('error');
      expect(state.agentError).toContain('agent.sessionCreateFailed: sqlite readonly');
      // AgentMessages renders error banner, and does NOT show aborted stopped line
      expect(container.querySelector('.agent-message-error')).not.toBeNull();
      expect(screen.queryByTestId('agent-turn-stopped-line')).toBeNull();

      // clearAgentError cleanly returns 'error' -> 'idle'
      act(() => {
        useAppStore.getState().clearAgentError();
      });
      expect(useAppStore.getState().agentError).toBeNull();
      expect(useAppStore.getState().agentSessionStatus).toBe('idle');
    });

    it('succeeds normally when no busyRun is active and createAgentSession succeeds', async () => {
      const createAgentSession = vi.fn(async () => ({
        id: 'sid-new-ok',
        agentName: 'writer',
        projectPath: '/proj-a',
        status: 'idle',
        messages: [],
      }));
      const streamAgentMessage = vi.fn(async () => ({ status: 'ok' }));
      desktopBridge.agent.createAgentSession = createAgentSession;
      desktopBridge.agent.streamAgentMessage = streamAgentMessage;

      useAppStore.setState({
        resolvedLocale: 'zh-CN',
        currentProject: { projectId: '00001', name: 'Proj A', path: '/proj-a', type: 'novel' },
      } as never);
      useAppStore.setState({
        agentSessionId: null,
        agentSessionStatus: null,
        activeSessionRunning: false,
        agentError: null,
        agentMessages: [],
        agentRunStates: {},
      } as never);

      let sent = false;
      await act(async () => {
        sent = await useAppStore.getState().sendAgentMessage('Hello normal run');
      });

      expect(sent).toBe(true);
      expect(createAgentSession).toHaveBeenCalledTimes(1);
      expect(streamAgentMessage).toHaveBeenCalledTimes(1);
      expect(useAppStore.getState().agentSessionId).toBe('sid-new-ok');
      expect(useAppStore.getState().agentSessionStatus).toBe('running');
      expect(useAppStore.getState().agentError).toBeNull();
    });
  });
});
