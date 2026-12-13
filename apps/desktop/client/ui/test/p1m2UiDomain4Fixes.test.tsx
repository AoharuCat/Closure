import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { create } from 'zustand';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import {
  createEmptyCardSchemaSpec,
  type AssetCard,
  type WorldOverview,
} from '@closure/shared-contracts';
import {
  createCreativeFieldsSlice,
  type CreativeFieldsSlice,
} from '../src/shared/store/creativeFieldsSlice';
import { createProjectSlice, type ProjectSlice } from '../src/shared/store/projectSlice';
import {
  createWorldStateSlice,
  WORLD_EVENT_DEBOUNCE_MS,
  type WorldStateSlice,
} from '../src/shared/store/worldStateSlice';
import { runProjectResets } from '../src/shared/store/resetRegistry';
import { useAppStore } from '../src/shared/store/appStore';
import { useToastStore } from '../src/shared/store/toastStore';
import {
  SettingPage,
  collectAdultCardCategoryIds,
  isAdultRestrictedAssetCardRaw,
} from '../src/features/setting/SettingPage';
import { RecallPreviewDrawer } from '../src/features/cocreation/RecallPreviewDrawer';
import { SafeEntityRenameModal } from '../src/features/cocreation/SafeEntityRenameModal';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function renderFluent(ui: React.ReactElement) {
  return render(<FluentProvider theme={webLightTheme}>{ui}</FluentProvider>);
}

describe('P1 Micro Batch 2 — Domain 4 UI Fixes (#1–#2)', () => {
  beforeEach(() => {
    delete (window as { closureDesktop?: unknown }).closureDesktop;
    useToastStore.setState({ toasts: [] } as any);
    useAppStore.setState({ resolvedLocale: 'zh-CN', projectDocumentHydrated: true } as any);
  });

  afterEach(() => {
    cleanup();
    delete (window as { closureDesktop?: unknown }).closureDesktop;
  });

  it('#1a creativeFieldsSlice: syncField failure rolls back local state and reloads authoritative document', async () => {
    type Store = ProjectSlice & CreativeFieldsSlice;
    const useTestStore = create<Store>()((...args) => ({
      ...createProjectSlice(...args),
      ...createCreativeFieldsSlice(...args),
    }));

    const syncField = vi.fn(async () => ({
      ok: false,
      status: 'conflict',
      code: 'field-version-conflict',
    }));
    const loadProjectDocument = vi.fn(async () => ({
      meta: {
        id: 'p-a',
        name: 'Book A',
        type: 'novel',
        version: 1,
        created_at: '2026-11-26T00:00:00.000Z',
        updated_at: '2026-11-26T00:00:00.000Z',
      },
      creative_brief: { rawRequirement: 'authoritative-server-brief', theme: 'server-theme' },
      field_metadata: {
        creative_brief: { version: 3, source: 'agent', locked: false },
      },
      novel: { chapters: [] },
      storyboard: { shots: [] },
    }));
    (window as any).closureDesktop = {
      setting: { syncField, toggleFieldLock: vi.fn(), applyAgentFieldPatch: vi.fn() },
      project: { loadProjectDocument },
    };

    useTestStore.setState({
      currentProject: { projectId: 'p-a', name: 'Book A', path: '/proj-a', type: 'novel' },
      creativeFields: {
        creative_brief: { rawRequirement: 'initial-brief', theme: 'initial-theme' },
      },
      fieldMetadata: { creative_brief: { version: 1, source: 'user', locked: false } },
    } as any);

    useTestStore
      .getState()
      .updateField('creative_brief', { rawRequirement: 'optimistic-bad-edit' });
    expect((useTestStore.getState().creativeFields.creative_brief as any)?.rawRequirement).toBe(
      'optimistic-bad-edit',
    );

    await waitFor(() => {
      expect(syncField).toHaveBeenCalledTimes(1);
      expect(loadProjectDocument).toHaveBeenCalledWith('/proj-a');
      expect((useTestStore.getState().creativeFields.creative_brief as any)?.rawRequirement).toBe(
        'authoritative-server-brief',
      );
    });
    expect(useToastStore.getState().toasts.length).toBeGreaterThan(0);
  });

  it('#1b creativeFieldsSlice: applySelectedPatches persists patch.action === "delete" instead of skipping', async () => {
    type Store = ProjectSlice & CreativeFieldsSlice;
    const useTestStore = create<Store>()((...args) => ({
      ...createProjectSlice(...args),
      ...createCreativeFieldsSlice(...args),
    }));

    const syncField = vi.fn(async () => ({ ok: true }));
    (window as any).closureDesktop = {
      setting: { syncField, toggleFieldLock: vi.fn(), applyAgentFieldPatch: vi.fn() },
    };

    useTestStore.setState({
      currentProject: { projectId: 'p-a', name: 'Book A', path: '/proj-a', type: 'novel' },
      creativeFields: { story_notes: 'obsolete-note' },
      fieldMetadata: { story_notes: { version: 2, lastModifiedBy: 'user' } },
      pendingPatchBySession: {
        'sess-1': {
          sessionId: 'sess-1',
          patch: {
            runId: 'run-del',
            createdAt: '2026-11-26T00:00:00.000Z',
            patches: [
              {
                field: 'story_notes',
                action: 'delete',
                data: null,
                generatedBy: 'agent',
                fieldVersion: 3,
              },
            ],
          },
          selections: { story_notes: true },
          issues: [],
        },
      },
    } as any);

    await useTestStore.getState().applySelectedPatches('sess-1');
    expect(useTestStore.getState().creativeFields.story_notes).toBeUndefined();
    expect(syncField).toHaveBeenCalledWith('/proj-a', 'story_notes', undefined);
  });

  it('#1c SettingPage: handleAcceptGroupAiCards awaits location cards serially and aborts on project switch', async () => {
    const loc1Deferred = deferred<boolean>();
    const loc2Deferred = deferred<boolean>();
    const authorLocationCard = vi
      .fn()
      .mockImplementationOnce(() => loc1Deferred.promise)
      .mockImplementationOnce(() => loc2Deferred.promise);

    const locCards: AssetCard[] = [
      {
        id: 'loc-1',
        type: 'location',
        name: '青云峰',
        status: 'active',
        aiSupplement: { pendingReview: true, origin: 'agent', fields: ['summary'] },
      } as any,
      {
        id: 'loc-2',
        type: 'location',
        name: '黑风谷',
        status: 'active',
        aiSupplement: { pendingReview: true, origin: 'agent', fields: ['summary'] },
      } as any,
    ];

    useAppStore.setState({
      currentProject: { projectId: 'p-a', name: 'Book A', path: '/proj-a', type: 'novel' },
    } as any);
    useAppStore.setState({
      projectDocumentHydrated: true,
      creativeFields: { asset_cards: locCards, growth_curve: [] },
      fieldMetadata: {},
      settingView: { selectedCardId: 'loc-1', tab: 'cards', typeFilter: 'all' },
      settingViewHydratedPath: '/proj-a',
      authorLocationCard,
    } as any);

    const { container } = renderFluent(<SettingPage />);
    const aiFilterBtn = container.querySelector(
      '[data-setting-ai-filter]',
    ) as HTMLButtonElement | null;
    expect(aiFilterBtn).toBeTruthy();
    fireEvent.click(aiFilterBtn!);

    const acceptBtn = await waitFor(() => {
      const btn = container.querySelector(
        '[data-setting-ai-accept-group="location"]',
      ) as HTMLButtonElement | null;
      expect(btn).toBeTruthy();
      return btn!;
    });
    fireEvent.click(acceptBtn);

    await waitFor(() => expect(authorLocationCard).toHaveBeenCalledTimes(1));
    expect(authorLocationCard).toHaveBeenCalledWith(
      expect.objectContaining({ locationId: 'loc-1' }),
    );

    // Switch project while first location is still in flight -> second must NEVER run
    act(() => {
      useAppStore.setState({
        currentProject: { projectId: 'p-b', name: 'Book B', path: '/proj-b', type: 'novel' },
        creativeFields: { asset_cards: [], growth_curve: [] },
      } as any);
    });
    await act(async () => {
      loc1Deferred.resolve(true);
      await Promise.resolve();
    });
    expect(authorLocationCard).toHaveBeenCalledTimes(1);
  });

  it('#2a worldStateSlice: registerProjectReset cancels debounced burst and invalidates all 5 ReqSeq/InFlight groups', async () => {
    const overviewA = deferred<WorldOverview>();
    const customListA = deferred<{ tables: any[] }>();
    const customDetailA = deferred<any>();
    let worldChangedCb: ((ev: any) => void) | null = null;

    const worldOverview = vi.fn(() => overviewA.promise);
    const worldCustomTablesList = vi.fn(() => customListA.promise);
    const worldCustomTableDetail = vi.fn(() => customDetailA.promise);

    (window as any).closureDesktop = {
      world: {
        worldOverview,
        worldSliceDetail: vi.fn(async () => ({
          anchor: { kind: 'chapter', order: 1, label: 'Ch1' },
          groups: [],
        })),
        worldSubjectDetail: vi.fn(async () => ({ patches: [] })),
        worldCustomTablesList,
        worldCustomTableDetail,
        onWorldChanged: (cb: (ev: any) => void) => {
          worldChangedCb = cb;
          return () => {
            worldChangedCb = null;
          };
        },
      },
    };

    type TestState = WorldStateSlice & {
      currentProject: { projectId?: string; path: string } | null;
      activeSidebarPanel: any;
    };
    const useTestStore = create<TestState>()((...args) => ({
      currentProject: { projectId: 'proj-a', path: '/proj-a' },
      activeSidebarPanel: 'world',
      ...createWorldStateSlice(...args),
    }));

    useTestStore.getState().subscribeWorldEvents();
    const pOverview = useTestStore.getState().loadWorldOverview(true);
    const pCustomList = useTestStore.getState().loadWorldCustomTables(true);
    const pCustomDetail = useTestStore.getState().loadWorldCustomTableDetail('tbl-1', null, true);

    // Trigger a debounced world event burst before switching project
    worldChangedCb?.({ projectId: 'proj-a', reason: 'patch' });

    // Switch project & trigger project resets
    useTestStore.setState({ currentProject: { projectId: 'proj-b', path: '/proj-b' } });
    runProjectResets();

    // Resolve stale Project A requests -> must be discarded!
    overviewA.resolve({
      anchors: [{ kind: 'chapter', order: 1, label: 'A1' }],
      subjects: [],
    } as any);
    customListA.resolve({ tables: [{ id: 'tbl-a', name: 'OldA' }] });
    customDetailA.resolve({ table: { id: 'tbl-a' }, rows: [] });
    await Promise.allSettled([pOverview, pCustomList, pCustomDetail]);

    // Wait past debounce window to ensure cancelled burst never fires for Project A
    await new Promise((r) => setTimeout(r, WORLD_EVENT_DEBOUNCE_MS + 60));

    expect(useTestStore.getState().worldOverview).toBeNull();
    expect(useTestStore.getState().worldCustomTables).toEqual([]);
    expect(useTestStore.getState().worldCustomTableDetail).toBeNull();
    expect(worldOverview).toHaveBeenCalledTimes(1);
  });

  it('#2b RecallPreviewDrawer: resets query/result on project switch and drops stale response', async () => {
    const reqA = deferred<any>();
    const previewZeroLlmRecall = vi.fn(() => reqA.promise);
    (window as any).closureDesktop = {
      workbench: {
        previewZeroLlmRecall,
        listFinalContextSnapshots: vi.fn(async () => ({ ok: true, snapshots: [] })),
        clearFinalContextSnapshots: vi.fn(async () => ({ ok: true })),
      },
    };

    const { rerender } = renderFluent(
      <RecallPreviewDrawer open projectPath="/proj-a" onClose={vi.fn()} />,
    );
    const input = screen.getByTestId('recall-query-input');
    fireEvent.change(input, { target: { value: '玄铁剑' } });
    fireEvent.click(screen.getByTestId('recall-run-preview-btn'));
    await waitFor(() => expect(previewZeroLlmRecall).toHaveBeenCalledTimes(1));

    // Switch project while reqA is still pending
    rerender(
      <FluentProvider theme={webLightTheme}>
        <RecallPreviewDrawer open projectPath="/proj-b" onClose={vi.fn()} />
      </FluentProvider>,
    );
    expect((screen.getByTestId('recall-query-input') as HTMLInputElement).value).toBe('');

    // Resolve stale response from Project A -> must NOT appear in Project B
    await act(async () => {
      reqA.resolve({
        ok: true,
        query: '玄铁剑',
        hits: [
          { id: 'h1', source: 'rag', title: 'Project A Secret', snippet: 'A-only', score: 0.9 },
        ],
        assembled: 'A-only',
      });
      await Promise.resolve();
    });
    expect(screen.queryByText('Project A Secret')).toBeNull();
  });

  it('#2c SafeEntityRenameModal: filters adultOnly cards when !adultUnlocked and guards project switch', async () => {
    const previewA = deferred<any>();
    const previewEntityRename = vi.fn(() => previewA.promise);
    (window as any).closureDesktop = {
      project: {
        previewEntityRename,
        executeEntityRename: vi.fn(async () => ({ ok: true })),
        undoEntityRename: vi.fn(async () => ({ ok: true })),
      },
      agent: {
        listTurnWriteJournals: vi.fn(async () => ({ ok: true, journals: [] })),
        executeTurnReverseUndo: vi.fn(async () => ({ ok: true })),
      },
    };

    useAppStore.setState({
      currentProject: { projectId: 'p-a', name: 'Book A', path: '/proj-a', type: 'novel' },
    } as any);
    useAppStore.setState({
      projectDocumentHydrated: true,
      projectWritingRulesByPath: { '/proj-a': { bookDistributionProfile: 'public_serialized' } },
      creativeFields: {
        asset_cards: [
          { id: 'c-pub', type: 'character', name: '林青', status: 'active' },
          {
            id: 'c-adult',
            type: 'character',
            name: '隐藏成人角色',
            adultOnly: true,
            status: 'active',
          },
        ],
      },
    } as any);

    const { rerender } = renderFluent(
      <SafeEntityRenameModal open projectPath="/proj-a" onClose={vi.fn()} />,
    );
    const selectEl = screen.getByTestId('rename-entity-select');
    expect(selectEl.textContent).toContain('林青');
    expect(selectEl.textContent).not.toContain('隐藏成人角色');

    // Trigger preview on Project A, then switch to Project B before it resolves
    fireEvent.change(screen.getByTestId('rename-new-name-input'), { target: { value: '林暮' } });
    fireEvent.click(screen.getByTestId('rename-preview-btn'));
    await waitFor(() => expect(previewEntityRename).toHaveBeenCalledTimes(1));

    act(() => {
      useAppStore.setState({
        currentProject: { projectId: 'p-b', name: 'Book B', path: '/proj-b', type: 'novel' },
        creativeFields: { asset_cards: [] },
      } as any);
    });
    rerender(
      <FluentProvider theme={webLightTheme}>
        <SafeEntityRenameModal open projectPath="/proj-b" onClose={vi.fn()} />
      </FluentProvider>,
    );
    await act(async () => {
      previewA.resolve({ ok: true, oldName: '林青', newName: '林暮', totalHits: 3, hits: [] });
      await Promise.resolve();
    });
    expect(screen.queryByTestId('rename-preview-stage')).toBeNull();
  });

  it('#2d SettingPage: clears search on project switch and filters adultOnly cards & adultOnly custom categories when !adultUnlocked', async () => {
    const schema = {
      ...createEmptyCardSchemaSpec(),
      customCategories: [{ id: 'cat-r18', label: '私密分类', adultOnly: true, fields: [] }],
    };
    const adultCatIds = collectAdultCardCategoryIds(schema.customCategories as any);
    expect(adultCatIds.has('cat-r18')).toBe(true);
    expect(isAdultRestrictedAssetCardRaw({ id: 'x1', adultOnly: true }, adultCatIds)).toBe(true);
    expect(
      isAdultRestrictedAssetCardRaw({ id: 'x2', customCategory: 'cat-r18' }, adultCatIds),
    ).toBe(true);
    expect(
      isAdultRestrictedAssetCardRaw({ id: 'x3', customCategory: 'cat-safe' }, adultCatIds),
    ).toBe(false);

    (window as any).closureDesktop = {
      setting: {
        getCardSchema: vi.fn(async () => ({
          ok: true,
          schema,
          adultUnlocked: false,
          availablePresets: [],
        })),
      },
    };

    useAppStore.setState({
      currentProject: { projectId: 'p-a', name: 'Book A', path: '/proj-a', type: 'novel' },
    } as any);
    useAppStore.setState({
      projectDocumentHydrated: true,
      projectWritingRulesByPath: { '/proj-a': { bookDistributionProfile: 'public_serialized' } },
      creativeFields: {
        asset_cards: [
          { id: 'c-1', type: 'character', name: '公开主角', status: 'active' },
          { id: 'c-2', type: 'character', name: '成人直标卡', adultOnly: true, status: 'active' },
          {
            id: 'c-3',
            type: 'custom',
            customCategory: 'cat-r18',
            name: '成人分类卡',
            status: 'active',
          },
        ],
        growth_curve: [],
      },
      fieldMetadata: {},
      settingView: { selectedCardId: 'c-1', tab: 'cards', typeFilter: 'all' },
      settingViewHydratedPath: '/proj-a',
    } as any);

    renderFluent(<SettingPage />);
    await waitFor(() => {
      expect(screen.getByText('公开主角')).toBeTruthy();
      expect(screen.queryByText('成人直标卡')).toBeNull();
      expect(screen.queryByText('成人分类卡')).toBeNull();
    });

    const searchInput = screen.getByRole('searchbox') as HTMLInputElement;
    fireEvent.change(searchInput, { target: { value: '公开' } });
    expect(searchInput.value).toBe('公开');

    // Switch project -> search box must clear immediately
    act(() => {
      useAppStore.setState({
        currentProject: { projectId: 'p-b', name: 'Book B', path: '/proj-b', type: 'novel' },
        creativeFields: { asset_cards: [], growth_curve: [] },
        settingViewHydratedPath: '/proj-b',
      } as any);
    });
    await waitFor(() => {
      expect((screen.getByRole('searchbox') as HTMLInputElement).value).toBe('');
    });
  });
});
