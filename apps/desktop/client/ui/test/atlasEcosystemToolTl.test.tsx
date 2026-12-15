// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/shared/api/assets', () => ({
  readAssetsDirectory: (...args: any[]) =>
    (window as any).closureDesktop?.fs?.readDirectory?.(...args) ?? Promise.resolve([]),
  listAssets: (...args: any[]) =>
    (window as any).closureDesktop?.assets?.listAssets?.(...args) ?? Promise.resolve([]),
  upsertAsset: (...args: any[]) =>
    (window as any).closureDesktop?.assets?.upsertAsset?.(...args) ?? Promise.resolve(undefined),
  updateAsset: (...args: any[]) =>
    (window as any).closureDesktop?.assets?.updateAsset?.(...args) ?? Promise.resolve(undefined),
  deleteAsset: (...args: any[]) =>
    (window as any).closureDesktop?.assets?.deleteAsset?.(...args) ?? Promise.resolve(undefined),
  deleteEntry: (...args: any[]) =>
    (window as any).closureDesktop?.fs?.deleteEntry?.(...args) ?? Promise.resolve(undefined),
  pathExists: (...args: any[]) =>
    (window as any).closureDesktop?.fs?.pathExists?.(...args) ?? Promise.resolve(false),
  saveBase64Image: (...args: any[]) =>
    (window as any).closureDesktop?.fs?.saveBase64Image?.(...args) ?? Promise.resolve({}),
  showItemInFolder: (...args: any[]) =>
    (window as any).closureDesktop?.system?.showItemInFolder?.(...args),
  importAssets: (...args: any[]) =>
    (window as any).closureDesktop?.assets?.importAssets?.(...args) ?? Promise.resolve([]),
}));
import type {
  DeepInquiryDetailResult,
  DeepInquiryRunSummary,
  ModelConfig,
} from '@closure/shared-contracts';
import type {
  ImageStudioRequest,
  ImageStudioView,
  StudioWireResult,
} from '@closure/shared-contracts/contracts/image-studio';
import type { AtlasProjectSnapshot } from '../src/shared/api/atlasEcosystem';
import { ScenarioLauncherSection } from '../src/features/deep-creative/v2/ScenarioLauncherSection';
import {
  DualStyleReportReader,
  extractAtlasRouteFromReport,
} from '../src/features/deep-creative/v2/DualStyleReportReader';
import { ImageStudioEditor } from '../src/features/editor/visualAssets/studio/ImageStudioEditor';
import { StudioOperationPanel } from '../src/features/editor/visualAssets/studio/StudioOperationPanel';
import { AssetsPanel } from '../src/features/assets/AssetsPanel';
import { TimelinePanel, summarizeAtlasCommitDiff } from '../src/features/timeline/TimelinePanel';
import { useAppStore } from '../src/shared/store/appStore';
import { useToastStore } from '../src/shared/store/toastStore';
import { loadYamlDocument } from '../src/shared/utils/yaml';
import zhDcRaw from '../src/shared/i18n/zh-CN/workbench.yaml?raw';
import enDcRaw from '../src/shared/i18n/en-US/workbench.yaml?raw';
import zhStudioRaw from '../src/shared/i18n/zh-CN/visualStudio.yaml?raw';
import enStudioRaw from '../src/shared/i18n/en-US/visualStudio.yaml?raw';
import zhAssetsRaw from '../src/shared/i18n/zh-CN/visualStudio.yaml?raw';
import enAssetsRaw from '../src/shared/i18n/en-US/visualStudio.yaml?raw';
import zhTimelineRaw from '../src/shared/i18n/zh-CN/world.yaml?raw';
import enTimelineRaw from '../src/shared/i18n/en-US/world.yaml?raw';

if (typeof window !== 'undefined' && typeof window.ResizeObserver !== 'function') {
  Object.defineProperty(window, 'ResizeObserver', {
    value: class ResizeObserverStub {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
    configurable: true,
    writable: true,
  });
}

const PROJECT_PATH = 'C:/proj/atlas-ecosystem-demo';
const initialStoreState = useAppStore.getState();

function flattenKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const next = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      keys.push(...flattenKeys(v as Record<string, unknown>, next));
    } else {
      keys.push(next);
    }
  }
  return keys.sort();
}

function makeAtlasSnapshot(overrides: Partial<AtlasProjectSnapshot> = {}): AtlasProjectSnapshot {
  return {
    hasAtlas: true,
    revision: 3,
    projectId: 'proj-atlas-1',
    domains: [
      { domainId: 'dom-north', title: '北境疆域', geometryKind: 'plane', mapIds: ['map-north'] },
    ],
    maps: [
      {
        mapId: 'map-north',
        title: '北境疆域图',
        domainId: 'dom-north',
        viewKind: 'region',
        hasBaseImage: false,
        objectCount: 3,
        connectionCount: 2,
      },
    ],
    locationBindings: [
      {
        objectId: 'obj-pine',
        locationId: 'loc-pine',
        title: '黑松岭',
        kind: 'settlement',
        domainId: 'dom-north',
        mapId: 'map-north',
        mapTitle: '北境疆域图',
        hierarchyPath: ['北境疆域', '黑松岭'],
        fogVisibility: 'public',
        sceneIds: [],
        neighborCount: 1,
        neighbors: [],
      },
      {
        objectId: 'obj-bridge',
        locationId: 'loc-bridge',
        title: '断魂桥',
        kind: 'landmark',
        domainId: 'dom-north',
        mapId: 'map-north',
        mapTitle: '北境疆域图',
        hierarchyPath: ['北境疆域', '断魂桥'],
        fogVisibility: 'public',
        sceneIds: [],
        neighborCount: 2,
        neighbors: [],
      },
      {
        objectId: 'obj-frost',
        locationId: 'loc-frost',
        title: '寒霜城',
        kind: 'settlement',
        domainId: 'dom-north',
        mapId: 'map-north',
        mapTitle: '北境疆域图',
        hierarchyPath: ['北境疆域', '寒霜城'],
        fogVisibility: 'public',
        sceneIds: [],
        neighborCount: 1,
        neighbors: [],
      },
    ],
    unmappedLocations: [],
    characterPlacements: [],
    collisionAlerts: [],
    territoryOverlays: [],
    fogBindings: [],
    customTableLocationMetrics: [],
    syncInboxCount: 0,
    ...overrides,
  };
}

function makeRunDetail(markdown: string): DeepInquiryDetailResult {
  const run: DeepInquiryRunSummary = {
    runId: 'run-spatial-1',
    projectPath: PROJECT_PATH,
    slug: 'spatial-siege',
    mode: 'research',
    title: '北境合围路线推演',
    rootQuestion: '如何从黑松岭经断魂桥奇袭寒霜城？',
    genrePreset: 'mystery-asymmetry',
    scalePreset: 'standard',
    status: 'completed',
    currentPhase: 'report',
    dualLoopRound: 1,
    activeSistersCount: 0,
    unreadResults: 0,
    pendingAuthorDecisionCount: 0,
    tokensSettled: 12000,
    unlimitedCeiling: true,
    leaseHealth: 'healthy',
    artifactDirRelPath: 'research/spatial-siege',
    createdAtMs: 1_700_000_000_000,
    updatedAtMs: 1_700_000_050_000,
  };
  return {
    ok: true,
    run,
    nodes: [],
    edges: [],
    cards: [],
    contradictions: [],
    divergenceOptions: [],
    sources: [],
    consultations: [],
    steerReceipts: [],
    narrativeReportMarkdown: markdown,
    auditReportMarkdown: markdown,
    applyPlanCandidateCount: 0,
  };
}

function makeModelConfig(): ModelConfig {
  return {
    keys: [
      {
        id: 'key-img',
        name: 'Test Studio Key',
        protocol: 'openai-compatible',
        apiKey: 'secret',
        baseUrl: 'https://example.invalid',
        models: [{ id: 'img-model-1', alias: 'Img v1', enabled: true, capability: 'image' }],
      },
    ],
  } as unknown as ModelConfig;
}

function makeStudioView(overrides: Partial<ImageStudioView> = {}): ImageStudioView {
  return {
    binding: {
      closureProjectId: 'proj-atlas-1',
      hostSessionId: 'host-1',
      documentId: 'doc-1',
    },
    revision: 2,
    projectRevision: 5,
    workbench: { version: 2, tabs: [], activeTabId: '' },
    media: [
      {
        assetId: 'media-1',
        version: 1,
        novelId: 'proj-atlas-1',
        registryId: 'reg-1',
        relativePath: 'assets/images/frost-citadel.png',
        sha256: 'sha-frost-1',
        mimeType: 'image/png',
        width: 1024,
        height: 1024,
        provenance: {
          kind: 'import',
          sourceName: 'frost-citadel.png',
          receivedAt: '2026-11-20T00:00:00Z',
          upstreamVersionId: null,
        },
        stage: 'indexed',
        error: null,
      },
    ],
    uses: [],
    sourceEntries: [
      {
        kind: 'asset-card',
        label: '寒霜城',
        cardType: 'location',
        context: {
          novelId: 'proj-atlas-1',
          sourceId: 'asset-card:loc-frost',
          expectedSourceRevision: '5',
          horizon: null,
          storyTime: null,
          viewpoint: null,
          referenceRoles: [],
          returnTarget: { kind: 'asset-card', cardId: 'loc-frost' },
        },
      },
    ],
    usageTargets: [
      {
        label: '寒霜城',
        sourceId: 'atlas-object:obj-frost',
        sourceRevision: '3',
        target: { kind: 'atlas-landmark-visual', subjectId: 'obj-frost', slot: 'concept' },
      },
    ],
    operations: {
      entries: [
        {
          handle: { conversationId: 'conv-1', operationId: 'op-1' },
          start: {
            operationId: 'op-1',
            workVersionId: 'ver-1',
            directionId: 'dir-1',
            purpose: 'location',
            samples: 1,
            maxImages: 2,
            source: {
              novelId: 'proj-atlas-1',
              sourceId: 'asset-card:loc-frost',
              sourceRevision: '5',
              sourceHash: 'hash-1',
              horizon: null,
              storyTime: null,
              viewpoint: null,
            },
            target: {
              connectionId: 'key-img',
              modelId: 'img-model-1',
              configurationRevision: '1',
              executionIdentity: 'id-1',
            },
          } as any,
          contextSourceId: 'asset-card:loc-frost',
        },
      ],
      hasMore: false,
    },
    ...overrides,
  };
}

describe('Wave 8B Batch 8B.2: DeepInquiry × ImageStudio/Assets × Timeline Atlas Ecosystem UI', () => {
  beforeEach(() => {
    useAppStore.setState(initialStoreState, true);
    // Set currentProject first so installProjectSubscription's project-switch
    // reset runs before each test installs per-test atlasSnapshot/atlasHostTarget.
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: {
        projectId: 'proj-atlas-1',
        name: 'Demo',
        path: PROJECT_PATH,
        type: 'novel',
      },
    } as any);
    useToastStore.setState({ toasts: [] } as any);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    delete (window as any).closureDesktop;
  });

  describe('i18n 1:1 key symmetry across all 4 YAML pairs', () => {
    it.each([
      ['deepCreative.yaml', zhDcRaw, enDcRaw],
      ['imageStudio.yaml', zhStudioRaw, enStudioRaw],
      ['assets.yaml', zhAssetsRaw, enAssetsRaw],
      ['timeline.yaml', zhTimelineRaw, enTimelineRaw],
    ])('%s has identical zh-CN and en-US key trees', (_name, zhRaw, enRaw) => {
      const zh = loadYamlDocument(zhRaw) as Record<string, unknown>;
      const en = loadYamlDocument(enRaw) as Record<string, unknown>;
      expect(flattenKeys(zh)).toEqual(flattenKeys(en));
    });
  });

  describe('DeepInquiry × Atlas (ScenarioLauncherSection & DualStyleReportReader)', () => {
    it('hides spatial collapsible when project has no Atlas, and shows + injects topology when Atlas exists', async () => {
      const diCreateRun = vi.fn(async () => ({
        ok: true,
        run: makeRunDetail('').run,
      }));
      useAppStore.setState({
        resolvedLocale: 'zh-CN',
        currentProject: {
          projectId: 'proj-atlas-1',
          name: 'Demo',
          path: PROJECT_PATH,
          type: 'novel',
        },
        materialsList: [],
        loadMaterialsList: vi.fn(async () => {}),
        diCreateRun,
        atlasSnapshot: makeAtlasSnapshot({ hasAtlas: false, maps: [], locationBindings: [] }),
        atlasSnapshotProjectPath: PROJECT_PATH,
        refreshAtlasSnapshot: vi.fn(async () => null),
      } as any);

      const { rerender } = render(<ScenarioLauncherSection />);
      expect(screen.queryByTestId('di-spatial-collapsible-header')).toBeNull();

      useAppStore.setState({
        atlasSnapshot: makeAtlasSnapshot(),
        atlasSnapshotProjectPath: PROJECT_PATH,
      } as any);
      rerender(<ScenarioLauncherSection />);

      // Visible on worldbuilding (default), hidden on psychology
      expect(screen.getByTestId('di-spatial-collapsible-header')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: /人物心理/ }));
      expect(screen.queryByTestId('di-spatial-collapsible-header')).toBeNull();

      // Switch to plot-fork, expand spatial collapsible, pick route & template, submit
      fireEvent.click(screen.getByRole('button', { name: /剧情分岔/ }));
      fireEvent.click(screen.getByTestId('di-spatial-collapsible-header'));
      fireEvent.change(screen.getByTestId('di-spatial-from-select'), {
        target: { value: 'obj-pine' },
      });
      fireEvent.change(screen.getByTestId('di-spatial-to-select'), {
        target: { value: 'obj-frost' },
      });
      fireEvent.click(screen.getByTestId('di-spatial-template-siege'));

      const questionInput = screen.getByPlaceholderText(/用自然语言写下你想推演/);
      fireEvent.change(questionInput, { target: { value: '敌军封桥后能否突围？' } });
      fireEvent.click(screen.getByTestId('di-start-run-btn'));

      await waitFor(() => expect(diCreateRun).toHaveBeenCalledTimes(1));
      const payload = (
        diCreateRun.mock.calls as unknown as Array<[{ rootQuestion: string }]>
      )[0]![0];
      expect(payload.rootQuestion).toContain('敌军封桥后能否突围？');
      expect(payload.rootQuestion).toContain('附带地图沙盘与咽喉路线');
      expect(payload.rootQuestion).toContain('黑松岭 → 寒霜城');
      expect(payload.rootQuestion).toContain('战争合围推演');
    });

    it('consumes incoming atlasHostTarget.host === deepInquiry and prefills route + template', async () => {
      const clearAtlasHostTarget = vi.fn();
      useAppStore.setState({
        resolvedLocale: 'zh-CN',
        currentProject: {
          projectId: 'proj-atlas-1',
          name: 'Demo',
          path: PROJECT_PATH,
          type: 'novel',
        },
        materialsList: [],
        loadMaterialsList: vi.fn(async () => {}),
        atlasSnapshot: makeAtlasSnapshot(),
        atlasSnapshotProjectPath: PROJECT_PATH,
        refreshAtlasSnapshot: vi.fn(async () => null),
        atlasHostTarget: {
          projectPath: PROJECT_PATH,
          requestId: 42,
          sourceMapId: 'map-north',
          target: {
            host: 'deepInquiry',
            scenarioId: 'spatial-tactics',
            fromObjectId: 'obj-pine',
            toObjectId: 'obj-frost',
            objectIds: ['obj-pine', 'obj-bridge', 'obj-frost'],
            mapId: 'map-north',
          },
        },
        clearAtlasHostTarget,
      } as any);

      render(<ScenarioLauncherSection />);
      await waitFor(() => expect(clearAtlasHostTarget).toHaveBeenCalledWith(42));
      expect(screen.getByTestId('di-spatial-handoff-banner')).toBeTruthy();
      expect((screen.getByTestId('di-spatial-from-select') as HTMLSelectElement).value).toBe(
        'obj-pine',
      );
      expect((screen.getByTestId('di-spatial-to-select') as HTMLSelectElement).value).toBe(
        'obj-frost',
      );
      expect(screen.getByTestId('di-spatial-focus-summary').textContent).toContain(
        '黑松岭 → 断魂桥 → 寒霜城',
      );
    });

    it('extracts route references from report and dispatches focusWorldMap inquiry-route-preview', () => {
      const snapshot = makeAtlasSnapshot();
      const detected = extractAtlasRouteFromReport(
        '建议奇兵走路线：黑松岭 → 断魂桥 → 寒霜城，绕开主军正面防线。',
        snapshot.locationBindings,
      );
      expect(detected).toEqual({
        objectIds: ['obj-pine', 'obj-bridge', 'obj-frost'],
        titles: ['黑松岭', '断魂桥', '寒霜城'],
        label: '黑松岭 → 断魂桥 → 寒霜城',
      });

      const focusWorldMap = vi.fn();
      const diCloseRun = vi.fn();
      useAppStore.setState({
        resolvedLocale: 'zh-CN',
        activePage: 'writing',
        currentProject: {
          projectId: 'proj-atlas-1',
          name: 'Demo',
          path: PROJECT_PATH,
          type: 'novel',
        },
        atlasSnapshot: snapshot,
        atlasSnapshotProjectPath: PROJECT_PATH,
        refreshAtlasSnapshot: vi.fn(async () => snapshot),
        focusWorldMap,
        diCloseRun,
        diMarkRunSeen: vi.fn(async () => true),
        diStageApplyPlan: vi.fn(async () => null),
        atlasHostTarget: {
          projectPath: PROJECT_PATH,
          requestId: 77,
          target: {
            host: 'deepInquiry',
            scenarioId: 'plot-fork',
            objectIds: ['obj-pine', 'obj-frost'],
          },
        },
      } as any);

      render(
        <DualStyleReportReader
          detail={makeRunDetail(
            '### 路线建议\n黑松岭 → 断魂桥 → 寒霜城 是唯一未被封锁的夜袭路径。',
          )}
        />,
      );

      expect(screen.getByTestId('di-atlas-route-preview-bar').textContent).toContain(
        '黑松岭 → 断魂桥 → 寒霜城',
      );
      fireEvent.click(screen.getByTestId('di-preview-route-on-atlas-btn'));
      expect(focusWorldMap).toHaveBeenCalledWith(
        PROJECT_PATH,
        {
          kind: 'inquiry-route-preview',
          objectIds: ['obj-pine', 'obj-bridge', 'obj-frost'],
          label: '黑松岭 → 断魂桥 → 寒霜城',
        },
        expect.objectContaining({
          returnOrigin: expect.objectContaining({ contextId: 'deepInquiry' }),
        }),
      );

      // Incoming Atlas handoff banner in report reader routes back to launcher
      fireEvent.click(screen.getByTestId('di-report-return-launcher-btn'));
      expect(diCloseRun).toHaveBeenCalledTimes(1);
    });
  });

  describe('ImageStudio × Atlas (ImageStudioEditor & StudioOperationPanel)', () => {
    it('prefills landmark brief from atlasHostTarget.host === imageStudio with zero automatic generation spend', async () => {
      const studioRequest = vi.fn(
        async (input: ImageStudioRequest): Promise<StudioWireResult> => ({
          ok: true,
          data: null,
          view: makeStudioView({
            binding: {
              closureProjectId: 'proj-atlas-1',
              hostSessionId: 'host-1',
              documentId: 'doc-1',
            },
          }),
        }),
      );
      (window as any).closureDesktop = {
        imageStudio: { request: studioRequest },
        atlas: {
          getSnapshot: vi.fn(async () => makeAtlasSnapshot()),
          adoptAssetAsBaseImage: vi.fn(async () => ({ ok: true, mapId: 'map-north' })),
        },
      };

      const clearAtlasHostTarget = vi.fn();
      useAppStore.setState({
        resolvedLocale: 'zh-CN',
        currentProject: {
          projectId: 'proj-atlas-1',
          name: 'Demo',
          path: PROJECT_PATH,
          type: 'novel',
        },
        modelConfig: makeModelConfig(),
        creativeFields: {
          asset_cards: [
            {
              id: 'loc-frost',
              type: 'location',
              name: '寒霜城',
              environment: '暴雪覆盖的玄铁关城',
            },
          ],
        },
        atlasSnapshot: makeAtlasSnapshot(),
        atlasSnapshotProjectPath: PROJECT_PATH,
        refreshAtlasSnapshot: vi.fn(async () => makeAtlasSnapshot()),
        clearAtlasHostTarget,
        atlasHostTarget: {
          projectPath: PROJECT_PATH,
          requestId: 99,
          sourceMapId: 'map-north',
          target: {
            host: 'imageStudio',
            locationCardId: 'loc-frost',
            objectId: 'obj-frost',
            objectTitle: '寒霜城',
            storyStateSummary: '第 12 章北墙战损',
            asOfStoryTime: '第12章',
            intent: 'generate-landmark',
          },
        },
      } as any);

      render(<ImageStudioEditor />);
      await waitFor(() => expect(clearAtlasHostTarget).toHaveBeenCalledWith(99));
      expect(screen.getByTestId('studio-atlas-handoff-banner').textContent).toContain('寒霜城');

      // Switch ImageStudioTagBlockEditor to text mode and verify prefilled intent without firing generation
      fireEvent.click(screen.getByTestId('vs-prompt-mode-text'));
      await waitFor(() => {
        const textareas = screen.getAllByRole('textbox') as HTMLTextAreaElement[];
        expect(
          textareas.some(
            (el) =>
              el.value.includes('寒霜城') &&
              el.value.includes('第 12 章北墙战损') &&
              el.value.includes('暴雪覆盖的玄铁关城'),
          ),
        ).toBe(true);
      });

      const paidCalls = studioRequest.mock.calls.filter(
        ([req]) => req.action === 'operation' || req.action === 'operation-plan',
      );
      expect(paidCalls).toHaveLength(0);
    });

    it('adopts generated candidate as map base image (entering base-image-align) and binds as landmark visual', async () => {
      const focusWorldMap = vi.fn();
      const adoptAssetAsBaseImageMock = vi.fn(async () => ({ ok: true, mapId: 'map-north' }));
      const studioRequest = vi.fn(async (input: ImageStudioRequest): Promise<StudioWireResult> => {
        const baseView = makeStudioView();
        if (input.action === 'operation' && input.operation.method === 'start') {
          return {
            ok: true,
            data: {
              handle: { conversationId: 'conv-1', operationId: 'op-1' },
              revision: 1,
              phase: 'awaiting-selection',
              requestedCount: 1,
              receivedCount: 1,
              importedCount: 1,
              maxImages: 2,
              remainingImages: 1,
              target: {
                connectionId: 'key-img',
                modelId: 'img-model-1',
                configurationRevision: '1',
                executionIdentity: 'id-1',
              },
              attempts: [],
              candidates: [
                {
                  candidateId: 'cand-1',
                  directionId: 'dir-1',
                  sampleId: 's1',
                  status: 'imported',
                  assetId: 'media-1',
                  assetVersion: 1,
                  contentHash: 'sha-frost-1',
                },
              ],
            },
            view: baseView,
          };
        }
        return { ok: true, data: null, view: baseView };
      });

      (window as any).closureDesktop = {
        imageStudio: { request: studioRequest },
        atlas: {
          getSnapshot: vi.fn(async () => makeAtlasSnapshot()),
          adoptAssetAsBaseImage: adoptAssetAsBaseImageMock,
        },
      };

      useAppStore.setState({
        resolvedLocale: 'zh-CN',
        currentProject: {
          projectId: 'proj-atlas-1',
          name: 'Demo',
          path: PROJECT_PATH,
          type: 'novel',
        },
        atlasSnapshot: makeAtlasSnapshot(),
        atlasSnapshotProjectPath: PROJECT_PATH,
        refreshAtlasSnapshot: vi.fn(async () => makeAtlasSnapshot()),
        focusWorldMap,
      } as any);

      const studio = makeStudioView();
      render(
        <StudioOperationPanel
          projectPath={PROJECT_PATH}
          studio={studio}
          config={makeModelConfig()}
          blocked={false}
          saveDraft={async () => studio}
          publish={() => {}}
          setBusy={() => {}}
          pendingSubmission={null}
          setPendingSubmission={() => {}}
          openContext={async () => {}}
          saveReference={async () => {}}
          openManual={() => {}}
          manageConnection={() => {}}
          t={(key, vars) => {
            if (vars) {
              return Object.entries(vars).reduce(
                (acc, [k, v]) => acc.replace(`{${k}}`, String(v)),
                key,
              );
            }
            return key;
          }}
        />,
      );

      // Restore the history entry so candidate card renders
      const historySelect = screen.getByLabelText(
        'imageStudio.operation.history',
      ) as HTMLSelectElement;
      const firstHistoryVal = historySelect.options[1]?.value ?? '';
      fireEvent.change(historySelect, { target: { value: firstHistoryVal } });
      fireEvent.click(screen.getByRole('button', { name: 'imageStudio.operation.restore' }));

      const setBaseBtn = await screen.findByTestId('studio-set-atlas-base-cand-1');
      fireEvent.click(setBaseBtn);

      await waitFor(() =>
        expect(adoptAssetAsBaseImageMock).toHaveBeenCalledWith({
          projectPath: PROJECT_PATH,
          mapId: 'map-north',
          relativePath: 'assets/images/frost-citadel.png',
        }),
      );
      expect(focusWorldMap).toHaveBeenCalledWith(
        PROJECT_PATH,
        {
          kind: 'base-image-align',
          assetRelativePath: 'assets/images/frost-citadel.png',
          mapId: 'map-north',
        },
        expect.objectContaining({ returnOrigin: expect.objectContaining({ page: 'image_gen' }) }),
      );

      // Bind as landmark concept art via Fluent Dialog
      fireEvent.click(screen.getByTestId('studio-bind-atlas-landmark-cand-1'));
      const dialog = await screen.findByTestId('studio-bind-landmark-dialog');
      fireEvent.click(within(dialog).getByTestId('studio-atlas-landmark-confirm-btn'));

      await waitFor(() =>
        expect(studioRequest).toHaveBeenCalledWith(
          expect.objectContaining({
            action: 'bind',
            assetId: 'media-1',
            target: { kind: 'atlas-landmark-visual', subjectId: 'obj-frost', slot: 'concept' },
          }),
        ),
      );
    });
  });

  describe('AssetsPanel × Atlas', () => {
    it('adopts asset as map base image (entering base-image-align) and binds landmark weak reference', async () => {
      const focusWorldMap = vi.fn();
      const adoptAssetAsBaseImageMock = vi.fn(async () => ({ ok: true, mapId: 'map-north' }));
      const updateAssetMock = vi.fn(async () => undefined);

      (window as any).closureDesktop = {
        fs: {
          readDirectory: vi.fn(async () => [
            { name: 'frost-citadel.png', path: '/frost-citadel.png', isDir: false },
          ]),
          deleteEntry: vi.fn(async () => undefined),
          pathExists: vi.fn(async () => false),
          saveBase64Image: vi.fn(async () => ({})),
        },
        assets: {
          listAssets: vi.fn(async () => [
            {
              assetId: 'asset-frost-1',
              projectId: 'proj-atlas-1',
              assetType: 'image',
              assetName: '寒霜城外景',
              assetGroup: '场景',
              assetStatus: 'active',
              relativePath: 'assets/images/frost-citadel.png',
              summary: '雪夜城楼',
              version: 1,
              updatedAt: '2026-11-20T00:00:00.000Z',
            },
          ]),
          upsertAsset: vi.fn(async () => undefined),
          updateAsset: updateAssetMock,
          deleteAsset: vi.fn(async () => undefined),
          importAssets: vi.fn(async () => []),
        },
        system: { showItemInFolder: vi.fn() },
        atlas: {
          getSnapshot: vi.fn(async () => makeAtlasSnapshot()),
          adoptAssetAsBaseImage: adoptAssetAsBaseImageMock,
        },
      };

      useAppStore.setState({
        resolvedLocale: 'zh-CN',
        currentProject: {
          projectId: 'proj-atlas-1',
          name: 'Demo',
          path: PROJECT_PATH,
          type: 'novel',
        },
        atlasSnapshot: makeAtlasSnapshot(),
        atlasSnapshotProjectPath: PROJECT_PATH,
        refreshAtlasSnapshot: vi.fn(async () => makeAtlasSnapshot()),
        focusWorldMap,
      } as any);

      render(<AssetsPanel />);
      const assetCard = await screen.findByText('寒霜城外景');
      fireEvent.click(assetCard);

      await screen.findByTestId('asset-atlas-section');

      // 1. Bind as landmark concept art & verify weak reference writeback + badge
      fireEvent.click(screen.getByTestId('asset-bind-atlas-landmark-btn'));
      const bindDialog = await screen.findByTestId('asset-bind-landmark-dialog');
      fireEvent.change(within(bindDialog).getByTestId('asset-atlas-landmark-select'), {
        target: { value: 'obj-frost' },
      });
      fireEvent.click(within(bindDialog).getByTestId('asset-atlas-landmark-confirm-btn'));

      await waitFor(() =>
        expect(updateAssetMock).toHaveBeenCalledWith(
          'proj-atlas-1',
          'asset-frost-1',
          expect.objectContaining({
            summary: expect.stringContaining('[atlas-landmark:obj-frost|寒霜城]'),
          }),
        ),
      );
      expect(await screen.findByTestId('asset-linked-landmark-badge')).toBeTruthy();

      // 2. Adopt as map base image & jump into base-image-align corner drag mode
      fireEvent.click(screen.getByTestId('asset-set-atlas-base-btn'));
      await waitFor(() =>
        expect(adoptAssetAsBaseImageMock).toHaveBeenCalledWith({
          projectPath: PROJECT_PATH,
          mapId: 'map-north',
          relativePath: 'assets/images/frost-citadel.png',
        }),
      );
      expect(focusWorldMap).toHaveBeenCalledWith(
        PROJECT_PATH,
        {
          kind: 'base-image-align',
          assetRelativePath: 'assets/images/frost-citadel.png',
          mapId: 'map-north',
        },
        expect.objectContaining({ returnOrigin: expect.objectContaining({ page: 'assets' }) }),
      );
    });
  });

  describe('TimelinePanel × Atlas', () => {
    it('computes accurate creator-friendly summary for maps/atlas.json diffs', () => {
      const parentAtlas = JSON.stringify({
        objects: {
          'obj-pine': { title: '黑松岭', storyState: 'intact' },
        },
        connections: {
          'conn-1': { from: 'obj-pine', to: 'obj-bridge', blocked: false },
        },
        maps: {
          'map-north': { title: '北境疆域图' },
        },
      });
      const nextAtlas = JSON.stringify({
        objects: {
          'obj-pine': { title: '黑松岭', storyState: 'intact' },
          'obj-bridge': { title: '断魂桥', storyState: 'destroyed' },
          'obj-frost': { title: '寒霜城', storyState: 'sieged' },
        },
        connections: {
          'conn-1': { from: 'obj-pine', to: 'obj-bridge', blocked: true },
        },
        maps: {
          'map-north': { title: '北境疆域图' },
        },
      });

      const summary = summarizeAtlasCommitDiff(
        { content: nextAtlas, parentContent: parentAtlas, status: 'modified' },
        'modified',
      );
      expect(summary.parsed).toBe(true);
      expect(summary.addedLocations).toBe(2);
      expect(summary.removedLocations).toBe(0);
      expect(summary.passageOrStateChanges).toBe(1);
    });

    it('renders maps/atlas.json summary in commit diff and spatial evolution hint on if/* branches', async () => {
      const now = Math.floor(Date.now() / 1000);
      const prevJson = JSON.stringify({
        objects: { 'obj-pine': { title: '黑松岭' } },
        connections: { 'c-1': { blocked: false } },
      });
      const nextJson = JSON.stringify({
        objects: {
          'obj-pine': { title: '黑松岭' },
          'obj-bridge': { title: '断魂桥' },
          'obj-frost': { title: '寒霜城' },
        },
        connections: { 'c-1': { blocked: true } },
      });

      (window as any).closureDesktop = {
        agent: { onToolEvent: () => () => {} },
        git: {
          gitIsRepo: vi.fn(async () => true),
          gitLog: vi.fn(async () => [
            {
              oid: 'commit-atlas-1',
              parents: ['commit-root'],
              message: '更新北境地图与断桥状态',
              author: 'Author',
              timestamp: now - 30,
            },
          ]),
          gitListBranches: vi.fn(async () => ({
            currentBranch: 'if/siege-line',
            branches: [
              {
                name: 'main',
                headOid: 'commit-root',
                isCurrent: false,
                isIfBranch: false,
                displayLabel: 'main',
              },
              {
                name: 'if/siege-line',
                headOid: 'commit-atlas-1',
                isCurrent: true,
                isIfBranch: true,
                displayLabel: 'if/siege-line',
              },
            ],
          })),
          gitCurrentBranch: vi.fn(async () => 'if/siege-line'),
          gitCommitDiff: vi.fn(async () => [
            { filepath: 'maps/atlas.json', status: 'modified' },
            { filepath: 'chapters/12.md', status: 'modified' },
          ]),
          gitFileDiffAtCommit: vi.fn(async () => ({
            filepath: 'maps/atlas.json',
            oid: 'commit-atlas-1',
            parentOid: 'commit-root',
            status: 'modified',
            content: nextJson,
            parentContent: prevJson,
            unifiedDiff: '',
            truncated: false,
          })),
        },
      };

      useAppStore.setState({
        resolvedLocale: 'zh-CN',
        currentProject: {
          projectId: 'proj-atlas-1',
          name: 'Demo',
          path: PROJECT_PATH,
          type: 'novel',
        },
        agentRunStates: {},
      } as any);

      render(<TimelinePanel />);

      // IF branch independent spatial evolution hint
      const ifHint = await screen.findByTestId('timeline-if-atlas-hint');
      expect(ifHint.textContent).toContain('平行支线拥有独立的世界地图演化状态');

      // Select commit by clicking outer .timeline-commit container (not only inner button)
      // and verify friendly Atlas diff summary expands cleanly without double-toggling.
      const commitRow = screen
        .getByText('更新北境地图与断桥状态')
        .closest('.timeline-commit') as HTMLElement;
      expect(commitRow).toBeTruthy();
      fireEvent.click(commitRow);
      const summaryCard = await screen.findByTestId('timeline-atlas-diff-summary');
      await waitFor(() => {
        expect(summaryCard.textContent).toContain('地图变更');
        expect(summaryCard.textContent).toContain('+2 地点');
        expect(summaryCard.textContent).toContain('1 项通路/状态调整');
      });
      expect(commitRow.dataset.selected).toBe('true');

      // Clicking the inner .timeline-commit-main button toggles closed once (no double-toggle)
      fireEvent.click(screen.getByText('更新北境地图与断桥状态'));
      await waitFor(() => {
        expect(commitRow.dataset.selected).toBeUndefined();
      });
    });
  });
});
