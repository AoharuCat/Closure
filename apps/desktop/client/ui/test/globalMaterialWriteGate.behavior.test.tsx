/** CR242: an entry-button gate must reach already mounted formal-write handlers without losing drafts. */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Suspense, startTransition, useLayoutEffect, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  Material,
  MaterialSummary,
  MaterialsImportOnlineResult,
  ClosureDesktopApi,
} from '@closure/shared-contracts';
vi.mock('../src/shared/store/appStore', async () => {
  const { create } = await import('zustand');
  return { useAppStore: create(() => ({})) };
});
import { MaterialsPage } from '../src/features/materials/MaterialsPage';
import { ProvenanceForm } from '../src/features/materials/ProvenanceForm';
import { OnlineImportDialog } from '../src/features/materials/OnlineImportDialog';
import { useAppStore } from '../src/shared/store/appStore';
import { useConfirmStore } from '../src/shared/store/confirmStore';
import { useCraftStore } from '../src/shared/store/craftStore';
import { useDeconStore } from '../src/shared/store/deconStore';
import { useMaterialsStore } from '../src/shared/store/materialsStore';
import { updateMaterialName, updateMaterialProvenance } from '../src/shared/api/materials';
import { translate } from '../src/shared/i18n/useI18n';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}
const project = {
  projectId: '00001',
  name: 'Project A',
  path: 'C:/projects/A',
  type: 'novel' as const,
};
const material: Material = {
  materialId: 'mat-retained',
  scope: 'global',
  projectId: null,
  kind: 'prose',
  name: 'Curated title',
  format: 'txt',
  provenance: {
    medium: 'novel_text',
    tier: 'original',
    sourcePath: 'materials/retained.txt',
    via: 'direct-read',
    extractor: 'builtin-text',
    ingestedAt: '2026-10-27T00:00:00Z',
    author: 'Original author',
    lang: null,
    originDate: null,
    description: 'Preserved description',
    url: null,
  },
  quality: {
    ok: true,
    scanned: false,
    nonUtf8: false,
    parseNotes: [],
    charCount: 50,
    chapterDetection: { method: 'manual', confidence: 'manual', matchedFormats: [] },
  },
  chapters: [],
  chunkSpans: [],
  contentHash: `sha256:${'a'.repeat(64)}`,
  status: 'ready',
};
const summary: MaterialSummary = {
  materialId: material.materialId,
  scope: 'global',
  projectId: null,
  kind: 'prose',
  name: material.name,
  format: 'txt',
  medium: 'novel_text',
  tier: 'original',
  author: 'Original author',
  lang: null,
  originDate: null,
  sourcePath: material.provenance.sourcePath,
  status: 'ready',
  charCount: 50,
  chapterCount: 0,
  chapterMethod: 'manual',
  chapterConfidence: 'manual',
  scanned: false,
  nonUtf8: false,
  parseNotes: [],
  ingestedAt: material.provenance.ingestedAt,
};
const status = vi.fn<ClosureDesktopApi['getGlobalMaterialLibraryStatus']>();
const nameSave = vi.fn<ClosureDesktopApi['updateMaterialName']>();
const provenanceSave = vi.fn<ClosureDesktopApi['updateMaterialProvenance']>();
const onlineImport = vi.fn<ClosureDesktopApi['importOnlineMaterial']>();
const search = vi.fn<ClosureDesktopApi['searchOnlineSources']>();
const loadList = vi.fn(async () => {});
const noop = vi.fn();
const initialize = vi.fn();
const imported: MaterialsImportOnlineResult = {
  ok: true,
  materialId: 'online-one',
  outcome: 'registered',
  name: 'Imported page',
  sourcePath: 'materials/online/one.md',
  truncated: false,
};

function field(name: string) {
  return document.querySelector<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(
    `[data-provenance-field="${name}"]`,
  )!;
}
function onlineUrl() {
  return document.querySelector<HTMLInputElement>('[data-online-url-input]')!;
}
function scopeSelect() {
  return document.querySelector<HTMLSelectElement>('[data-online-scope]')!;
}
function urlButton() {
  return document.querySelector<HTMLButtonElement>('[data-online-import="url"]')!;
}

beforeEach(() => {
  vi.clearAllMocks();
  status.mockReset().mockResolvedValue({ state: 'ready' });
  nameSave.mockReset().mockResolvedValue({ ok: true, material });
  provenanceSave.mockReset().mockResolvedValue({ ok: true, material });
  onlineImport.mockReset().mockResolvedValue(imported);
  search.mockReset().mockResolvedValue([
    { title: 'One', url: 'https://example.test/one', snippet: 'First', source: 'web' },
    { title: 'Two', url: 'https://example.test/two', snippet: 'Second', source: 'web' },
  ]);
  const bridge = {
    assets: {
      getGlobalMaterialLibraryStatus: status,
      initializeGlobalMaterialLibrary: initialize,
      updateMaterialName: nameSave,
      updateMaterialProvenance: provenanceSave,
      importOnlineMaterial: onlineImport,
      searchOnlineSources: search,
    },
  } satisfies Pick<
    ClosureDesktopApi,
    | 'getGlobalMaterialLibraryStatus'
    | 'initializeGlobalMaterialLibrary'
    | 'updateMaterialName'
    | 'updateMaterialProvenance'
    | 'importOnlineMaterial'
    | 'searchOnlineSources'
  >;
  Object.defineProperty(window, 'closureDesktop', {
    value: bridge,
    configurable: true,
    writable: true,
  });
  useAppStore.setState({
    resolvedLocale: 'en-US',
    currentProject: project,
    openFile: noop,
    setActivePage: noop,
  } as unknown as Parameters<typeof useAppStore.setState>[0]);
  useMaterialsStore.setState({
    materialsScope: 'global',
    materialsList: [summary],
    materialsListLoading: false,
    materialsListError: null,
    materialsImporting: false,
    materialsImportProgress: null,
    materialsImportFeedback: null,
    materialDetailId: material.materialId,
    materialDetail: {
      material,
      derivedAbsPath: 'C:/library/retained.md',
      sourceAbsPath: 'C:/library/retained.txt',
    },
    materialDetailLoading: false,
    materialDetailError: null,
    loadMaterialsList: loadList,
    loadMaterialDetail: noop,
    clearMaterialDetail: noop,
    setMaterialsScope: (scope: 'global' | 'project') =>
      useMaterialsStore.setState({ materialsScope: scope }),
    deleteMaterialById: noop,
    reingestMaterialById: noop,
    importMaterialFiles: noop,
    patchMaterialProvenance: (
      materialId: string,
      patch: Parameters<ClosureDesktopApi['updateMaterialProvenance']>[0]['patch'],
    ) => updateMaterialProvenance({ materialId, patch }),
    updateMaterialName: (materialId: string, name: string) =>
      updateMaterialName({ materialId, name }),
  } as unknown as Parameters<typeof useMaterialsStore.setState>[0]);
  useCraftStore.setState({
    craftDistillLedgers: [],
    craftDistillProgress: {},
    loadCraftDistillLedgers: noop,
    runCraftDistill: noop,
    openCraftForMaterial: noop,
  } as unknown as Parameters<typeof useCraftStore.setState>[0]);
  useDeconStore.setState({
    requestDeconMaterialPrefill: noop,
  } as unknown as Parameters<typeof useDeconStore.setState>[0]);
});
afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, 'closureDesktop');
});

describe('CR242 provenance write gate', () => {
  it('page propagates unavailable global state into an expanded readable metadata form', async () => {
    status.mockResolvedValue({ state: 'initializable', snapshotKey: 'legacy', materialCount: 1 });
    render(<MaterialsPage />);
    await waitFor(() => expect(field('name')).toHaveValue('Curated title'));
    fireEvent.change(field('name'), { target: { value: 'Local title draft' } });
    fireEvent.blur(field('name'));
    fireEvent.change(field('author'), { target: { value: 'Local author draft' } });
    fireEvent.blur(field('author'));
    expect(nameSave).not.toHaveBeenCalled();
    expect(provenanceSave).not.toHaveBeenCalled();
    expect(field('name')).toHaveValue('Local title draft');
    expect(field('author')).toHaveValue('Local author draft');
    expect(screen.getByText(/edits remain in this form/)).toBeVisible();
    expect(screen.getByText('Curated title')).toBeVisible();
  });
  it('mounted form blocks blur and discrete writes, preserving drafts, focus and error until an explicit later save', async () => {
    const view = render(<ProvenanceForm materialId={material.materialId} writesDisabled={false} />);
    await waitFor(() => expect(field('name')).toHaveValue(material.name));
    fireEvent.change(field('author'), { target: { value: 'Unsubmitted author' } });
    field('author').focus();
    useMaterialsStore.setState({ materialDetailError: 'Previous detail error' });
    view.rerender(<ProvenanceForm materialId={material.materialId} writesDisabled />);
    expect(field('author')).toHaveFocus();
    fireEvent.blur(field('author'));
    fireEvent.change(field('name'), { target: { value: '' } });
    fireEvent.blur(field('name'));
    fireEvent.change(field('medium'), { target: { value: 'criticism' } });
    fireEvent.change(field('tier'), { target: { value: 'community' } });
    expect(nameSave).not.toHaveBeenCalled();
    expect(provenanceSave).not.toHaveBeenCalled();
    expect(field('name')).toHaveValue('');
    expect(field('medium')).toHaveValue('criticism');
    expect(field('tier')).toHaveValue('community');
    expect(screen.getByText(/Previous detail error/)).toBeVisible();
    view.rerender(<ProvenanceForm materialId={material.materialId} writesDisabled={false} />);
    expect(provenanceSave).not.toHaveBeenCalled();
    fireEvent.blur(field('author'));
    await waitFor(() =>
      expect(provenanceSave).toHaveBeenCalledExactlyOnceWith({
        materialId: material.materialId,
        patch: { author: 'Unsubmitted author' },
      }),
    );
  });
  it('project form keeps ordinary save behavior while the global library is unavailable', async () => {
    useMaterialsStore.setState({
      materialsScope: 'project',
      materialsList: [{ ...summary, scope: 'project', projectId: project.projectId }],
      materialDetail: {
        material: { ...material, scope: 'project', projectId: project.projectId },
        derivedAbsPath: null,
        sourceAbsPath: null,
      },
    });
    render(<MaterialsPage />);
    await waitFor(() => expect(field('name')).toHaveValue(material.name));
    fireEvent.change(field('name'), { target: { value: 'Project title' } });
    fireEvent.blur(field('name'));
    await waitFor(() =>
      expect(nameSave).toHaveBeenCalledExactlyOnceWith({
        materialId: material.materialId,
        name: 'Project title',
      }),
    );
    expect(status).not.toHaveBeenCalled();
  });
});

describe('CR242 mounted online import write gate', () => {
  it('CR244 a suspended speculative unblock cannot admit the next URL after availability committed blocked', async () => {
    const first = deferred<MaterialsImportOnlineResult>();
    onlineImport.mockReturnValueOnce(first.promise);
    const suspended = new Promise<void>(() => {});
    const committed: boolean[] = [];
    let suspendedAttempts = 0;
    let updateMode!: (mode: { blocked: boolean; suspend: boolean }) => void;
    function CommitWitness({ blocked }: { blocked: boolean }) {
      useLayoutEffect(() => {
        committed.push(blocked);
      }, [blocked]);
      return null;
    }
    function SuspendAfterDialog({ active }: { active: boolean }) {
      if (active) {
        suspendedAttempts++;
        throw suspended;
      }
      return null;
    }
    function Harness() {
      const [mode, setMode] = useState({ blocked: false, suspend: false });
      updateMode = setMode;
      return (
        <Suspense fallback={<span data-suspended-fallback="true" />}>
          <OnlineImportDialog onClose={noop} globalWritesDisabled={mode.blocked} />
          <CommitWitness blocked={mode.blocked} />
          <SuspendAfterDialog active={mode.suspend} />
        </Suspense>
      );
    }
    render(<Harness />);
    fireEvent.click(document.querySelector('[data-online-tab="search"]')!);
    fireEvent.change(document.querySelector('[data-online-query]')!, {
      target: { value: 'two sources' },
    });
    fireEvent.click(document.querySelector('[data-online-search]')!);
    await waitFor(() =>
      expect(document.querySelectorAll('[data-online-hit-check]')).toHaveLength(2),
    );
    document.querySelectorAll('[data-online-hit-check]').forEach((node) => fireEvent.click(node));
    fireEvent.click(document.querySelector('[data-online-import="batch"]')!);
    await waitFor(() => expect(onlineImport).toHaveBeenCalledTimes(1));
    act(() => updateMode({ blocked: true, suspend: false }));
    expect(committed).toEqual([false, true]);
    expect(document.querySelector('[data-online-global-unavailable]')).toBeVisible();
    try {
      await act(async () => {
        startTransition(() => updateMode({ blocked: false, suspend: true }));
      });
      // The real dialog renders before the following sibling suspends this transition.
      expect(suspendedAttempts).toBeGreaterThan(0);
      expect(committed).toEqual([false, true]);
      expect(document.querySelector('[data-suspended-fallback]')).toBeNull();
      expect(document.querySelector('[data-online-global-unavailable]')).toBeVisible();
      await act(async () => first.resolve(imported));
      expect(onlineImport).toHaveBeenCalledExactlyOnceWith({
        url: 'https://example.test/one',
        scope: 'global',
        category: 'other',
      });
      expect(screen.getByText('Imported page')).toBeVisible();
      expect(committed.at(-1)).toBe(true);
      expect(document.querySelectorAll('[data-online-hit-check]:checked')).toHaveLength(2);
    } finally {
      // Urgent committed state abandons the unresolved speculative transition.
      act(() => updateMode({ blocked: true, suspend: false }));
    }
    expect(document.querySelector('[data-online-global-unavailable]')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Close' })).toBeEnabled();
  });
  it('page passes changed availability into an already open dialog, keeping URL/focus/cancel and blocking Enter submission', async () => {
    render(<MaterialsPage />);
    const open = screen.getByRole('button', { name: 'Import online' });
    await waitFor(() => expect(open).toBeEnabled());
    fireEvent.click(open);
    await waitFor(() => expect(onlineUrl()).toBeEnabled());
    fireEvent.change(onlineUrl(), { target: { value: 'https://example.test/retained' } });
    onlineUrl().focus();
    status.mockResolvedValue({ state: 'recovery-required', message: 'Needs recovery' });
    act(() =>
      useAppStore.setState({
        currentProject: { ...project, projectId: '00002', path: 'C:/projects/B' },
      }),
    );
    await waitFor(() => expect(urlButton()).toBeDisabled());
    fireEvent.keyDown(onlineUrl(), { key: 'Enter' });
    expect(onlineImport).not.toHaveBeenCalled();
    expect(onlineUrl()).toHaveValue('https://example.test/retained');
    expect(onlineUrl()).toHaveFocus();
    expect(document.querySelector('[data-online-global-unavailable]')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(document.querySelector('[data-online-dialog]')).toBeNull());
  });
  it('blocked global URL import leaves inputs editable and supports closing', () => {
    const close = vi.fn();
    render(<OnlineImportDialog onClose={close} globalWritesDisabled />);
    fireEvent.change(onlineUrl(), { target: { value: 'https://example.test/one' } });
    fireEvent.keyDown(onlineUrl(), { key: 'Enter' });
    fireEvent.click(urlButton());
    expect(onlineImport).not.toHaveBeenCalled();
    expect(onlineUrl()).toBeEnabled();
    expect(onlineUrl()).toHaveValue('https://example.test/one');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(close).toHaveBeenCalledTimes(1);
  });
  it('unavailable global writes do not block search/read/selection, but block selected imports', async () => {
    render(<OnlineImportDialog onClose={noop} globalWritesDisabled />);
    fireEvent.click(document.querySelector('[data-online-tab="search"]')!);
    fireEvent.change(document.querySelector('[data-online-query]')!, {
      target: { value: 'retained query' },
    });
    fireEvent.click(document.querySelector('[data-online-search]')!);
    await waitFor(() => expect(screen.getByText('One')).toBeVisible());
    fireEvent.click(document.querySelector('[data-online-hit-check]')!);
    const batch = document.querySelector<HTMLButtonElement>('[data-online-import="batch"]')!;
    expect(batch).toBeDisabled();
    fireEvent.click(batch);
    expect(search).toHaveBeenCalledExactlyOnceWith({ query: 'retained query' });
    expect(onlineImport).not.toHaveBeenCalled();
    expect(document.querySelector('[data-online-query]')).toHaveValue('retained query');
    expect(document.querySelector('[data-online-hit-check]')).toBeChecked();
  });
  it('already mounted batch stops before another formal import when global availability changes', async () => {
    const first = deferred<MaterialsImportOnlineResult>();
    onlineImport.mockReturnValueOnce(first.promise);
    const view = render(<OnlineImportDialog onClose={noop} globalWritesDisabled={false} />);
    fireEvent.click(document.querySelector('[data-online-tab="search"]')!);
    fireEvent.change(document.querySelector('[data-online-query]')!, {
      target: { value: 'two sources' },
    });
    fireEvent.click(document.querySelector('[data-online-search]')!);
    await waitFor(() =>
      expect(document.querySelectorAll('[data-online-hit-check]')).toHaveLength(2),
    );
    document.querySelectorAll('[data-online-hit-check]').forEach((node) => fireEvent.click(node));
    fireEvent.click(document.querySelector('[data-online-import="batch"]')!);
    await waitFor(() => expect(onlineImport).toHaveBeenCalledTimes(1));
    view.rerender(<OnlineImportDialog onClose={noop} globalWritesDisabled />);
    await act(async () => first.resolve(imported));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Close' })).toBeEnabled());
    expect(onlineImport).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Imported page')).toBeVisible();
    expect(document.querySelectorAll('[data-online-hit-check]:checked')).toHaveLength(2);
  });
  it('keeps previous import errors and a new URL draft when availability changes', async () => {
    onlineImport.mockResolvedValueOnce({
      ok: false,
      error: 'fetch-failed',
      message: 'Previous network error',
    });
    const view = render(<OnlineImportDialog onClose={noop} globalWritesDisabled={false} />);
    fireEvent.change(onlineUrl(), { target: { value: 'https://example.test/failed' } });
    fireEvent.keyDown(onlineUrl(), { key: 'Enter' });
    await waitFor(() => expect(screen.getByText('Previous network error')).toBeVisible());
    fireEvent.change(onlineUrl(), { target: { value: 'https://example.test/new-draft' } });
    view.rerender(<OnlineImportDialog onClose={noop} globalWritesDisabled />);
    expect(screen.getByText('Previous network error')).toBeVisible();
    expect(onlineUrl()).toHaveValue('https://example.test/new-draft');
    fireEvent.keyDown(onlineUrl(), { key: 'Enter' });
    expect(onlineImport).toHaveBeenCalledTimes(1);
  });
  it('project target submits the unchanged narrow API input despite unavailable global writes', async () => {
    render(<OnlineImportDialog onClose={noop} globalWritesDisabled />);
    fireEvent.change(scopeSelect(), { target: { value: 'project' } });
    fireEvent.change(onlineUrl(), { target: { value: 'https://example.test/project' } });
    fireEvent.keyDown(onlineUrl(), { key: 'Enter' });
    await waitFor(() =>
      expect(onlineImport).toHaveBeenCalledExactlyOnceWith({
        url: 'https://example.test/project',
        scope: 'project',
        category: 'community-wiki',
        projectId: project.projectId,
      }),
    );
    expect(document.querySelector('[data-online-global-unavailable]')).toBeNull();
  });
  it('a project-page dialog reads global availability without initializing or requiring project-target permission', async () => {
    useMaterialsStore.setState({ materialsScope: 'project' });
    render(<MaterialsPage />);
    expect(status).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Import online' }));
    fireEvent.change(onlineUrl(), { target: { value: 'https://example.test/global' } });
    await waitFor(() => expect(urlButton()).toBeEnabled());
    fireEvent.keyDown(onlineUrl(), { key: 'Enter' });
    await waitFor(() =>
      expect(onlineImport).toHaveBeenCalledExactlyOnceWith({
        url: 'https://example.test/global',
        scope: 'global',
        category: 'community-wiki',
      }),
    );
    expect(status).toHaveBeenCalledTimes(1);
    expect(initialize).not.toHaveBeenCalled();
  });
  it('4c9d2382 regression: global -> project -> global scope transition dismisses owned initialize confirm and bumps scopeEpoch', async () => {
    status.mockResolvedValue({ state: 'initializable', snapshotKey: 'legacy', materialCount: 1 });
    useConfirmStore.setState({ confirmOpen: false, confirmOptions: null, confirmResolve: null });
    render(<MaterialsPage />);
    const enableBtn = await screen.findByRole('button', {
      name: translate('en-US', 'materials.library.enable'),
    });
    fireEvent.click(enableBtn);
    expect(useConfirmStore.getState().confirmOpen).toBe(true);

    act(() => {
      useMaterialsStore.setState({ materialsScope: 'project' });
      useMaterialsStore.setState({ materialsScope: 'global' });
    });

    await waitFor(() => expect(useConfirmStore.getState().confirmOpen).toBe(false));
    expect(initialize).not.toHaveBeenCalled();
    expect(status.mock.calls.length).toBeGreaterThanOrEqual(2);
  });
});

it('CR242 both existing locales explain unavailable saves/imports without changing formal API payloads', () => {
  for (const locale of ['en-US', 'zh-CN'] as const) {
    for (const key of [
      'materials.library.metadataUnavailable',
      'materials.library.importUnavailable',
    ]) {
      expect(translate(locale, key)).not.toBe(key);
    }
  }
});
