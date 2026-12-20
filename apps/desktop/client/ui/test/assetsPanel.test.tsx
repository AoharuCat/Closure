/**
 * F9 (09-27-fluent2-media) behavior coverage for the asset library panel.
 *
 * States locked here (approved proposal §7.14/§9 — previously all conflated):
 * - directory read failure ≠ empty library ≠ filtered-empty ≠ no project ≠ loading;
 * - a failed thumbnail keeps filename + "show in folder" + retry, in grid AND
 *   list views, with a legal (non-nested) structure and a details path;
 * - save/delete failures keep the detail dialog open with local feedback;
 * - project switch discards the previous project's detail, library, filters;
 * - stale scans never overwrite the newest project's library;
 * - delete reports partial truth (record gone, file alive) and converges.
 *
 * CR-28: assertions use the exact en-US translated strings — never
 * `/assets.key|Fallback/` regexes, which also match the raw key and would let
 * a lost translation pass silently.
 */
import { cleanup, render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AssetsPanel } from '../src/features/assets/AssetsPanel';
import { useSafeDeleteStore } from '../src/features/safe-delete';
import { useAppStore } from '../src/shared/store/appStore';
import { useConfirmStore } from '../src/shared/store/confirmStore';
import { useToastStore } from '../src/shared/store/toastStore';

const PROJECT_A = 'C:/proj/a';
const ASSET = {
  assetId: 'asset-1',
  projectId: '00001',
  assetType: 'image',
  assetName: 'hero portrait',
  assetGroup: '',
  assetStatus: 'active' as const,
  relativePath: 'assets/images/hero portrait.png',
  version: 1,
  updatedAt: '2026-09-27T10:00:00.000Z',
};

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

// `shared/api/assets.ts` captures `window.orisonDesktop` at module load; the
// preload bridge isn't installed before modules evaluate in tests, so mock the
// module with a call-time forward (same seam pattern as imageGenEditor.test).
vi.mock('../src/shared/api/assets', () => ({
  readAssetsDirectory: (...args: any[]) =>
    (window as any).closureDesktop?.readAssetsDirectory(...args) ?? Promise.resolve([]),
  listAssets: (...args: any[]) =>
    (window as any).closureDesktop?.assets?.listAssets(...args) ?? Promise.resolve([]),
  upsertAsset: vi.fn(async () => undefined),
  updateAsset: (...args: any[]) => (window as any).closureDesktop.assets.updateAsset(...args),
  deleteAsset: (...args: any[]) => (window as any).closureDesktop.assets.deleteAsset(...args),
  deleteEntry: (...args: any[]) => (window as any).closureDesktop.fs.deleteEntry(...args),
  pathExists: (...args: any[]) => (window as any).closureDesktop.fs.pathExists(...args),
  saveBase64Image: (...args: any[]) => (window as any).closureDesktop.fs.saveBase64Image(...args),
  showItemInFolder: (...args: any[]) =>
    (window as any).closureDesktop.system.showItemInFolder(...args),
  importAssets: (...args: any[]) => (window as any).closureDesktop.assets.importAssets(...args),
}));

const FILE_TREE = [
  {
    name: 'hero portrait.png',
    path: '/hero portrait.png',
    isDir: false,
  },
];

function installBridge(overrides: Record<string, unknown> = {}) {
  const pick = (keys: string[]) =>
    Object.fromEntries(keys.filter((k) => k in overrides).map((k) => [k, overrides[k]]));
  (window as any).closureDesktop = {
    readAssetsDirectory: vi.fn(async () => [FILE_TREE[0]]),
    ...overrides,
    assets: {
      listAssets: vi.fn(async () => [ASSET]),
      updateAsset: vi.fn(async () => undefined),
      deleteAsset: vi.fn(async () => undefined),
      importAssets: vi.fn(async () => []),
      ...pick(['listAssets', 'updateAsset', 'deleteAsset', 'importAssets']),
      ...((overrides?.assets as Record<string, unknown> | undefined) ?? {}),
    },
    fs: {
      deleteEntry: vi.fn(async () => undefined),
      pathExists: vi.fn(async () => false),
      saveBase64Image: vi.fn(async () => ({})),
      ...pick(['deleteEntry', 'pathExists', 'saveBase64Image']),
      ...((overrides?.fs as Record<string, unknown> | undefined) ?? {}),
    },
    system: {
      showItemInFolder: vi.fn(),
      ...pick(['showItemInFolder']),
      ...((overrides?.system as Record<string, unknown> | undefined) ?? {}),
    },
  };
}

function dropFiles(container: HTMLElement, files: File[]) {
  fireEvent.drop(container.querySelector('.asset-panel')!, {
    dataTransfer: { files },
  });
}

describe('AssetsPanel', () => {
  beforeEach(() => {
    // Fluent MessageBar/Dropdown internals rely on ResizeObserver (jsdom gap).
    if (
      typeof (globalThis as unknown as { ResizeObserver?: unknown }).ResizeObserver === 'undefined'
    ) {
      (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    }
    localStorage.clear();
    useAppStore.setState({
      token: 'token-1',
      currentProject: {
        projectId: '00001',
        name: 'Assets Project',
        path: PROJECT_A,
        type: 'novel',
      },
    } as any);
    installBridge();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('shows a truthful no-project state instead of an empty library', async () => {
    useAppStore.setState({ currentProject: null } as any);
    render(<AssetsPanel />);
    expect(await screen.findByText('Open a project first.')).toBeTruthy();
  });

  it('shows a named loading state while the initial scan is in flight', async () => {
    // CR-2: the initial scan is a real state — never a blank group area.
    const scanning = createDeferred<any[]>();
    installBridge({
      readAssetsDirectory: vi.fn(() => scanning.promise),
      listAssets: vi.fn(async () => []),
    });
    render(<AssetsPanel />);

    // W7a：加载态迁共享 PanelLoading——文案是 role=status 的可访问名（不再是可见段落）。
    expect(await screen.findByRole('status', { name: 'Reading the asset library…' })).toBeTruthy();

    scanning.resolve([{ name: 'hero portrait.png', path: '/hero portrait.png', isDir: false }]);
    await waitFor(() => expect(screen.getByAltText('hero portrait')).toBeTruthy());
  });

  it('distinguishes a directory read failure from an empty library and offers retry', async () => {
    // Fail once, then recover — the retry button must bring the grid back.
    installBridge({
      readAssetsDirectory: vi
        .fn()
        .mockRejectedValueOnce(new Error('EACCES'))
        .mockResolvedValue([FILE_TREE[0]]),
    });
    render(<AssetsPanel />);

    expect(await screen.findByText('Failed to read the asset folder')).toBeTruthy();
    expect(screen.getByText('EACCES')).toBeTruthy();

    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByAltText('hero portrait')).toBeTruthy());
  });

  it('renders an empty library state distinct from a filtered empty state', async () => {
    installBridge({
      readAssetsDirectory: vi.fn(async () => []),
      listAssets: vi.fn(async () => []),
    });
    render(<AssetsPanel />);
    expect(await screen.findByText('No assets yet')).toBeTruthy();

    // With data but a non-matching search: filtered-empty + clear action.
    cleanup();
    installBridge();
    const { container } = render(<AssetsPanel />);
    expect(await screen.findByAltText('hero portrait')).toBeTruthy();
    await userEvent.type(screen.getByPlaceholderText('Search...'), 'zzz-no-match');
    expect(screen.getByText('No matching assets')).toBeTruthy();
    const filteredEmpty = container.querySelector(
      '[data-asset-state="filtered-empty"]',
    ) as HTMLElement;
    await userEvent.click(
      within(filteredEmpty).getByRole('button', { name: 'Clear search and filters' }),
    );
    await waitFor(() => expect(screen.getByAltText('hero portrait')).toBeTruthy());
  });

  it('shows the truly-empty state even when filters are active on an empty library', async () => {
    // CR-24: zero assets + active filter must NOT claim "no matching assets" —
    // nothing exists to match.
    installBridge({
      readAssetsDirectory: vi.fn(async () => []),
      listAssets: vi.fn(async () => []),
    });
    render(<AssetsPanel />);
    expect(await screen.findByText('No assets yet')).toBeTruthy();

    await userEvent.type(screen.getByPlaceholderText('Search...'), 'zzz');
    expect(screen.getByText('No assets yet')).toBeTruthy();
    expect(screen.queryByText('No matching assets')).toBeNull();
  });

  it('labels the view toggle as a view-mode group', async () => {
    // CR-25: the group label describes the whole group, not one button (SegmentedControl uses radiogroup).
    render(<AssetsPanel />);
    await screen.findByAltText('hero portrait');
    expect(screen.getByRole('radiogroup', { name: 'View mode' })).toBeTruthy();
  });

  it('renders bordered group filter chips with clean pressed-state toggling', async () => {
    const prevLocale = useAppStore.getState().resolvedLocale;
    useAppStore.setState({ resolvedLocale: 'zh-CN' } as any);
    try {
      render(<AssetsPanel />);
      await screen.findByAltText('hero portrait');
      const chipGroup = screen.getByRole('group', { name: '按分组筛选' });
      const sceneChip = within(chipGroup).getByRole('button', { name: '场景' });
      expect(sceneChip).toHaveClass('asset-chip');
      expect(sceneChip).toHaveAttribute('aria-pressed', 'false');
      await userEvent.click(sceneChip);
      expect(sceneChip).toHaveAttribute('aria-pressed', 'true');
      await userEvent.click(sceneChip);
      expect(sceneChip).toHaveAttribute('aria-pressed', 'false');
    } finally {
      useAppStore.setState({ resolvedLocale: prevLocale } as any);
    }
  });

  it('renders the same asset in grid and list views', async () => {
    render(<AssetsPanel />);
    expect(await screen.findByAltText('hero portrait')).toBeTruthy();
    expect(screen.getByAltText('hero portrait').closest('[data-asset-view="grid"]')).toBeTruthy();

    await userEvent.click(screen.getByRole('radio', { name: 'List view' }));
    expect(screen.getByAltText('hero portrait').closest('[data-asset-view="list"]')).toBeTruthy();
    expect(screen.getByText('hero portrait')).toBeTruthy();
  });

  it('keeps filename, location and retry when a thumbnail fails to load', async () => {
    render(<AssetsPanel />);
    const img = await screen.findByAltText('hero portrait');

    fireEvent.error(img);

    // The fallback keeps the failure label, the filename and all recovery
    // actions (CR-4 adds Details as the path to rename/delete).
    expect(await screen.findByText('Thumbnail failed to load')).toBeTruthy();
    expect(screen.getAllByText('hero portrait').length).toBeGreaterThan(0);
    expect(screen.getAllByRole('button', { name: 'Details' }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole('button', { name: 'Retry' }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole('button', { name: 'Show in Folder' }).length).toBeGreaterThan(0);

    // Retry remounts the image (cache-busting) and clears the failure state.
    await userEvent.click(screen.getAllByRole('button', { name: 'Retry' })[0]);
    await waitFor(() => expect(screen.getByAltText('hero portrait')).toBeTruthy());
  });

  it('opens the detail pane from a failed card so delete/rename stay reachable', async () => {
    // CR-4: the failed <article> card has no selectable surface — Details is
    // its only path into the docked detail pane (where Safe Delete/Rename live).
    installBridge({ listAssets: vi.fn(async () => []) });
    render(<AssetsPanel />);
    const img = await screen.findByAltText('hero portrait');
    fireEvent.error(img);

    await userEvent.click(await screen.findByRole('button', { name: 'Details' }));
    expect(await screen.findByTestId('asset-detail-pane')).toBeTruthy();
    expect(screen.getByTestId('asset-safe-delete-btn')).toBeTruthy();
  });

  it('renders failed list rows as plain articles with visible recovery actions', async () => {
    // CR-3: list rows keep the legal structure (a button inside the row button
    // is invalid DOM and double-fires) and the fallback actions stay visible.
    installBridge({ listAssets: vi.fn(async () => []) });
    const { container } = render(<AssetsPanel />);
    const img = await screen.findByAltText('hero portrait');
    fireEvent.error(img);

    await userEvent.click(screen.getByRole('radio', { name: 'List view' }));
    const failedRow = container.querySelector('[data-asset-row-failed="true"]') as HTMLElement;
    expect(failedRow).toBeTruthy();
    expect(container.querySelector('button button')).toBeNull();
    expect(within(failedRow).getByRole('button', { name: 'Details' })).toBeTruthy();
    expect(within(failedRow).getByRole('button', { name: 'Retry' })).toBeTruthy();
    expect(within(failedRow).getByRole('button', { name: 'Show in Folder' })).toBeTruthy();
  });

  it('opens the detail pane, saves metadata and reports save failures inline', async () => {
    render(<AssetsPanel />);
    await userEvent.click(await screen.findByAltText('hero portrait'));

    const pane = await screen.findByTestId('asset-detail-pane');
    expect(pane).toBeTruthy();

    // Save success persists metadata and keeps the docked detail pane open without error.
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect((window as any).closureDesktop.assets.updateAsset).toHaveBeenCalled(),
    );
    expect(screen.getByTestId('asset-detail-pane')).toBeTruthy();

    // Save failure keeps the detail pane open and surfaces the reason inline.
    cleanup();
    installBridge({
      updateAsset: vi.fn(async () => {
        throw new Error('db locked');
      }),
    });
    render(<AssetsPanel />);
    await userEvent.click(await screen.findByAltText('hero portrait'));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('db locked')).toBeTruthy();
    expect(screen.getByTestId('asset-detail-pane')).toBeTruthy();
  });

  it('reports a metadata save as failed when the project has no project id', async () => {
    // CR-6: without a project record the edit cannot persist — silently
    // closing the pane would drop it while claiming success.
    useAppStore.setState({
      currentProject: { name: 'No Id Project', path: PROJECT_A, type: 'novel' },
    } as any);
    render(<AssetsPanel />);
    await userEvent.click(await screen.findByAltText('hero portrait'));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(
      await screen.findByText('The current project has no project ID — metadata cannot be saved.'),
    ).toBeTruthy();
    expect((window as any).closureDesktop.assets.updateAsset).not.toHaveBeenCalled();
    expect(screen.getByTestId('asset-detail-pane')).toBeTruthy();
  });

  it('closes through the explicit close button', async () => {
    // CR-23: an explicit visible return, matching the preview pane.
    render(<AssetsPanel />);
    await userEvent.click(await screen.findByAltText('hero portrait'));
    expect(screen.getByTestId('asset-detail-pane')).toBeTruthy();

    await userEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByTestId('asset-detail-pane')).toBeNull());
  });

  it('asks before discarding unsaved detail edits on close', async () => {
    // CR-22: closing must not silently drop dirty name/group/summary.
    const requestConfirm = vi.fn().mockResolvedValue(false);
    useConfirmStore.setState({ requestConfirm } as any);
    render(<AssetsPanel />);
    await userEvent.click(await screen.findByAltText('hero portrait'));

    const nameField = screen.getByLabelText('Name') as HTMLInputElement;
    await userEvent.type(nameField, ' renamed');
    await userEvent.click(screen.getByRole('button', { name: 'Close' }));

    // Dirty close asks; declining keeps the pane (and the edit).
    expect(requestConfirm).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('asset-detail-pane')).toBeTruthy();
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('hero portrait renamed');

    useConfirmStore.setState({ requestConfirm: vi.fn().mockResolvedValue(true) } as any);
    await userEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByTestId('asset-detail-pane')).toBeNull());
  });

  it('routes delete through the SafeDelete coordinator and closes detail on completion', async () => {
    const openSafeDelete = vi.fn((req: { onCompleted?: () => void }) => {
      req.onCompleted?.();
    });
    const prevOpen = useSafeDeleteStore.getState().openSafeDelete;
    useSafeDeleteStore.setState({ openSafeDelete } as any);
    try {
      render(<AssetsPanel />);
      await userEvent.click(await screen.findByAltText('hero portrait'));
      await userEvent.click(screen.getByTestId('asset-safe-delete-btn'));

      expect(openSafeDelete).toHaveBeenCalledWith(
        expect.objectContaining({
          projectPath: PROJECT_A,
          target: expect.objectContaining({
            kind: 'visual_asset',
            id: 'asset-1',
            label: 'hero portrait',
          }),
        }),
      );
      await waitFor(() => expect(screen.queryByTestId('asset-detail-pane')).toBeNull());
    } finally {
      useSafeDeleteStore.setState({ openSafeDelete: prevOpen } as any);
    }
  });

  it('keeps the detail pane open when SafeDelete is cancelled without completion', async () => {
    const openSafeDelete = vi.fn();
    const prevOpen = useSafeDeleteStore.getState().openSafeDelete;
    useSafeDeleteStore.setState({ openSafeDelete } as any);
    try {
      render(<AssetsPanel />);
      await userEvent.click(await screen.findByAltText('hero portrait'));
      await userEvent.click(screen.getByTestId('asset-safe-delete-btn'));

      expect(openSafeDelete).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('asset-detail-pane')).toBeTruthy();
    } finally {
      useSafeDeleteStore.setState({ openSafeDelete: prevOpen } as any);
    }
  });

  it('never hard-deletes directly from the detail pane when SafeDelete is triggered', async () => {
    const openSafeDelete = vi.fn();
    const prevOpen = useSafeDeleteStore.getState().openSafeDelete;
    useSafeDeleteStore.setState({ openSafeDelete } as any);
    try {
      render(<AssetsPanel />);
      await userEvent.click(await screen.findByAltText('hero portrait'));
      await userEvent.click(screen.getByTestId('asset-safe-delete-btn'));

      expect(openSafeDelete).toHaveBeenCalledTimes(1);
      expect((window as any).closureDesktop.assets.deleteAsset).not.toHaveBeenCalled();
      expect((window as any).closureDesktop.fs.deleteEntry).not.toHaveBeenCalled();
    } finally {
      useSafeDeleteStore.setState({ openSafeDelete: prevOpen } as any);
    }
  });

  it('drops the previous library and filters on project switch', async () => {
    // CR-7: the old grid must not linger while the new project loads, and old
    // filters must not pin the new library into a bogus "no matches" state.
    const scanB = createDeferred<any[]>();
    const dirs: string[] = [];
    installBridge({
      readAssetsDirectory: vi.fn((dir: string) => {
        dirs.push(dir);
        return dir.startsWith(PROJECT_A) ? Promise.resolve([FILE_TREE[0]]) : scanB.promise;
      }),
      listAssets: vi.fn(async () => []),
    });
    render(<AssetsPanel />);
    await screen.findByAltText('hero portrait');

    useAppStore.setState({
      currentProject: { projectId: '00002', name: 'Project B', path: 'C:/proj/b', type: 'novel' },
    } as any);

    // Project B's scan is pending → the previous library is gone (loading).
    await waitFor(() =>
      expect(screen.getByRole('status', { name: 'Reading the asset library…' })).toBeTruthy(),
    );
    expect(screen.queryByAltText('hero portrait')).toBeNull();

    scanB.resolve([{ name: 'b-portrait.png', path: '/b-portrait.png', isDir: false }]);
    await waitFor(() => expect(screen.getByAltText('b-portrait')).toBeTruthy());
  });

  it('drops a stale project scan and keeps the newest project library', async () => {
    // CR-8 (SearchPanel pattern): only the latest loadAssets call commits —
    // a slow scan for a previous project must never overwrite the current one.
    const scanA = createDeferred<any[]>();
    const scanB = createDeferred<any[]>();
    const dirs: string[] = [];
    installBridge({
      readAssetsDirectory: vi.fn((dir: string) => {
        dirs.push(dir);
        return dir.startsWith(PROJECT_A) ? scanA.promise : scanB.promise;
      }),
      listAssets: vi.fn(async () => []),
    });
    render(<AssetsPanel />);
    await waitFor(() => expect(dirs.length).toBe(1));

    useAppStore.setState({
      currentProject: { projectId: '00002', name: 'Project B', path: 'C:/proj/b', type: 'novel' },
    } as any);
    await waitFor(() => expect(dirs.length).toBe(2));

    scanB.resolve([{ name: 'b-portrait.png', path: '/b-portrait.png', isDir: false }]);
    await waitFor(() => expect(screen.getByAltText('b-portrait')).toBeTruthy());

    // The slow project-A scan resolves late — its result must be dropped.
    scanA.resolve([{ name: 'hero portrait.png', path: '/hero portrait.png', isDir: false }]);
    await waitFor(() => expect(screen.queryByAltText('hero portrait')).toBeNull());
    expect(screen.getByAltText('b-portrait')).toBeTruthy();
  });

  it('counts and surfaces dropped duplicates instead of skipping silently', async () => {
    // CR-11: a same-name drop is counted and reported, not swallowed.
    const showToast = vi.fn();
    useToastStore.setState({ showToast } as any);
    installBridge({
      pathExists: vi.fn(async () => true),
    });
    const { container } = render(<AssetsPanel />);
    await screen.findByAltText('hero portrait');

    dropFiles(container, [new File(['x'], 'hero portrait.png', { type: 'image/png' })]);

    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(
        '1 file(s) skipped — a file with the same name already exists.',
        'warning',
      ),
    );
    expect((window as any).closureDesktop.fs.saveBase64Image).not.toHaveBeenCalled();
  });

  it('counts a zero-byte dropped file as failed instead of dropping it silently', async () => {
    // CR-12: an empty read is a failure with feedback, never a no-op.
    const showToast = vi.fn();
    useToastStore.setState({ showToast } as any);
    const { container } = render(<AssetsPanel />);
    await screen.findByAltText('hero portrait');

    dropFiles(container, [new File([''], 'empty.png', { type: 'image/png' })]);

    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith('Some dropped images failed to save', 'error'),
    );
    expect((window as any).closureDesktop.fs.saveBase64Image).not.toHaveBeenCalled();
  });

  it('stops writing dropped files when the project switches mid-drop', async () => {
    // CR-13: the remaining files must never land in the previous project's
    // assets directory.
    const showToast = vi.fn();
    useToastStore.setState({ showToast } as any);
    const saving = createDeferred<unknown>();
    let saveCalls = 0;
    installBridge({
      saveBase64Image: vi.fn(() => {
        saveCalls += 1;
        return saving.promise;
      }),
    });
    const { container } = render(<AssetsPanel />);
    await screen.findByAltText('hero portrait');

    dropFiles(container, [
      new File(['aaa'], 'a.png', { type: 'image/png' }),
      new File(['bbb'], 'b.png', { type: 'image/png' }),
    ]);

    // The first file is mid-save when the project switches.
    await waitFor(() => expect(saveCalls).toBe(1));
    useAppStore.setState({
      currentProject: { projectId: '00002', name: 'Project B', path: 'C:/proj/b', type: 'novel' },
    } as any);
    saving.resolve({
      relativePath: 'a.png',
      fullPath: 'C:/proj/a/assets/images/a.png',
      fileName: 'a.png',
    });

    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(
        'Project switched — the remaining dropped files were not imported.',
        'warning',
      ),
    );
    // The second file was never attempted.
    expect(saveCalls).toBe(1);
    expect((window as any).closureDesktop.fs.pathExists).toHaveBeenCalledTimes(1);
  });

  it("discards the previous project's selected detail on project switch", async () => {
    render(<AssetsPanel />);
    await userEvent.click(await screen.findByAltText('hero portrait'));
    expect(screen.getByTestId('asset-detail-pane')).toBeTruthy();

    useAppStore.setState({
      currentProject: {
        projectId: '00002',
        name: 'Project B',
        path: 'C:/proj/b',
        type: 'novel',
      },
    } as any);

    await waitFor(() => expect(screen.queryByTestId('asset-detail-pane')).toBeNull());
  });

  it('resolves every assets.* translation key in both zh-CN and en-US without raw key leakage or dead || fallbacks', async () => {
    const openSafeDelete = vi.fn();
    const prevOpen = useSafeDeleteStore.getState().openSafeDelete;
    useSafeDeleteStore.setState({ openSafeDelete } as any);

    try {
      // en-US check
      useAppStore.setState({ resolvedLocale: 'en-US' } as any);
      const { container } = render(<AssetsPanel />);
      await userEvent.click(await screen.findByAltText('hero portrait'));
      expect(screen.getByRole('heading', { name: 'Unified Visual Assets Center' })).toBeTruthy();
      expect(screen.getByRole('group', { name: 'Filter by group' })).toBeTruthy();
      await userEvent.click(screen.getByRole('button', { name: 'Safe Delete (Trash)' }));
      expect(openSafeDelete).toHaveBeenCalledWith(
        expect.objectContaining({
          projectPath: PROJECT_A,
          target: expect.objectContaining({
            kind: 'visual_asset',
            id: 'asset-1',
            label: 'hero portrait',
          }),
        }),
      );
      expect(container.textContent).not.toMatch(/\b(assets|common|nav)\.[a-zA-Z0-9_]+/);

      // zh-CN check
      cleanup();
      openSafeDelete.mockClear();
      useAppStore.setState({ resolvedLocale: 'zh-CN' } as any);
      const zhRender = render(<AssetsPanel />);
      await userEvent.click(await screen.findByAltText('hero portrait'));
      expect(screen.getByRole('heading', { name: '统一视觉资产中心' })).toBeTruthy();
      expect(screen.getByRole('group', { name: '按分组筛选' })).toBeTruthy();
      await userEvent.click(screen.getByRole('button', { name: '安全删除（回收站）' }));
      expect(openSafeDelete).toHaveBeenCalledWith(
        expect.objectContaining({
          projectPath: PROJECT_A,
          target: expect.objectContaining({
            kind: 'visual_asset',
            id: 'asset-1',
            label: 'hero portrait',
          }),
        }),
      );
      expect(zhRender.container.textContent).not.toMatch(/\b(assets|common|nav)\.[a-zA-Z0-9_]+/);
    } finally {
      useSafeDeleteStore.setState({ openSafeDelete: prevOpen } as any);
    }
  });

  it('percent-encodes #, ?, and % in asset thumbnail orison-file:/// URLs via resolveProjectCoverUrl', async () => {
    const specialName = 'scene #1?v=2%draft.png';
    installBridge({
      readAssetsDirectory: vi.fn(async () => [
        { name: specialName, path: `/${specialName}`, isDir: false },
      ]),
      listAssets: vi.fn(async () => [
        {
          ...ASSET,
          assetId: 'asset-special',
          assetName: 'Special Encoded Asset',
          relativePath: `assets/images/${specialName}`,
        },
      ]),
    });

    render(<AssetsPanel />);
    const img = (await screen.findByAltText('Special Encoded Asset')) as HTMLImageElement;
    expect(img.getAttribute('src')).toBe(
      'orison-file:///C:/proj/a/assets/images/scene%20%231%3Fv%3D2%25draft.png',
    );
  });
});
