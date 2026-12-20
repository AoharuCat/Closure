/** Explicit library enablement must never become mount/refresh/retry work or escape its displayed scope. */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  GlobalMaterialLibraryInitializationResult,
  GlobalMaterialLibraryStatus,
  MaterialSummary,
  ClosureDesktopApi,
} from '@closure/shared-contracts';

// Keep this seam independent of backend availability and unrelated application slices.
vi.mock('../src/shared/store/appStore', async () => {
  const { create } = await import('zustand');
  return { useAppStore: create(() => ({})) };
});
vi.mock('../src/features/materials/OnlineImportDialog', () => ({ OnlineImportDialog: () => null }));
vi.mock('../src/features/materials/ImportSourcePicker', () => ({ ImportSourcePicker: () => null }));
vi.mock('../src/features/materials/ProvenanceForm', () => ({ ProvenanceForm: () => null }));

import { MaterialsPage } from '../src/features/materials/MaterialsPage';
import { useAppStore } from '../src/shared/store/appStore';
import { useConfirmStore } from '../src/shared/store/confirmStore';
import { ConfirmDialog } from '../src/shared/components/ConfirmDialog';
import {
  getGlobalMaterialLibraryStatus,
  initializeGlobalMaterialLibrary,
} from '../src/shared/api/materials';
import { translate } from '../src/shared/i18n/useI18n';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
const initializable = {
  state: 'initializable',
  snapshotKey: 'exact:opaque/key-A',
  materialCount: 7,
} as const;
const status = vi.fn<() => Promise<GlobalMaterialLibraryStatus>>();
const initialize =
  vi.fn<(input: { snapshotKey: string }) => Promise<GlobalMaterialLibraryInitializationResult>>();
const loadList = vi.fn(async () => {});
const noop = vi.fn();
const project = { projectId: '00001', name: 'P1', path: 'C:/projects/A', type: 'novel' as const };
const row: MaterialSummary = {
  materialId: 'mat-retained',
  scope: 'global',
  projectId: null,
  name: 'Curated title',
  kind: 'prose',
  format: 'txt',
  medium: 'novel_text',
  tier: 'original',
  author: 'Author',
  lang: null,
  originDate: null,
  sourcePath: 'materials/retained.txt',
  status: 'ready',
  charCount: 50,
  chapterCount: 1,
  chapterMethod: 'manual',
  chapterConfidence: 'manual',
  scanned: false,
  nonUtf8: false,
  parseNotes: [],
  ingestedAt: '2026-10-27T00:00:00Z',
};

function mount() {
  return render(
    <>
      <MaterialsPage />
      <ConfirmDialog />
    </>,
  );
}
function action() {
  return screen.getByRole('button', { name: 'Enable global material library' });
}
async function preview() {
  await waitFor(() => expect(action()).toBeVisible());
}
function confirm(value: boolean) {
  act(() => useConfirmStore.getState().resolveConfirm(value));
}

beforeEach(() => {
  vi.clearAllMocks();
  status.mockReset().mockResolvedValue(initializable);
  initialize.mockReset().mockResolvedValue({ ok: true });
  const bridge = {
    assets: { getGlobalMaterialLibraryStatus: status, initializeGlobalMaterialLibrary: initialize },
  } satisfies Pick<
    ClosureDesktopApi,
    'getGlobalMaterialLibraryStatus' | 'initializeGlobalMaterialLibrary'
  >;
  Object.defineProperty(window, 'closureDesktop', {
    value: bridge,
    configurable: true,
    writable: true,
  });
  useConfirmStore.setState({ confirmOpen: false, confirmOptions: null, confirmResolve: null });
  useAppStore.setState({
    resolvedLocale: 'en-US',
    currentProject: project,
    materialsScope: 'global',
    materialsList: [row],
    materialsListLoading: false,
    materialsListError: null,
    materialsImporting: false,
    materialsImportProgress: null,
    materialsImportFeedback: null,
    materialDetailId: null,
    craftDistillLedgers: [],
    craftDistillProgress: {},
    loadMaterialsList: loadList,
    loadCraftDistillLedgers: noop,
    setMaterialsScope: (scope: 'global' | 'project') =>
      useAppStore.setState({ materialsScope: scope }),
    clearMaterialDetail: noop,
    loadMaterialDetail: noop,
    openFile: noop,
    setActivePage: noop,
    deleteMaterialById: noop,
    reingestMaterialById: noop,
    importMaterialFiles: noop,
    runCraftDistill: noop,
    openCraftForMaterial: noop,
    requestDeconMaterialPrefill: noop,
  } as unknown as Parameters<typeof useAppStore.setState>[0]);
});
afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, 'closureDesktop');
});

describe('real materials API bridge', () => {
  it('forwards status without input and the exact confirmed fingerprint and result', async () => {
    const result = { ok: false, error: 'stale-preview', message: 'Registry changed' } as const;
    initialize.mockResolvedValueOnce(result);
    expect(await getGlobalMaterialLibraryStatus()).toBe(initializable);
    expect(status).toHaveBeenCalledExactlyOnceWith();
    const input = Object.freeze({ snapshotKey: initializable.snapshotKey });
    expect(await initializeGlobalMaterialLibrary(input)).toBe(result);
    expect(initialize).toHaveBeenCalledExactlyOnceWith(input);
    expect(initialize.mock.calls[0]![0]).toBe(input);
  });
  it('reports absent bridge/methods instead of fabricating readiness', () => {
    Reflect.deleteProperty(window, 'closureDesktop');
    expect(() => getGlobalMaterialLibraryStatus()).toThrow('desktop bridge unavailable');
    expect(() => initializeGlobalMaterialLibrary({ snapshotKey: 'x' })).toThrow(
      'desktop bridge unavailable',
    );
    window.closureDesktop = {} as ClosureDesktopApi;
    expect(() => getGlobalMaterialLibraryStatus()).toThrow('desktop bridge unavailable');
    expect(() => initializeGlobalMaterialLibrary({ snapshotKey: 'x' })).toThrow(
      'desktop bridge unavailable',
    );
  });
});

describe('explicit current-scope initialization', () => {
  it.each([true, false])(
    'CR241 replacement confirmation remains operational (%s), settles only the old wait and allows later initialization',
    async (acceptReplacement) => {
      mount();
      await preview();
      fireEvent.click(action());
      const oldResolver = useConfirmStore.getState().confirmResolve!;
      let replacement!: Promise<boolean>;
      act(() => {
        replacement = useConfirmStore.getState().requestConfirm({
          title: 'Replacement action',
          message: 'Keep this confirmation operational',
          confirmLabel: 'Accept replacement',
          cancelLabel: 'Cancel replacement',
        });
      });
      const newResolver = useConfirmStore.getState().confirmResolve!;
      expect(newResolver).not.toBe(oldResolver);
      await waitFor(() =>
        expect(document.querySelector('section[aria-busy]')).toHaveAttribute('aria-busy', 'false'),
      );
      expect(useConfirmStore.getState().confirmOpen).toBe(true);
      expect(useConfirmStore.getState().confirmResolve).toBe(newResolver);
      act(() => oldResolver(true));
      expect(initialize).not.toHaveBeenCalled();
      fireEvent.click(
        within(screen.getByRole('alertdialog')).getByRole('button', {
          name: acceptReplacement ? 'Accept replacement' : 'Cancel replacement',
        }),
      );
      await expect(replacement).resolves.toBe(acceptReplacement);
      await preview();
      fireEvent.click(action());
      confirm(true);
      await waitFor(() =>
        expect(initialize).toHaveBeenCalledExactlyOnceWith({
          snapshotKey: initializable.snapshotKey,
        }),
      );
    },
  );
  const expectReingestState = (expectedDisabled: boolean) => {
    const moreBtn = document.querySelector<HTMLElement>('[data-materials-more-menu="true"]');
    expect(moreBtn).not.toBeNull();
    fireEvent.click(moreBtn!);
    const item = screen.getByRole('menuitem', { name: 'Re-ingest' });
    if (expectedDisabled) expect(item).toHaveAttribute('aria-disabled', 'true');
    else expect(item).not.toHaveAttribute('aria-disabled', 'true');
    fireEvent.keyDown(item, { key: 'Escape' });
  };
  it('mount and explicit refresh only read; retained list stays readable and processing is disabled', async () => {
    mount();
    await preview();
    expect(screen.getByText('Curated title')).toBeVisible();
    expectReingestState(true);
    expect(screen.getByRole('button', { name: 'Browse files…' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await preview();
    expect(status).toHaveBeenCalledTimes(2);
    expect(initialize).not.toHaveBeenCalled();
  });
  it('confirmation discloses the actual status count and history limits; cancel writes nothing and restores focus', async () => {
    mount();
    await preview();
    const trigger = action();
    trigger.focus();
    fireEvent.click(trigger);
    const options = useConfirmStore.getState().confirmOptions!;
    expect(options.message).toContain('7 materials');
    expect(options.message).toContain('earlier processing history cannot be recovered');
    expect(options.message).toContain('will not be reprocessed');
    confirm(false);
    await waitFor(() => expect(action()).toBeEnabled());
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(initialize).not.toHaveBeenCalled();
  });
  it('submits once with the exact key, remains busy, then verifies readiness and refreshes the list', async () => {
    const pending = deferred<GlobalMaterialLibraryInitializationResult>();
    initialize.mockReturnValueOnce(pending.promise);
    mount();
    await preview();
    const trigger = action();
    trigger.focus();
    fireEvent.click(trigger);
    const resolve = useConfirmStore.getState().confirmResolve!;
    fireEvent.click(
      within(screen.getByRole('alertdialog')).getByRole('button', {
        name: 'Enable global material library',
      }),
    );
    act(() => resolve(true));
    await waitFor(() => expect(initialize).toHaveBeenCalledTimes(1));
    expect(initialize).toHaveBeenCalledWith({ snapshotKey: initializable.snapshotKey });
    const busy = screen.getByRole('button', { name: 'Enabling…' });
    expect(busy).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(busy);
    expect(initialize).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('Global library available')).toBeNull();
    status.mockResolvedValueOnce({ state: 'ready' });
    await act(async () => pending.resolve({ ok: true }));
    await waitFor(() => expect(screen.getByText('Global library available')).toBeVisible());
    await waitFor(() =>
      expect(screen.getByRole('region', { name: 'Enable global material library' })).toHaveFocus(),
    );
    expect(status).toHaveBeenCalledTimes(2);
    expect(loadList).toHaveBeenLastCalledWith(true);
    expectReingestState(false);
    expect(screen.getByText('Curated title')).toBeVisible();
  });
  it.each(['scope', 'project'] as const)(
    'latches %s A→B→A and dismisses the old confirmation without initializing',
    async (kind) => {
      mount();
      await preview();
      fireEvent.click(action());
      const staleResolve = useConfirmStore.getState().confirmResolve!;
      act(() => {
        if (kind === 'scope') {
          useAppStore.setState({ materialsScope: 'project' });
          useAppStore.setState({ materialsScope: 'global' });
        } else {
          useAppStore.setState({
            currentProject: { ...project, projectId: '00002', path: 'C:/projects/B' },
          });
          useAppStore.setState({ currentProject: project });
        }
        staleResolve(true);
      });
      await waitFor(() => expect(useConfirmStore.getState().confirmOpen).toBe(false));
      await preview();
      expect(status).toHaveBeenCalledTimes(2);
      expect(initialize).not.toHaveBeenCalled();
    },
  );
  it('unmount cancels only its own pending confirmation', async () => {
    const view = mount();
    await preview();
    fireEvent.click(action());
    const resolve = useConfirmStore.getState().confirmResolve!;
    view.unmount();
    act(() => resolve(true));
    expect(useConfirmStore.getState().confirmOpen).toBe(false);
    expect(initialize).not.toHaveBeenCalled();
  });
  it('does not cancel a different confirmation when its page unmounts', async () => {
    const view = mount();
    await preview();
    fireEvent.click(action());
    let other!: Promise<boolean>;
    act(() => {
      other = useConfirmStore
        .getState()
        .requestConfirm({ title: 'Other', message: 'Other action' });
    });
    const resolver = useConfirmStore.getState().confirmResolve;
    view.unmount();
    expect(useConfirmStore.getState().confirmResolve).toBe(resolver);
    confirm(false);
    await expect(other).resolves.toBe(false);
  });
  it.each(['unmount', 'scope-ABA', 'project-ABA'] as const)(
    'ignores a late successful initialization after %s',
    async (kind) => {
      const pending = deferred<GlobalMaterialLibraryInitializationResult>();
      initialize.mockReturnValueOnce(pending.promise);
      const view = mount();
      await preview();
      fireEvent.click(action());
      confirm(true);
      await waitFor(() => expect(initialize).toHaveBeenCalledTimes(1));
      if (kind === 'unmount') view.unmount();
      else
        act(() => {
          if (kind === 'scope-ABA') {
            useAppStore.setState({ materialsScope: 'project' });
            useAppStore.setState({ materialsScope: 'global' });
          } else {
            useAppStore.setState({ currentProject: null });
            useAppStore.setState({ currentProject: project });
          }
        });
      const readsBefore = status.mock.calls.length;
      const loadsBefore = loadList.mock.calls.length;
      await act(async () => pending.resolve({ ok: true }));
      expect(status).toHaveBeenCalledTimes(readsBefore);
      expect(loadList).toHaveBeenCalledTimes(loadsBefore);
      expect(screen.queryByText('Global library available')).toBeNull();
    },
  );
  it('overlapping status reads cannot overwrite the latest recovery result', async () => {
    const old = deferred<GlobalMaterialLibraryStatus>();
    status.mockReturnValueOnce(old.promise);
    mount();
    status.mockResolvedValueOnce({
      state: 'recovery-required',
      message: 'Existing journal needs verification',
    });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() =>
      expect(screen.getByText(/Existing journal needs verification/)).toBeVisible(),
    );
    await act(async () => old.resolve(initializable));
    expect(screen.queryByRole('button', { name: 'Enable global material library' })).toBeNull();
    expect(screen.getByText('Curated title')).toBeVisible();
    expect(initialize).not.toHaveBeenCalled();
  });
  it('a batched scope A→B→A reads a fresh preview and cannot reuse the late old fingerprint', async () => {
    const old = deferred<GlobalMaterialLibraryStatus>();
    status.mockReturnValueOnce(old.promise).mockResolvedValueOnce({
      state: 'initializable',
      snapshotKey: 'fresh-key-B',
      materialCount: 11,
    });
    mount();
    act(() => {
      useAppStore.setState({ materialsScope: 'project' });
      useAppStore.setState({ materialsScope: 'global' });
    });
    await preview();
    await act(async () => old.resolve(initializable));
    fireEvent.click(action());
    expect(useConfirmStore.getState().confirmOptions?.message).toContain('11 materials');
    expect(initialize).not.toHaveBeenCalled();
    confirm(true);
    await waitFor(() =>
      expect(initialize).toHaveBeenCalledExactlyOnceWith({ snapshotKey: 'fresh-key-B' }),
    );
  });
  it.each(['stale-preview', 'not-initializable', 'initialization-failed'] as const)(
    'preserves %s and the list without automatic retry or status refresh',
    async (error) => {
      initialize.mockResolvedValueOnce({ ok: false, error, message: `Specific reason: ${error}` });
      mount();
      await preview();
      fireEvent.click(action());
      confirm(true);
      await waitFor(() =>
        expect(screen.getByText(new RegExp(`Specific reason: ${error}`))).toBeVisible(),
      );
      expect(initialize).toHaveBeenCalledTimes(1);
      expect(status).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole('button', { name: 'Enable global material library' })).toBeNull();
      expect(screen.getByText('Curated title')).toBeVisible();
      expectReingestState(true);
    },
  );
  it('preserves a rejected invocation and refresh failure, without claiming success', async () => {
    initialize.mockRejectedValueOnce(new Error('Reservation interrupted'));
    mount();
    await preview();
    fireEvent.click(action());
    confirm(true);
    await waitFor(() => expect(screen.getByText(/Reservation interrupted/)).toBeVisible());
    status.mockRejectedValueOnce(new Error('Registry unavailable'));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(screen.getByText(/Registry unavailable/)).toBeVisible());
    expect(initialize).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Curated title')).toBeVisible();
  });
  it('successful admission with an unreadable status refresh does not enable processing', async () => {
    mount();
    await preview();
    status.mockRejectedValueOnce(new Error('Read after enable failed'));
    fireEvent.click(action());
    confirm(true);
    await waitFor(() => expect(screen.getByText(/Read after enable failed/)).toBeVisible());
    expect(screen.queryByText('Global library available')).toBeNull();
    expectReingestState(true);
    expect(loadList).toHaveBeenLastCalledWith(true);
  });
  it('keeps readable rows when a list refresh fails', async () => {
    useAppStore.setState({ materialsListError: 'List refresh interrupted' });
    mount();
    await preview();
    expect(screen.getByText(/List refresh interrupted/)).toBeVisible();
    expect(screen.getByText('Curated title')).toBeVisible();
  });
  it('project lane makes no global status or initialization call', async () => {
    useAppStore.setState({ materialsScope: 'project' });
    mount();
    expect(status).not.toHaveBeenCalled();
    expect(initialize).not.toHaveBeenCalled();
  });
  it('ready also admits a qualified inert candidate without implying adoption or initializing on reads', async () => {
    status.mockResolvedValue({ state: 'ready' });
    mount();
    await waitFor(() => expect(screen.getByText('Global library available')).toBeVisible());
    expect(action).toThrow();
    expectReingestState(false);
    expect(screen.getByRole('button', { name: 'Browse files…' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(status).toHaveBeenCalledTimes(2));
    expect(initialize).not.toHaveBeenCalled();
    expect(screen.queryByText(/enabled|corrupt|recovery/i)).toBeNull();
  });
  it('completion never moves focus away from another current control', async () => {
    const pending = deferred<GlobalMaterialLibraryInitializationResult>();
    initialize.mockReturnValueOnce(pending.promise);
    mount();
    await preview();
    const trigger = action();
    trigger.focus();
    fireEvent.click(trigger);
    confirm(true);
    await waitFor(() => expect(initialize).toHaveBeenCalledTimes(1));
    // The shared dialog restores the trigger on its closing animation frame.
    // Establish a subsequent author focus move before testing this operation's completion.
    await waitFor(() => expect(trigger).toHaveFocus());
    const other = screen.getByRole('button', { name: 'Open derived .md' });
    other.focus();
    expect(other).toHaveFocus();
    status.mockResolvedValueOnce({ state: 'ready' });
    await act(async () => pending.resolve({ ok: true }));
    await waitFor(() => expect(screen.getByText('Global library available')).toBeVisible());
    expect(other).toHaveFocus();
  });
});

it('all new library messages resolve in both supported locales', () => {
  for (const locale of ['en-US', 'zh-CN'] as const) {
    for (const name of [
      'title',
      'loading',
      'unavailable',
      'enable',
      'busy',
      'ready',
      'confirm',
      'failed',
      'recovery',
    ]) {
      const key = `materials.library.${name}`;
      expect(translate(locale, key, { count: 7, message: 'reason' })).not.toBe(key);
    }
    for (const key of ['materials.chapter.separator', 'materials.import.entrySeparator']) {
      expect(
        translate(locale, key, {
          method: 'method',
          confidence: 'confidence',
          name: 'name',
          reason: 'reason',
        }),
      ).not.toBe(key);
    }
  }
});
