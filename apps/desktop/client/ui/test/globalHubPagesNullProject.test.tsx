/** Null-project behavior across Materials, Decon, and Craft pages plus explicit global library recovery. */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CraftKbDocSummary,
  DeconJob,
  GlobalMaterialLibraryStatus,
  MaterialSummary,
  PresetHubPackRecord,
} from '@closure/shared-contracts';

vi.mock('../src/shared/i18n/useI18n', () => ({
  useI18n: () => ({
    t: (key: string) => key,
    tArray: () => [],
    ready: true,
  }),
  translate: (_locale: string, key: string) => key,
  detectSystemLocale: () => 'zh-CN',
  availableLocales: ['zh-CN', 'en-US'],
}));

vi.mock('../src/shared/store/appStore', async () => {
  const { create } = await import('zustand');
  return { useAppStore: create(() => ({})) };
});

vi.mock('../src/shared/api/presetHubApi', () => ({
  presetHubApi: {
    readDoc: vi.fn(async () => ({
      found: true,
      doc: {
        id: 'guide-1',
        title: 'Guide One',
        craftType: 'playbook',
        source: 'bundled',
        ratingScope: 'general',
        tags: [],
        genreTags: [],
        hasUserOverlay: false,
      } satisfies CraftKbDocSummary,
      markdown: '# Guide One',
      bundledMarkdown: '# Guide One',
    })),
    readGlobalMaterialPreview: vi.fn(async () => ({ found: false })),
    isGlobalMaterialPreviewAvailable: vi.fn(() => false),
    saveOverlay: vi.fn(async () => ({ ok: true })),
    resetOverlay: vi.fn(async () => ({ ok: true })),
    deletePack: vi.fn(async () => ({ ok: true })),
  },
}));

vi.mock('../src/features/decon/DeconJobPanel', () => ({
  DeconJobPanel: () => <div data-testid="decon-job-panel-stub" />,
}));
vi.mock('../src/features/decon/DeconNewJobWizard', () => ({
  DeconNewJobWizard: () => null,
}));
vi.mock('../src/features/cocreation/DrawVariantsModalHost', () => ({
  DrawVariantsModalHost: () => null,
}));
vi.mock('../src/features/materials/ImportSourcePicker', () => ({
  ImportSourcePicker: () => null,
}));
vi.mock('../src/features/materials/ProvenanceForm', () => ({
  ProvenanceForm: () => null,
}));
vi.mock('../src/features/craft/DeconBundleApplyDialog', () => ({
  DeconBundleApplyDialog: () => null,
  readDeconBundleJobId: () => 'job-1',
}));
vi.mock('../src/features/craft/CraftPackBundleSummary', () => ({
  CraftPackBundleSummary: () => <div data-testid="pack-summary-stub" />,
}));

import { MaterialsPage } from '../src/features/materials/MaterialsPage';
import { OnlineImportDialog } from '../src/features/materials/OnlineImportDialog';
import { DeconPage } from '../src/features/decon/DeconPage';
import { runDeconAnchorJump } from '../src/features/decon/deconPanelActions';
import { CraftGuideDetail } from '../src/features/craft/CraftGuideDetail';
import { CraftGuidesView } from '../src/features/craft/CraftGuidesView';
import { CraftPackDetail } from '../src/features/craft/CraftPackDetail';
import { ConfirmDialog } from '../src/shared/components/ConfirmDialog';
import { useAppStore } from '../src/shared/store/appStore';
import { useConfirmStore } from '../src/shared/store/confirmStore';
import { useToastStore } from '../src/shared/store/toastStore';

const globalMaterial: MaterialSummary = {
  materialId: 'mat-global-1',
  scope: 'global',
  projectId: null,
  kind: 'prose',
  name: 'Global Book',
  format: 'txt',
  medium: 'novel_text',
  tier: 'original',
  author: 'Author A',
  lang: null,
  originDate: null,
  sourcePath: 'materials/global-book.txt',
  status: 'ready',
  charCount: 1000,
  chapterCount: 3,
  chapterMethod: 'regex',
  chapterConfidence: 'high',
  scanned: false,
  nonUtf8: false,
  parseNotes: [],
  ingestedAt: '2026-12-01T00:00:00Z',
};

const deconJob: DeconJob = {
  jobId: 'job-1',
  materialRef: 'global:mat-global-1',
  tier: 'coarse',
  dimensions: ['structure'],
  scope: { mode: 'full' },
  status: 'done',
  cost: { totalTokens: 0, promptTokens: 0, completionTokens: 0, calls: 0 },
  error: null,
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
} as unknown as DeconJob;

const guideDoc: CraftKbDocSummary = {
  id: 'guide-1',
  title: 'Guide One',
  craftType: 'playbook',
  source: 'bundled',
  ratingScope: 'general',
  tags: [],
  genreTags: [],
  hasUserOverlay: false,
};

const bundlePack: PresetHubPackRecord = {
  packId: 'pack-1',
  kind: 'decon_bundle',
  name: 'Bundle One',
  description: 'Bundle desc',
  genreTags: [],
  ratingScope: 'general',
  sourceProjectName: 'Source Book',
  payload: { bundleOrigin: 'decon_bundle', deconJobId: 'job-1' },
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
} as unknown as PresetHubPackRecord;

const getStatusSpy = vi.fn<() => Promise<GlobalMaterialLibraryStatus>>();
const initLibrarySpy = vi.fn(async () => ({ ok: true as const }));
const listMaterialsSpy = vi.fn(async () => [globalMaterial]);
const getMaterialSpy = vi.fn(async () => ({
  material: { ...globalMaterial, scope: 'project' as const },
  derivedAbsPath: 'C:/library/global-book.md',
  sourceAbsPath: 'C:/library/global-book.txt',
}));
const navigateGlobalSpy = vi.fn();
const loadMaterialsListSpy = vi.fn(async () => {});
const openDeconJobSpy = vi.fn();
const openFileSpy = vi.fn();
const noop = vi.fn();

function seedNullProject(over: Record<string, unknown> = {}) {
  useAppStore.setState({
    resolvedLocale: 'en-US',
    currentProject: null,
    projectWritingRulesByPath: {},
    materialsScope: 'project',
    materialsList: [globalMaterial],
    materialsListLoading: false,
    materialsListError: null,
    materialsImporting: false,
    materialsImportProgress: null,
    materialsImportFeedback: null,
    materialDetailId: null,
    materialDetail: null,
    craftDistillLedgers: [],
    craftDistillProgress: {},
    deconJobs: [],
    deconJobsLoading: false,
    deconJobsError: null,
    deconSelectedJobId: null,
    deconWizardOpen: false,
    setMaterialsScope: (scope: 'project' | 'global') =>
      useAppStore.setState({ materialsScope: scope }),
    loadMaterialsList: loadMaterialsListSpy,
    loadCraftDistillLedgers: noop,
    deleteMaterialById: noop,
    reingestMaterialById: noop,
    importMaterialFiles: noop,
    loadMaterialDetail: noop,
    clearMaterialDetail: noop,
    openFile: openFileSpy,
    runCraftDistill: noop,
    openCraftForMaterial: noop,
    requestDeconMaterialPrefill: noop,
    openSettingsSection: noop,
    navigateToGlobalOrWorkspacePage: navigateGlobalSpy,
    loadDeconJobs: noop,
    selectDeconJob: (id: string | null) => useAppStore.setState({ deconSelectedJobId: id }),
    setDeconWizardOpen: noop,
    openDeconJob: openDeconJobSpy,
    ...over,
  } as unknown as Parameters<typeof useAppStore.setState>[0]);
}

beforeEach(() => {
  vi.clearAllMocks();
  getStatusSpy.mockResolvedValue({ state: 'ready' });
  initLibrarySpy.mockResolvedValue({ ok: true });
  useConfirmStore.setState({ confirmOpen: false, confirmOptions: null, confirmResolve: null });
  useToastStore.setState({ toasts: [] });
  Object.defineProperty(window, 'closureDesktop', {
    configurable: true,
    writable: true,
    value: {
      assets: {
        getGlobalMaterialLibraryStatus: getStatusSpy,
        initializeGlobalMaterialLibrary: initLibrarySpy,
        listMaterials: listMaterialsSpy,
        getMaterial: getMaterialSpy,
      },
    },
  });
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    writable: true,
    value: { writeText: vi.fn(async () => {}) },
  });
});

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, 'closureDesktop');
});

describe('null-project global hub pages', () => {
  it('MaterialsPage auto-switches to global scope, hides project tab & deep-read button, and routes via global helper', async () => {
    seedNullProject({ materialsScope: 'project' });
    const { container } = render(<MaterialsPage />);
    await waitFor(() => expect(useAppStore.getState().materialsScope).toBe('global'));
    expect(container.querySelector('[data-materials-scope-tab="project"]')).toBeNull();
    expect(container.querySelector('[data-materials-scope-tab="global"]')).not.toBeNull();
    expect(container.querySelector('[data-deep-read-run="true"]')).toBeNull();

    fireEvent.click(container.querySelector('[data-materials-more-menu="true"]')!);
    fireEvent.click(screen.getByRole('menuitem', { name: 'materials.action.decon' }));
    expect(navigateGlobalSpy).toHaveBeenCalledWith('decon');
  });

  it('MaterialsPage recovery-required button confirms before calling mode:recover and refreshes', async () => {
    getStatusSpy
      .mockResolvedValueOnce({ state: 'recovery-required', message: 'orphaned expectation' })
      .mockResolvedValueOnce({ state: 'ready' });
    seedNullProject({ materialsScope: 'global' });
    render(
      <>
        <MaterialsPage />
        <ConfirmDialog />
      </>,
    );
    const recoverBtn = await waitFor(() => {
      const btn = document.querySelector<HTMLButtonElement>('[data-materials-recover-btn="true"]');
      expect(btn).not.toBeNull();
      return btn!;
    });

    fireEvent.click(recoverBtn);
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText('materials.library.recoverConfirmTitle')).toBeVisible();
    expect(within(dialog).getByText('materials.library.recoverConfirmMessage')).toBeVisible();

    act(() => useConfirmStore.getState().resolveConfirm(false));
    await waitFor(() => expect(recoverBtn.disabled).toBe(false));
    expect(initLibrarySpy).not.toHaveBeenCalled();

    fireEvent.click(recoverBtn);
    await screen.findByRole('alertdialog');
    act(() => useConfirmStore.getState().resolveConfirm(true));

    await waitFor(() => {
      expect(initLibrarySpy).toHaveBeenCalledExactlyOnceWith({
        snapshotKey: 'explicit-recovery',
        mode: 'recover',
      });
    });
    await waitFor(() => expect(getStatusSpy).toHaveBeenCalledTimes(2));
    expect(loadMaterialsListSpy).toHaveBeenCalledWith(true);
  });

  it('OnlineImportDialog hides project option when no project is open', () => {
    seedNullProject({ materialsScope: 'global' });
    render(<OnlineImportDialog open onClose={noop} />);
    const scopeSelect = document.querySelector('[data-online-scope="true"]') as HTMLSelectElement;
    expect(scopeSelect).not.toBeNull();
    expect(scopeSelect.value).toBe('global');
    expect(scopeSelect.querySelector('option[value="project"]')).toBeNull();
  });

  it('DeconPage routes go-to-materials globally and hides deep-read DAG without a project', async () => {
    seedNullProject({ deconJobs: [], deconSelectedJobId: null });
    const { container } = render(<DeconPage />);
    fireEvent.click(container.querySelector('[data-decon-action="open-materials"]')!);
    expect(navigateGlobalSpy).toHaveBeenCalledWith('materials');

    cleanup();
    seedNullProject({ deconJobs: [deconJob], deconSelectedJobId: deconJob.jobId });
    const withSelection = render(<DeconPage />).container;
    expect(withSelection.querySelector('[data-testid="decon-deep-read-dag-btn"]')).toBeNull();

    await runDeconAnchorJump({
      anchor: { paraStart: 1, paraEnd: 2 } as Parameters<typeof runDeconAnchorJump>[0]['anchor'],
      materialId: 'mat-global-1',
      currentProject: null,
      openFile: openFileSpy,
      showToast: noop,
      t: (k) => k,
    });
    expect(openFileSpy).not.toHaveBeenCalled();
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith('C:/library/global-book.md');
  });

  it('Craft views hide project-only actions (quote-in-chat, pin, apply-bundle) when no project is open', async () => {
    seedNullProject();
    const detail = render(
      <CraftGuideDetail
        docId="guide-1"
        allowAdult={false}
        isPinned={false}
        hasProject={false}
        onTogglePin={noop}
        onDocMutated={noop}
      />,
    );
    await waitFor(() =>
      expect(detail.container.querySelector('[data-craft-guide-detail="guide-1"]')).not.toBeNull(),
    );
    expect(detail.container.querySelector('[data-craft-guide-action="quote-in-chat"]')).toBeNull();
    expect(detail.container.querySelector('[data-craft-guide-action="toggle-pin"]')).toBeNull();

    const list = render(
      <CraftGuidesView
        docs={[guideDoc]}
        loading={false}
        error={null}
        selectedDocId={null}
        pinnedDocIds={[]}
        recommendedDocIds={new Set()}
        hasProject={false}
        onSelectDoc={noop}
        onTogglePin={noop}
        onRetry={noop}
      />,
    );
    expect(list.container.querySelector('[data-craft-guide-pin-btn="guide-1"]')).toBeNull();

    const pack = render(<CraftPackDetail pack={bundlePack} onDeleted={noop} />);
    expect(pack.container.querySelector('[data-craft-pack-action="apply-bundle"]')).toBeNull();
    expect(
      pack.container.querySelector('[data-craft-pack-action="locate-decon-job"]'),
    ).not.toBeNull();
    expect(pack.container.querySelector('[data-craft-pack-action="copy"]')).not.toBeNull();
    expect(pack.container.querySelector('[data-craft-pack-action="export"]')).not.toBeNull();
    expect(pack.container.querySelector('[data-craft-pack-action="delete"]')).not.toBeNull();
    fireEvent.click(pack.container.querySelector('[data-craft-pack-action="locate-decon-job"]')!);
    expect(openDeconJobSpy).toHaveBeenCalledWith('job-1');
  });
});
