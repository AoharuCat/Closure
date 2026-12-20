import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyPromiseLifecycleActions,
  episodeOutlinesSchema,
  promiseRegistrySchema,
  sceneGraphSchema,
  type AssetCard,
  type CraftCard,
  type CraftCardSummary,
  type Material,
  type SourceRef,
} from '@closure/shared-contracts';
import type {
  PromiseWorkspaceDesktopApi,
  PromiseWorkspaceSnapshot,
} from '@closure/shared-contracts/contracts/promise-author-workspace';
import { SettingPage } from '../src/features/setting/SettingPage';
import {
  FormChipsControl,
  FormKvTable,
  FormTextControl,
} from '../src/features/setting/formControls';
import { MasqueradeIdentitySection } from '../src/features/setting/MasqueradeIdentitySection';
import { SuppressionArcSection } from '../src/features/setting/SuppressionArcSection';
import { CraftPage } from '../src/features/craft/CraftPage';
import { ProvenanceForm } from '../src/features/materials/ProvenanceForm';
import { OnlineImportDialog } from '../src/features/materials/OnlineImportDialog';
import { DeepReadWorkspace } from '../src/features/deep-creative/v2/DeepReadWorkspace';
import { AtlasEditor } from '../src/features/atlas/AtlasEditor';
import { NarrativeTimelinePanel } from '../src/features/structure/NarrativeTimelinePanel';
import { ChapterWorkbench } from '../src/features/structure/ChapterWorkbench';
import { PENDING_CHAPTER_SENTINEL } from '../src/features/structure/workbenchLayout';
import { StructurePage } from '../src/features/structure/StructurePage';
import { ForeshadowWorkspace } from '../src/features/foreshadow/ForeshadowWorkspace';
import { createPromiseDraftController } from '../src/features/foreshadow/promiseDraftState';
import { CharacterGraphPanel } from '../src/features/characterGraph/CharacterGraphPanel';
import { graphContextKey } from '../src/features/characterGraph/domain/projection';
import type {
  CyCore,
  CyElement,
  CyEvent,
  CytoscapeFactory,
} from '../src/features/characterGraph/engine/cytoscapeAdapter';
import type {
  GraphCommandController,
  GraphCommandSnapshot,
  GraphContext,
  GraphLayout,
  GraphProducerPort,
} from '../src/features/characterGraph/domain/types';
import { ImageStudioEditor } from '../src/features/editor/visualAssets/studio/ImageStudioEditor';
import { prepareCloseSaveParticipants } from '../src/shared/hooks/closeSaveParticipants';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { useAppStore } from '../src/shared/store/appStore';
import { authorRead } from './foreshadow.fixtures';
import { sharedUiChain, sharedUiConnectedScopesWorkspace } from './atlasSharedUiFixture';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('CRUD #4: SettingPage AI location card group accept & inline reject', () => {
  it('routes location cards through saveLocationCard / authorLocationCard instead of updateField', async () => {
    const store = useAppStore.getState();
    const origUpdateField = store.updateField;
    const origSaveLocationCard = store.saveLocationCard;
    const origAuthorLocationCard = store.authorLocationCard;

    const updateFieldSpy = vi.fn(origUpdateField);
    const saveLocationSpy = vi.fn();
    const authorLocationSpy = vi.fn(async () => true);

    useAppStore.setState({
      currentProject: { path: 'C:/synthetic/setting-loc', name: 'Loc Book', type: 'novel' },
    } as any);
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      settingView: { tab: 'cards', typeFilter: 'all', selectedCardId: 'char-hero' },
      fieldMetadata: {},
      updateField: updateFieldSpy,
      saveLocationCard: saveLocationSpy,
      authorLocationCard: authorLocationSpy,
      creativeFields: {
        asset_cards: [
          {
            id: 'char-hero',
            type: 'character',
            name: '主角',
            status: 'confirmed',
          },
          {
            id: 'loc-ai-new',
            type: 'location',
            name: '雾港钟楼',
            status: 'draft',
            aiSupplement: {
              pendingReview: true,
              kind: 'new_card',
              source: 'story_sync',
            },
          },
          {
            id: 'loc-ai-patched',
            type: 'location',
            name: '旧港区（扩建）',
            status: 'draft',
            aiSupplement: {
              pendingReview: true,
              kind: 'field_update',
              source: 'story_sync',
              updatedPaths: ['name'],
              previousSnapshot: {
                name: '旧港区',
              },
            },
          },
        ],
      },
    } as any);

    try {
      const { container } = render(
        <ClosureFluentProvider>
          <SettingPage />
        </ClosureFluentProvider>,
      );

      // Enable AI filter chip so group bulk-accept action renders
      const aiFilterBtn = container.querySelector('[data-setting-ai-filter]') as HTMLElement;
      expect(aiFilterBtn).not.toBeNull();
      fireEvent.click(aiFilterBtn);

      // 1. Group accept on location group uses serialized authorLocationCard (replace-card), never updateField
      const acceptGroupBtn = container.querySelector(
        '[data-setting-ai-accept-group="location"]',
      ) as HTMLElement;
      expect(acceptGroupBtn).not.toBeNull();
      fireEvent.click(acceptGroupBtn);

      await waitFor(() => {
        expect(authorLocationSpy).toHaveBeenCalledTimes(2);
      });
      expect(updateFieldSpy).not.toHaveBeenCalled();
      expect(authorLocationSpy.mock.calls.map((c: any) => c[0]?.locationId).sort()).toEqual([
        'loc-ai-new',
        'loc-ai-patched',
      ]);
      expect(authorLocationSpy.mock.calls.every((c: any) => c[0]?.kind === 'replace-card')).toBe(
        true,
      );

      authorLocationSpy.mockClear();
      saveLocationSpy.mockClear();

      // 2. Inline reject on unselected AI-patched location card passes that location's own raw baseline (NOT selected char-hero!)
      const rejectPatchedBtn = container.querySelector(
        '[data-ai-row-reject="loc-ai-patched"]',
      ) as HTMLElement;
      expect(rejectPatchedBtn).not.toBeNull();
      fireEvent.click(rejectPatchedBtn);

      expect(updateFieldSpy).not.toHaveBeenCalled();
      expect(saveLocationSpy).toHaveBeenCalledTimes(1);
      expect((saveLocationSpy.mock.calls[0][0] as AssetCard).name).toBe('旧港区');
      expect((saveLocationSpy.mock.calls[0][1] as AssetCard).id).toBe('loc-ai-patched');

      // 3. Inline reject on AI-new location card calls authorLocationCard({ kind: 'delete', locationId })
      const rejectNewBtn = container.querySelector(
        '[data-ai-row-reject="loc-ai-new"]',
      ) as HTMLElement;
      expect(rejectNewBtn).not.toBeNull();
      fireEvent.click(rejectNewBtn);

      await waitFor(() => {
        expect(authorLocationSpy).toHaveBeenCalledWith({
          kind: 'delete',
          locationId: 'loc-ai-new',
        });
      });
      expect(updateFieldSpy).not.toHaveBeenCalled();
    } finally {
      useAppStore.setState({
        currentProject: null,
        updateField: origUpdateField,
        saveLocationCard: origSaveLocationCard,
        authorLocationCard: origAuthorLocationCard,
      } as any);
    }
  });
});

describe('CRUD #5: CraftPage & CraftCardDetail card switch isolation', () => {
  it('remounts per cardId, flushes dirty edits to the original targetCardId, and never hijacks selection on late IPC', async () => {
    const cardA: CraftCard = {
      cardId: 'card-alpha',
      category: 'qingxu',
      termId: 'term-1',
      title: 'Alpha Title',
      claim: { condensed: 'Alpha condensed', points: ['A1'], scenarios: [], counterexamples: [] },
      tags: ['tagA'],
      teachings: [],
      status: 'pending_review',
      dispute: false,
      confidence: 0.6,
      rejectReason: null,
      createdAt: '2026-10-01T00:00:00.000Z',
      updatedAt: '2026-10-01T00:00:00.000Z',
    };
    const cardB: CraftCard = {
      ...cardA,
      cardId: 'card-beta',
      title: 'Beta Title',
      claim: { condensed: 'Beta condensed', points: ['B1'], scenarios: [], counterexamples: [] },
    };
    const summaries: CraftCardSummary[] = [
      {
        cardId: 'card-alpha',
        category: 'qingxu',
        termId: 'term-1',
        termName: '情绪',
        title: 'Alpha Title',
        condensed: 'Alpha condensed',
        tags: ['tagA'],
        status: 'pending_review',
        dispute: false,
        confidence: 0.6,
        teachingCount: 0,
        staleTeachingCount: 0,
        materialIds: ['mat-1'],
        rejectReason: null,
        createdAt: '2026-10-01T00:00:00.000Z',
        updatedAt: '2026-10-01T00:00:00.000Z',
      },
      {
        cardId: 'card-beta',
        category: 'qingxu',
        termId: 'term-1',
        termName: '情绪',
        title: 'Beta Title',
        condensed: 'Beta condensed',
        tags: [],
        status: 'pending_review',
        dispute: false,
        confidence: 0.6,
        teachingCount: 0,
        staleTeachingCount: 0,
        materialIds: ['mat-1'],
        rejectReason: null,
        createdAt: '2026-10-01T00:00:00.000Z',
        updatedAt: '2026-10-01T00:00:00.000Z',
      },
    ];

    let resolveAlphaPatch!: (res: any) => void;
    const alphaPatchPromise = new Promise((r) => {
      resolveAlphaPatch = r;
    });
    const patchCalls: Array<{ cardId: string; patch: unknown }> = [];

    Object.assign(window, {
      closureDesktop: {
        craft: {
          craftCardList: vi.fn(async () => summaries),
          craftCardGet: vi.fn(async (input: { cardId: string }) =>
            input.cardId === 'card-beta' ? cardB : cardA,
          ),
          craftCardPatch: vi.fn(async (input: { cardId: string; patch: unknown }) => {
            patchCalls.push({ cardId: input.cardId, patch: input.patch });
            if (input.cardId === 'card-alpha') {
              return await alphaPatchPromise;
            }
            return { ok: true, card: { ...cardB, ...(input.patch as object) } };
          }),
          craftCardReview: vi.fn(async () => ({ ok: true, card: cardA })),
          craftMergeReviewList: vi.fn(async () => []),
          craftMergeReviewResolve: vi.fn(async () => ({ ok: true })),
          craftTermList: vi.fn(async () => []),
          craftDistillStatus: vi.fn(async () => []),
          craftDistillRun: vi.fn(async () => ({ ok: true, queued: [], skipped: [] })),
          onCraftDistillProgress: () => () => {},
        },
        assets: { listMaterials: vi.fn(async () => []) },
      },
    });

    useAppStore.setState({
      currentProject: { projectId: '00001', name: 'P1', path: '/proj-1', type: 'novel' },
    } as any);
    useAppStore.setState({
      currentProject: { projectId: '00001', name: 'P1', path: '/proj-1', type: 'novel' },
      resolvedLocale: 'en-US',
      craftTab: 'all',
      craftTagFilter: [],
      craftMaterialFilter: null,
      craftActiveReviewId: null,
      craftCardsLoaded: true,
      craftCards: summaries,
      craftCardsLoading: false,
      craftCardsError: null,
      craftCardDetail: cardA,
      craftCardDetailId: 'card-alpha',
      craftCardDetailLoading: false,
      craftCardDetailError: null,
      craftTermsLoaded: true,
      craftTerms: [],
      craftMergeReviewsLoaded: true,
      craftMergeReviews: [],
      craftDistillLedgersLoaded: true,
      craftDistillLedgers: [],
      craftMaterialNamesLoaded: true,
      craftMaterialNames: {},
    } as any);

    const { container } = render(
      <ClosureFluentProvider>
        <CraftPage />
      </ClosureFluentProvider>,
    );

    // Open reject form & type unsubmitted draft on card-alpha
    fireEvent.click(container.querySelector('[data-craft-action="reject"]')!);
    const rejectInput = container.querySelector(
      '[data-craft-field="rejectReason"]',
    ) as HTMLInputElement;
    fireEvent.change(rejectInput, { target: { value: 'Alpha reject draft' } });

    const titleInput = container.querySelector('[data-craft-field="title"]') as HTMLInputElement;
    fireEvent.change(titleInput, { target: { value: 'Alpha Edited Before Switch' } });

    // Switch directly to card-beta WITHOUT manually blurring first
    fireEvent.click(screen.getByText('Beta Title'));

    await waitFor(() => {
      expect(container.querySelector('[data-craft-detail="card-beta"]')).not.toBeNull();
    });

    // Reject form from card-alpha MUST NOT leak onto card-beta
    expect(container.querySelector('[data-craft-reject-form="true"]')).toBeNull();

    // Unmount flush MUST target card-alpha, NEVER card-beta
    expect(patchCalls).toEqual([
      { cardId: 'card-alpha', patch: { title: 'Alpha Edited Before Switch' } },
    ]);

    // Resolve card-alpha's slow patch IPC late: selection MUST remain on card-beta!
    await act(async () => {
      resolveAlphaPatch({
        ok: true,
        card: { ...cardA, title: 'Alpha Edited Before Switch' },
      });
    });

    await waitFor(() => {
      expect(useAppStore.getState().craftCardDetailId).toBe('card-beta');
      const betaTitleInput = container.querySelector(
        '[data-craft-field="title"]',
      ) as HTMLInputElement | null;
      expect(betaTitleInput?.value).toBe('Beta Title');
    });
    useAppStore.setState({
      currentProject: null,
      craftCardDetail: null,
      craftCardDetailId: null,
    } as any);
  });
});

describe('CRUD #6: Two-phase preview persistence in Atlas, Foreshadow & CharacterGraph', () => {
  it('AtlasEditor trims floor/layer titles and auto-commits unsubmitted previews before switching maps', async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const chain = sharedUiChain(sharedUiConnectedScopesWorkspace());

    const { container } = render(
      <ClosureFluentProvider>
        <AtlasEditor
          projectId="novel-a"
          projectEpoch="ep-1"
          actorId="author-1"
          port={chain.port}
          locale="en-US"
        />
      </ClosureFluentProvider>,
    );

    await screen.findByRole('button', { name: /^Hall ·/ });

    // 1. Add layer with surrounding spaces -> persisted trimmed
    fireEvent.click(screen.getByRole('button', { name: 'Layers +' }));
    const inlineAddInputs = container.querySelectorAll('.atlas-inline-add input');
    const layerInput = inlineAddInputs[2] as HTMLInputElement;
    expect(layerInput).toBeDefined();
    fireEvent.change(layerInput, { target: { value: '  Trimmed Layer  ' } });

    // IME Enter must NOT submit
    fireEvent.keyDown(layerInput, { key: 'Enter', keyCode: 229, isComposing: true });
    expect(
      Object.values((await chain.port.read('novel-a', new AbortController().signal)).layers).some(
        (l) => l.title.includes('Trimmed'),
      ),
    ).toBe(false);

    fireEvent.keyDown(layerInput, { key: 'Enter' });
    await waitFor(async () => {
      const ws = await chain.port.read('novel-a', new AbortController().signal);
      expect(Object.values(ws.layers).map((l) => l.title)).toContain('Trimmed Layer');
    });

    // 2. Create an unsubmitted point drawing on current map (annex), then switch to Inn map -> drawing auto-committed!
    const pointToolBtn = screen.getByRole('button', { name: 'Add place card' });
    fireEvent.click(pointToolBtn);
    const pointsToggle = screen.getByRole('button', { name: 'Drawing coordinates' });
    fireEvent.click(pointsToggle);
    const pointsTextarea = screen.getByRole('textbox', {
      name: 'Drawing coordinates',
    }) as HTMLTextAreaElement;
    fireEvent.change(pointsTextarea, { target: { value: '[{"x":77,"y":88}]' } });

    fireEvent.click(screen.getByRole('button', { name: 'Inn map' }));
    await waitFor(async () => {
      const ws = await chain.port.read('novel-a', new AbortController().signal);
      expect(
        Object.values(ws.objects).some(
          (o) =>
            o.geometry?.type === 'point' && o.geometry.point.x === 77 && o.geometry.point.y === 88,
        ),
      ).toBe(true);
    });
  });

  it('PromiseDetailPane collapses inline editors on Apply & highlights uncommitted preview; ForeshadowAuthorPanel flushes on close-save', async () => {
    const read = authorRead();
    const controller = createPromiseDraftController();
    render(
      <FluentProvider theme={webLightTheme}>
        <ForeshadowWorkspace projectKey="A" read={read} controller={controller} />
      </FluentProvider>,
    );

    fireEvent.click(screen.getByText('旧钥匙').closest('[data-promise-id]')!);
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '编辑主体说明' }));

    const titleInput = screen.getByRole('textbox', { name: '名称' });
    fireEvent.change(titleInput, { target: { value: '旧钥匙（修订）' } });
    fireEvent.click(screen.getByRole('button', { name: '应用本地预览' }));

    // Inline Subject form collapses after Apply, and warning badge highlights uncommitted preview
    expect(screen.queryByRole('form', { name: '编辑主体说明' })).toBeNull();
    expect(document.querySelector('[data-promise-uncommitted-preview="true"]')).not.toBeNull();

    // Arrangement inline editor also collapses after Apply
    fireEvent.click(screen.getByRole('tab', { name: '计划' }));
    const planRecord = document.querySelector('[data-arrangement-id="plan-a"]') as HTMLElement;
    fireEvent.click(within(planRecord).getByRole('button', { name: '编辑本地安排' }));
    fireEvent.change(screen.getByRole('textbox', { name: '本次指示' }), {
      target: { value: '收束伏笔' },
    });
    fireEvent.click(screen.getByRole('button', { name: '应用本地预览' }));
    expect(controller.getSnapshot().project?.editorId).toBeNull();

    cleanup();

    // Hosted StructurePage auto-commits uncommitted Foreshadow preview via prepareCloseSaveParticipants
    const source: SourceRef = {
      work: { namespace: 'project', workId: 'p-test', registryId: '10000' },
      domain: 'project-document',
      sourceId: 'project.yaml',
      clock: 'project-document-version',
      revision: '1',
      contentHash: 'a'.repeat(64),
    };
    let snap: PromiseWorkspaceSnapshot = {
      source,
      promiseRegistry: promiseRegistrySchema.parse({
        promises: [{ id: 'p1', title: 'Key', summary: 'Summary' }],
        beats: [],
        arrangements: [],
      }),
      episodeOutlines: episodeOutlinesSchema.parse([{ id: 'e1', index: 0, title: 'Ch 1' }]),
      graph: sceneGraphSchema.parse({
        nodes: [
          {
            id: 's1',
            title: 'S1',
            lineTags: ['l1'],
            storyTime: 1,
            presentationOrder: { chapter: 0, pos: 0 },
            episodeId: 'e1',
          },
        ],
        lines: [{ id: 'l1', name: 'Main' }],
        edges: [],
      }),
      progress: {
        status: 'unknown',
        basisRefs: [source],
        gaps: ['actual-coverage-incomplete'],
        entries: [
          {
            subject: {
              id: 'p1',
              title: 'Key',
              summary: 'Summary',
              status: 'open',
              statusOrigin: 'initial',
              paused: false,
              source_type: 'manual',
            },
            disposition: 'active',
            arrangements: [],
            occurrences: [],
            arrangementLinks: [],
            progress: {
              stage: 'unknown',
              fulfillment: 'unknown',
              coverage: 'unknown',
              extent: 'unknown',
              supportOccurrenceIds: [],
            },
          },
        ],
      },
    };
    const commitMock = vi.fn<PromiseWorkspaceDesktopApi['commit']>(async (input) => {
      const reg = applyPromiseLifecycleActions(snap.promiseRegistry!, input.actions, {
        graph: snap.graph!,
        episodes: snap.episodeOutlines!,
      });
      snap = {
        ...snap,
        promiseRegistry: reg,
        source: { ...snap.source, revision: '2', contentHash: 'b'.repeat(64) },
      };
      return {
        ok: true,
        status: 'committed',
        ...snap,
        receipt: {
          actionKey: input.actionKey,
          proposalId: 'pr-1',
          version: 1,
          occurrenceKey: 'occ-1',
        },
      };
    });
    Object.assign(window, {
      closureDesktop: {
        setting: {
          readPromiseWorkspace: vi.fn(async () => ({ ok: true, ...snap })),
          commitPromiseWorkspace: commitMock,
        },
      },
    });
    useAppStore.setState({
      currentProject: { path: 'C:/synthetic/foreshadow-close', name: 'FS', type: 'novel' },
      resolvedLocale: 'en-US',
      refreshSceneGraph: vi.fn(async () => true),
      creativeFields: { scene_graph: snap.graph, episode_outlines: snap.episodeOutlines },
      structureOrder: 'chapter',
      selectedNodeId: null,
    } as any);

    const hosted = render(
      <FluentProvider theme={webLightTheme}>
        <StructurePage />
      </FluentProvider>,
    );
    fireEvent.click(screen.getByRole('tab', { name: 'Foreshadowing' }));
    await screen.findByRole('grid', { name: 'Foreshadowing' });
    fireEvent.click(screen.getByRole('button', { name: 'New local promise' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), {
      target: { value: 'AutoSaved Promise' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create local preview' }));

    expect(
      hosted.container.querySelector('[data-foreshadow-uncommitted-banner="true"]'),
    ).not.toBeNull();

    const failedClose = await prepareCloseSaveParticipants();
    expect(failedClose).toEqual([]);
    expect(commitMock).toHaveBeenCalledTimes(1);
    hosted.unmount();
    useAppStore.setState({ currentProject: null } as any);
  });

  it('CharacterGraphPanel flushes dirty node positions automatically on unmount', async () => {
    const ctx: GraphContext = {
      projectId: 'cg-proj',
      mode: 'authored',
      horizonRef: 'h1',
      storyTimeRef: 't1',
      povRef: 'pov1',
      sourceRevision: 's1',
      projectionRevision: 'p1',
      semanticRevision: 1,
    };
    const key = graphContextKey(ctx);
    const producer: GraphProducerPort = {
      query: async (req) => ({
        requestId: req.requestId,
        context: req.context,
        qualification: { kind: 'producer-qualified', contextKey: key },
        scope: { kind: 'local', focusNodeIds: ['node-a'], depth: 1 },
        completeness: 'complete',
        nodes: [
          {
            id: 'node-a',
            assetCardId: 'card-a',
            label: 'Ada',
            type: 'character',
            aliases: [],
            status: 'available',
            locked: false,
            qualificationKey: key,
          },
        ],
        edges: [],
        diagnostics: [],
        work: { visitedNodes: 1, examinedEdges: 0, sourceReads: 1 },
      }),
      cancel: async () => {},
    };
    const snap: GraphCommandSnapshot = { operations: [], layouts: [], characterAdmissions: [] };
    const saveLayoutMock = vi.fn(async (input: any) => ({
      status: 'saved' as const,
      projectId: input.projectId,
      operationId: input.operationId,
      layoutRevision: 2,
    }));
    const commands: GraphCommandController = {
      subscribe: () => () => {},
      getSnapshot: () => snap,
      mutate: vi.fn() as any,
      undo: vi.fn() as any,
      reconcile: vi.fn() as any,
      saveLayout: saveLayoutMock,
      reconcileLayout: vi.fn() as any,
      admitCharacters: vi.fn() as any,
      reconcileCharacterAdmission: vi.fn() as any,
    };
    const baseLayout: GraphLayout = {
      version: 1,
      projectId: 'cg-proj',
      revision: 1,
      positions: {},
      collapsedNodeIds: [],
      hiddenNodeIds: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };

    let dragFreeHandler: ((ev: CyEvent) => void) | undefined;
    const elementsMap = new Map<string, CyElement>();
    const cyStub: CyCore = {
      add(defs) {
        for (const d of defs) {
          const id = String(d.data?.id ?? '');
          let pos = d.position ? { ...d.position } : { x: 0, y: 0 };
          let dataObj = { ...(d.data as any) };
          elementsMap.set(id, {
            id: () => id,
            empty: () => false,
            data: () => dataObj,
            json: (v) => {
              dataObj = { ...dataObj, ...v.data };
            },
            position: (next?: { x: number; y: number }) => {
              if (next) pos = { ...next };
              return pos;
            },
            remove: () => {
              elementsMap.delete(id);
            },
          });
        }
        return undefined;
      },
      getElementById(id) {
        return (
          elementsMap.get(id) ?? {
            id: () => id,
            empty: () => true,
            data: () => ({ id, domainId: id }),
            json: () => {},
            position: () => ({ x: 0, y: 0 }),
            remove: () => {},
          }
        );
      },
      elements: () => ({
        forEach: (fn) => {
          for (const el of [...elementsMap.values()]) fn(el);
        },
      }),
      batch: (fn) => fn(),
      layout: () => ({ run() {}, stop() {} }),
      on(event: string, selectorOrHandler: any, maybeHandler?: any) {
        if (event === 'dragfree' && typeof maybeHandler === 'function') {
          dragFreeHandler = maybeHandler;
        }
      },
      off() {},
      pan: () => ({ x: 0, y: 0 }),
      zoom: () => 1,
      fit() {},
      resize() {},
      destroy() {},
    };
    const fakeFactory: CytoscapeFactory = () => cyStub;

    const view = render(
      <ClosureFluentProvider>
        <CharacterGraphPanel
          context={ctx}
          options={{
            horizons: [{ value: 'h1', label: 'Whole book' }],
            times: [{ value: 't1', label: 'T1' }],
            viewpoints: [{ value: 'pov1', label: 'Author' }],
          }}
          characterChoices={{
            projectId: 'cg-proj',
            characters: [
              { nodeId: 'node-a', card: { id: 'card-a', name: 'Ada', type: 'character' } },
            ],
            unmappedCharacters: [],
          }}
          initialFocusNodeId="node-a"
          producer={producer}
          commands={commands}
          layout={baseLayout}
          engine={fakeFactory}
          navigation={{
            openEvidence: async () => 'unavailable',
            openCharacter: async () => 'unavailable',
          }}
          onContextChange={async () => {}}
          onRefreshContext={async () => {}}
          newOperationId={() => 'op-auto-1'}
          t={(k) => k}
        />
      </ClosureFluentProvider>,
    );

    await waitFor(() => expect(elementsMap.has('node:node-a')).toBe(true));
    expect(dragFreeHandler).toBeDefined();

    const targetEl = elementsMap.get('node:node-a')!;
    targetEl.position({ x: 120, y: 240 });
    act(() => {
      dragFreeHandler!({ target: targetEl });
    });
    expect(saveLayoutMock).not.toHaveBeenCalled();

    // Unmounting page before debounce expires flushes layout immediately!
    view.unmount();
    expect(saveLayoutMock).toHaveBeenCalledTimes(1);
    expect(saveLayoutMock.mock.calls[0][0]).toMatchObject({
      projectId: 'cg-proj',
      expectedLayoutRevision: 1,
      delta: { positions: { 'node-a': { x: 120, y: 240 } } },
    });
  });
});

describe('CRUD #8, #10, #11 & #12: FormKvTable focus, Ctrl+S / close flush, 400ms debounce & IME guards', () => {
  it('FormKvTable preserves row DOM identity and value-input focus when renaming key onBlur', () => {
    let details: Record<string, unknown> | undefined = { oldKey: 'val1' };
    const onCommit = vi.fn((next) => {
      details = next;
    });
    const view = render(
      <ClosureFluentProvider>
        <FormKvTable details={details} onCommit={onCommit} />
      </ClosureFluentProvider>,
    );

    const keyInput = view.container.querySelector('.card-form-kv-key') as HTMLInputElement;
    const valInputBefore = view.container.querySelector('.card-form-kv-value') as HTMLInputElement;

    fireEvent.change(keyInput, { target: { value: 'renamedKey' } });
    valInputBefore.focus();
    fireEvent.blur(keyInput);

    view.rerender(
      <ClosureFluentProvider>
        <FormKvTable details={details} onCommit={onCommit} />
      </ClosureFluentProvider>,
    );

    const valInputAfter = view.container.querySelector('.card-form-kv-value') as HTMLInputElement;
    expect(onCommit).toHaveBeenCalledWith({ renamedKey: 'val1' });
    expect(valInputAfter).toBe(valInputBefore);
    expect(document.activeElement).toBe(valInputBefore);
  });

  it('flushes focused FormTextControl and ProvenanceForm inputs on Ctrl+S and prepareCloseSaveParticipants', async () => {
    const onTextCommit = vi.fn();
    render(
      <ClosureFluentProvider>
        <FormTextControl label="Summary" value="initial" onCommit={onTextCommit} />
      </ClosureFluentProvider>,
    );

    const input = screen.getByLabelText('Summary') as HTMLInputElement;
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: 'edited while focused' } });
    expect(onTextCommit).not.toHaveBeenCalled();

    // Global Ctrl+S flushes without requiring blur
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    expect(onTextCommit).toHaveBeenCalledTimes(1);
    expect(onTextCommit).toHaveBeenCalledWith('edited while focused');

    // Further edit flushed by prepareCloseSaveParticipants
    fireEvent.change(input, { target: { value: 'edited before window close' } });
    await prepareCloseSaveParticipants();
    expect(onTextCommit).toHaveBeenLastCalledWith('edited before window close');
    cleanup();

    // ProvenanceForm Ctrl+S flush
    const mat: Material = {
      materialId: 'mat-prov-1',
      scope: 'global',
      projectId: null,
      name: 'Original Material',
      category: 'reference',
      provenance: {
        medium: 'article',
        tier: 'original',
        author: 'Old Author',
        lang: 'zh',
        originDate: null,
        description: null,
      },
      sourceRelPath: 'src.md',
      derivedRelPath: 'der.md',
      contentHash: `sha256:${'1'.repeat(64)}`,
      byteSize: 100,
      createdAt: '2026-10-01T00:00:00.000Z',
      updatedAt: '2026-10-01T00:00:00.000Z',
    };
    const updateNameSpy = vi.fn(async (_id: string, name: string) => ({
      ok: true as const,
      material: { ...mat, name },
    }));
    useAppStore.setState({
      resolvedLocale: 'en-US',
      materialDetail: {
        material: mat,
        sourceAbsPath: '/src.md',
        derivedAbsPath: '/der.md',
        previewMarkdown: '',
      },
      materialDetailLoading: false,
      materialDetailError: null,
      loadMaterialDetail: vi.fn(async () => {}),
      updateMaterialName: updateNameSpy,
    } as any);

    const provView = render(
      <ClosureFluentProvider>
        <ProvenanceForm materialId="mat-prov-1" />
      </ClosureFluentProvider>,
    );
    const nameInput = provView.container.querySelector(
      '[data-provenance-field="name"]',
    ) as HTMLInputElement;
    fireEvent.focus(nameInput);
    fireEvent.change(nameInput, { target: { value: 'Saved On Ctrl+S' } });
    expect(updateNameSpy).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    });
    expect(updateNameSpy).toHaveBeenCalledWith('mat-prov-1', 'Saved On Ctrl+S');
  });

  it('debounces MasqueradeIdentitySection & SuppressionArcSection by 400ms and skips IME composition', () => {
    vi.useFakeTimers();
    const onMasqChange = vi.fn();
    const onSuppChange = vi.fn();
    const t = (k: string) => k;

    const { container } = render(
      <div>
        <MasqueradeIdentitySection
          items={[
            {
              personaId: 'm-1',
              codename: 'Raven',
              layer: 'mid_alias',
              isolationAnchors: [],
              knownByCharacterIds: [],
              status: 'tightly_hidden',
            },
          ]}
          currentCardId="c-1"
          otherCharacterCards={[]}
          onChange={onMasqChange}
          t={t}
        />
        <SuppressionArcSection
          arcs={[
            {
              arcId: 'a-1',
              title: 'Seal',
              currentlyActive: false,
              suppressionMode: 'full_seal',
              forbiddenCapabilities: [],
            },
          ]}
          onChange={onSuppChange}
          t={t}
        />
      </div>,
    );

    const maskInput = container.querySelector(
      '[data-masquerade-field="publicMask"]',
    ) as HTMLInputElement;
    // Simulate Chinese IME composition: must NOT emit even after 400ms while composing!
    fireEvent.compositionStart(maskInput);
    fireEvent.change(maskInput, { target: { value: 'xuesheng' } });
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(onMasqChange).not.toHaveBeenCalled();

    fireEvent.change(maskInput, { target: { value: '学生会长' } });
    fireEvent.compositionEnd(maskInput);
    expect(onMasqChange).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(onMasqChange).toHaveBeenCalledTimes(1);
    expect(onMasqChange.mock.calls[0][0][0].publicMask).toBe('学生会长');

    // Suppression rapid keystrokes coalesce into 1 call after 400ms
    const triggerInput = container.querySelector(
      '[data-suppression-field="triggerCondition"]',
    ) as HTMLInputElement;
    fireEvent.change(triggerInput, { target: { value: 'A' } });
    fireEvent.change(triggerInput, { target: { value: 'AB' } });
    fireEvent.change(triggerInput, { target: { value: 'ABC' } });
    expect(onSuppChange).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(onSuppChange).toHaveBeenCalledTimes(1);
    expect(onSuppChange.mock.calls[0][0][0].triggerCondition).toBe('ABC');
  });

  it('guards Enter during IME composition and auto-commits chips on blur across manual inputs', () => {
    const onAddChip = vi.fn();
    render(<FormChipsControl label="Aliases" value={[]} onAdd={onAddChip} onRemove={vi.fn()} />);

    const chipInput = screen.getByLabelText('Aliases');
    fireEvent.compositionStart(chipInput);
    fireEvent.change(chipInput, { target: { value: 'qinglan' } });
    fireEvent.keyDown(chipInput, { key: 'Enter', keyCode: 229, isComposing: true });
    expect(onAddChip).not.toHaveBeenCalled();

    fireEvent.compositionEnd(chipInput);
    fireEvent.change(chipInput, { target: { value: '青岚' } });
    fireEvent.blur(chipInput);
    expect(onAddChip).toHaveBeenCalledExactlyOnceWith('青岚');
    cleanup();

    // OnlineImportDialog (Fluent Dialog portal on document.body) & DeepReadWorkspace IME Enter guards
    const onlineImportUrlSpy = vi.fn();
    Object.assign(window, {
      closureDesktop: {
        materialsOnlineImportUrl: onlineImportUrlSpy,
      },
    });
    const diOpenSpy = vi.fn();
    useAppStore.setState({
      currentProject: { path: 'C:/synthetic/ime', projectId: 'p-ime', name: 'IME', type: 'novel' },
    } as any);
    useAppStore.setState({
      resolvedLocale: 'en-US',
      diCurrentReadingId: 'sess-1',
      diCurrentReadingDetail: {
        session: {
          sessionId: 'sess-1',
          title: 'Read 1',
          docIds: ['d1'],
          turnCount: 0,
          createdAt: '',
          updatedAt: '',
        },
        currentPhysicalPage: 1,
        turns: [],
      },
      diOpenReadingSession: diOpenSpy,
      diLoadReadingSessions: vi.fn(async () => {}),
      loadMaterialsList: vi.fn(async () => {}),
    } as any);

    render(
      <ClosureFluentProvider>
        <OnlineImportDialog open onClose={vi.fn()} />
        <DeepReadWorkspace />
      </ClosureFluentProvider>,
    );

    const urlInput = document.querySelector('[data-online-url-input="true"]') as HTMLInputElement;
    expect(urlInput).not.toBeNull();
    fireEvent.change(urlInput, { target: { value: 'https://example.com' } });
    fireEvent.keyDown(urlInput, { key: 'Enter', keyCode: 229, isComposing: true });
    expect(onlineImportUrlSpy).not.toHaveBeenCalled();

    const jumpInput = screen.getByTestId('di-read-page-input');
    fireEvent.change(jumpInput, { target: { value: '12' } });
    fireEvent.keyDown(jumpInput, { key: 'Enter', keyCode: 229, isComposing: true });
    expect(diOpenSpy).not.toHaveBeenCalled();
    fireEvent.keyDown(jumpInput, { key: 'Enter' });
    expect(diOpenSpy).toHaveBeenCalledWith('sess-1', 12);

    useAppStore.setState({
      currentProject: null,
      diCurrentReadingId: null,
      diCurrentReadingDetail: null,
    } as any);
  });
});

describe('CRUD #13 & #16: ImageStudio wrap, NarrativeTimeline visibility clamp, ChapterWorkbench chip context menu', () => {
  it('removes inline nowrap overrides from ImageStudioEditor topbar and toolbar', () => {
    useAppStore.setState({
      currentProject: { path: 'C:/synthetic/studio-wrap', name: 'Studio', type: 'novel' },
      resolvedLocale: 'en-US',
    } as any);

    const { container } = render(
      <ClosureFluentProvider>
        <ImageStudioEditor />
      </ClosureFluentProvider>,
    );

    const topbar = container.querySelector('.image-studio-topbar') as HTMLElement;
    const toolbar = container.querySelector('.image-studio-toolbar') as HTMLElement;
    expect(topbar).not.toBeNull();
    expect(toolbar).not.toBeNull();
    expect(topbar.style.flexWrap).toBe('');
    expect(toolbar.style.flexWrap).toBe('');
    useAppStore.setState({ currentProject: null } as any);
  });

  it('clamps NarrativeTimelinePanel line-visibility popup inside viewport and opens ChapterWorkbench scene chip context menu', () => {
    const graph = sceneGraphSchema.parse({
      lines: [
        { id: 'l_main', name: 'Main Line', topology_role: 'converging', is_main_thread: true },
      ],
      nodes: [
        {
          id: 's_ch1',
          lineTags: ['l_main'],
          storyTime: 1,
          role: 'normal',
          presentationOrder: { chapter: 0, pos: 0 },
          title: 'Chapter Scene',
        },
        {
          id: 's_pending',
          lineTags: ['l_main'],
          storyTime: 2,
          role: 'normal',
          presentationOrder: { chapter: PENDING_CHAPTER_SENTINEL, pos: 0 },
          title: 'Pending Scene',
        },
      ],
      edges: [],
    });
    const episodes = episodeOutlinesSchema.parse([{ id: 'e0', index: 0, title: 'Ep 1' }]);

    Object.defineProperty(window, 'innerWidth', { value: 600, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 400, configurable: true });

    useAppStore.setState({
      creativeFields: { scene_graph: graph, episode_outlines: episodes },
      overlayToggles: {
        validation: true,
        displacement: true,
        visibility: true,
        emotion: false,
        pacing: false,
      },
      resolvedLocale: 'en-US',
      selectedNodeId: null,
    } as any);

    const { container } = render(
      <ClosureFluentProvider>
        <NarrativeTimelinePanel />
        <ChapterWorkbench />
      </ClosureFluentProvider>,
    );

    // 1. Right-click lane label near bottom-right corner -> click "Set hidden-until" -> visibility popup clamped inside 600x400!
    const laneLabel = container.querySelector('[data-lane-id="l_main"]') as HTMLElement;
    fireEvent.contextMenu(laneLabel, { clientX: 590, clientY: 390 });
    const hiddenItem = Array.from(document.querySelectorAll('.timeline-ctx-item')).find((el) =>
      /hidden|隐藏/i.test(el.textContent ?? ''),
    ) as HTMLElement;
    expect(hiddenItem).toBeDefined();
    fireEvent.click(hiddenItem);

    const visPopup = screen.getByTestId('timeline-visibility-input');
    expect(Number.parseFloat(visPopup.style.left)).toBeLessThanOrEqual(600 - 280);
    expect(Number.parseFloat(visPopup.style.top)).toBeLessThanOrEqual(400 - 84);
    fireEvent.keyDown(visPopup.querySelector('input')!, { key: 'Escape' });

    // 2. Right-click scene chip in ChapterWorkbench (lower zone) -> opens scene context menu with Rename / Role / Delete!
    const wbChip = container.querySelector('.workbench-chip[data-node-id="s_ch1"]') as HTMLElement;
    expect(wbChip).not.toBeNull();
    fireEvent.contextMenu(wbChip, { clientX: 120, clientY: 160 });

    const menuItems = Array.from(document.querySelectorAll('.timeline-ctx-item')).map(
      (el) => el.textContent ?? '',
    );
    expect(menuItems.length).toBeGreaterThanOrEqual(6);

    // Also works on pending scene chip in ChapterWorkbench!
    fireEvent.click(document.body);
    const pendingChip = container.querySelector(
      '.workbench-chip[data-node-id="s_pending"]',
    ) as HTMLElement;
    expect(pendingChip).not.toBeNull();
    fireEvent.contextMenu(pendingChip, { clientX: 140, clientY: 180 });
    expect(document.querySelectorAll('.timeline-ctx-item').length).toBeGreaterThanOrEqual(6);
  });
});
