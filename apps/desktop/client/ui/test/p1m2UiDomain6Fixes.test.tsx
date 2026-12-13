import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import type { VisualAssetRecord, VisualPipelineJob } from '@closure/shared-contracts';
import { useAppStore } from '../src/shared/store/appStore';
import { runProjectResets } from '../src/shared/store/resetRegistry';
import { useSafeDeleteStore } from '../src/features/safe-delete/safeDeleteStore';
import { BatchQueueWorkspace } from '../src/features/editor/visualAssets/studio/BatchQueueWorkspace';
import { ComposerStudioWorkspace } from '../src/features/editor/visualAssets/studio/ComposerStudioWorkspace';
import { PublishBundleWorkspace } from '../src/features/editor/visualAssets/studio/PublishBundleWorkspace';
import { CoverStudioPanel } from '../src/features/editor/visualAssets/studio/CoverStudioPanel';
import { StudioOperationPanel } from '../src/features/editor/visualAssets/studio/StudioOperationPanel';
import { buildNextWorkbenchForCommit } from '../src/features/editor/visualAssets/studio/useNativeImageStudioDocument';
import { useVisualStudioDraftStore } from '../src/features/editor/visualAssets/studio/visualStudioDraftStore';
import {
  estimateVisualBatchAnlas,
  resolveProjectAllowedRail,
} from '../src/features/editor/visualAssets/studio/visualStudioWave6Helpers';
import {
  buildZipArchive,
  extractImagesFromZipBuffer,
  readImageDimensionsFromBytes,
} from '../src/features/assets/assetZipTransfer';
import { AssetsPanel } from '../src/features/assets/AssetsPanel';
import { translate } from '../src/shared/i18n/useI18n';

const t = (key: string, vars?: Record<string, string | number>) => translate('zh-CN', key, vars);
const PROJECT_ID = 'proj-p1m2-d6';
const PROJECT_PATH = 'C:/Synthetic-P1M2/Domain6';

function renderFluent(ui: React.ReactElement) {
  return render(<FluentProvider theme={webLightTheme}>{ui}</FluentProvider>);
}

function makeAsset(overrides: Partial<VisualAssetRecord> = {}): VisualAssetRecord {
  return {
    assetId: 'asset-d6-1',
    projectId: PROJECT_ID,
    sha256: 'a'.repeat(64),
    relativePath: 'media/visual/hero.png',
    mimeType: 'image/png',
    byteLength: 4096,
    width: 832,
    height: 1216,
    originKind: 'generated',
    parentAssetId: null,
    derivationKind: 'root',
    recipeId: null,
    stylePackId: null,
    sourceHash: null,
    promptFingerprint: null,
    rail: 'general',
    blurOverride: 'auto',
    metadataSource: 'recipe',
    seed: 42,
    deletedAt: null,
    favorite: false,
    createdAt: '2026-11-26T00:00:00.000Z',
    updatedAt: '2026-11-26T00:00:00.000Z',
    ...overrides,
  };
}

function makeMinimalPng(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(24);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  bytes.set([0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52], 8);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  return bytes;
}

describe('P1 Micro Batch 2 — Domain 6 UI Fixes (#10–#16)', () => {
  beforeEach(() => {
    delete (window as { closureDesktop?: unknown }).closureDesktop;
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: { projectId: PROJECT_ID, name: '星渊纪', path: PROJECT_PATH, type: 'novel' },
      projectWritingRulesByPath: {
        [PROJECT_PATH.toLowerCase()]: { bookDistributionProfile: 'public_serialized' },
      },
      visualAssets: [],
      visualAssetUses: [],
      visualProposals: [],
      visualJobs: [],
      visualStylePacks: [],
      visualCompiledResult: null,
      visualAuthoritativeAllowAdult: false,
      creativeFields: {},
      novelChapters: [],
    } as any);
    useVisualStudioDraftStore.getState().reset();
    useSafeDeleteStore.getState().reset();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useVisualStudioDraftStore.getState().reset();
    useSafeDeleteStore.getState().reset();
    delete (window as { closureDesktop?: unknown }).closureDesktop;
  });

  it('#10 BatchQueueWorkspace hides controls on terminal jobs, blocks resume on unknownItems > 0, and supports 3-state reconcile', async () => {
    const controlVisualJob = vi.fn(async () => undefined);
    const completedJob: VisualPipelineJob = {
      jobId: 'job-done',
      projectId: PROJECT_ID,
      proposalId: 'prop-done',
      operationKind: 'batch_generate',
      opStatus: 'completed',
      totalItems: 2,
      completedItems: 2,
      failedItems: 0,
      unknownItems: 0,
      stopAnlas: 100,
      spentAnlas: 0,
      createdAssetIds: [],
      createdAt: '2026-11-26T00:00:00.000Z',
      updatedAt: '2026-11-26T00:01:00.000Z',
    } as any;

    const unknownJob: VisualPipelineJob = {
      jobId: 'job-unknown',
      projectId: PROJECT_ID,
      proposalId: 'prop-unknown',
      operationKind: 'batch_generate',
      opStatus: 'paused',
      totalItems: 2,
      completedItems: 1,
      failedItems: 0,
      unknownItems: 1,
      stopAnlas: 100,
      spentAnlas: 0,
      createdAssetIds: [],
      createdAt: '2026-11-26T00:00:00.000Z',
      updatedAt: '2026-11-26T00:02:00.000Z',
    } as any;

    useAppStore.setState({
      visualAssets: [
        makeAsset({ assetId: 'asset-recovered', relativePath: 'media/visual/recovered.png' }),
      ],
      visualJobs: [completedJob, unknownJob],
      controlVisualJob,
    } as any);

    useVisualStudioDraftStore.getState().patchBatchDraft(PROJECT_PATH, { innerTab: 'queue' });
    renderFluent(<BatchQueueWorkspace projectId={PROJECT_ID} projectPath={PROJECT_PATH} t={t} />);

    // Terminal job must NOT show pause/stop/cancel buttons
    expect(screen.queryByTestId('vs-pause-job-job-done')).toBeNull();
    expect(screen.queryByTestId('vs-stop-job-job-done')).toBeNull();
    expect(screen.queryByTestId('vs-cancel-job-job-done')).toBeNull();

    // Job with unknownItems > 0 must NOT offer resume, stop, or cancel buttons (only reconcile)
    expect(screen.queryByTestId('vs-resume-job-job-unknown')).toBeNull();
    expect(screen.queryByTestId('vs-stop-job-job-unknown')).toBeNull();
    expect(screen.queryByTestId('vs-cancel-job-job-unknown')).toBeNull();

    // 3-state reconcile UI exposes completed (+ optional asset select) / failed / cancelled
    expect(screen.getByTestId('vs-reconcile-asset-job-unknown')).toBeTruthy();
    expect(screen.getByTestId('vs-reconcile-completed-job-unknown')).toBeTruthy();
    expect(screen.getByTestId('vs-reconcile-failed-job-unknown')).toBeTruthy();
    expect(screen.getByTestId('vs-reconcile-cancelled-job-unknown')).toBeTruthy();

    fireEvent.change(screen.getByTestId('vs-reconcile-asset-job-unknown'), {
      target: { value: 'asset-recovered' },
    });
    fireEvent.click(screen.getByTestId('vs-reconcile-completed-job-unknown'));
    await waitFor(() => {
      expect(controlVisualJob).toHaveBeenCalledWith({
        action: 'reconcile',
        jobId: 'job-unknown',
        resolution: 'completed',
        recoveredAssetId: 'asset-recovered',
      });
    });

    fireEvent.click(screen.getByTestId('vs-reconcile-cancelled-job-unknown'));
    await waitFor(() => {
      expect(controlVisualJob).toHaveBeenCalledWith({
        action: 'reconcile',
        jobId: 'job-unknown',
        resolution: 'cancelled',
      });
    });
  });

  it('#11 resolveProjectAllowedRail & AssetsPanel rely on main-process filtered includeUnregisteredDisk list without client disk resurrection', async () => {
    expect(
      resolveProjectAllowedRail(
        { 'c:/proj/a': { bookDistributionProfile: 'public_serialized' } },
        'C:\\proj\\a',
      ),
    ).toBe('general');
    expect(
      resolveProjectAllowedRail(
        { 'c:/proj/a': { bookDistributionProfile: 'dual_track_hybrid' } },
        'C:\\proj\\a',
      ),
    ).toBe('adult_only');
    expect(
      resolveProjectAllowedRail(
        { 'c:/proj/a': { bookDistributionProfile: 'adult_native_r18' } },
        'C:\\proj\\a',
      ),
    ).toBe('adult_only');
    expect(resolveProjectAllowedRail({}, 'C:\\proj\\a', true)).toBe('adult_only');

    const assetsList = vi.fn(async () => ({
      assets: [makeAsset({ assetId: 'asset-clean', relativePath: 'assets/images/clean.png' })],
      uses: [],
      totalCount: 1,
      authoritativeAllowAdult: false,
    }));
    const readAssetsDirectory = vi.fn(async () => [
      { name: 'deleted_ghost.png', path: '/deleted_ghost.png', isDir: false },
    ]);
    (window as any).closureDesktop = {
      readAssetsDirectory,
      visualStudio: { assetsList },
    };

    renderFluent(<AssetsPanel />);
    await waitFor(() => {
      expect(assetsList).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: PROJECT_ID,
          projectPath: PROJECT_PATH,
          allowedRail: 'general',
          includeUnregisteredDisk: true,
        }),
      );
    });
    expect(readAssetsDirectory).not.toHaveBeenCalled();
    expect(screen.queryByText(/deleted_ghost/)).toBeNull();
  });

  it('#12 ComposerStudioWorkspace selects engine-specific prompt and forwards charCaptions + useCoords', async () => {
    const compileMock = vi.fn(async () => ({
      novelAi: {
        baseCaption: '1girl, moonlit courtyard',
        negativeCaption: 'lowres',
        charCaptions: [
          {
            caption: '1girl, red hanfu, holding sword',
            negativeCaption: 'bad hands',
            centers: [{ x: 0.3, y: 0.5 }],
          },
        ],
        useCoords: true,
      },
      openaiGptImage15: {
        prompt:
          'An editorial watercolor illustration of a young swordswoman in a moonlit courtyard.',
        avoidances: ['text', 'watermark'],
      },
      googleGeminiImagen4: {
        prompt: 'Cinematic moonlit courtyard illustration with swordswoman.',
        avoidances: ['blur'],
      },
    }));

    const onSendToOperations = vi.fn();
    useAppStore.setState({
      compileVisualStudioPrompt: compileMock,
      refreshVisualOperationQueue: vi.fn(async () => undefined),
    } as any);

    renderFluent(
      <ComposerStudioWorkspace
        projectId={PROJECT_ID}
        projectPath={PROJECT_PATH}
        previewBeforeSrc={null}
        previewAfterSrc={null}
        onNavigateToEvolution={vi.fn()}
        onSendToOperations={onSendToOperations}
        t={t}
      />,
    );

    // 1) NovelAI engine forwards full charCaptions + useCoords to onSendToOperations via Params tab -> Managed Ops Drawer entry
    fireEvent.click(screen.getByTestId('vs-cabin-tab-params'));
    fireEvent.click(screen.getByTestId('vs-open-managed-ops-drawer'));
    await waitFor(() => expect(onSendToOperations).toHaveBeenCalledTimes(1));
    expect(onSendToOperations.mock.calls[0]?.[0]).toMatchObject({
      compiledPrompt: '1girl, moonlit courtyard',
      useCoords: true,
      charCaptions: [
        expect.objectContaining({
          charCaption: '1girl, red hanfu, holding sword',
          centers: [{ x: 0.3, y: 0.5 }],
        }),
      ],
    });

    // 2) Switching engine to OpenAI via select/draft forwards OpenAI NL prompt instead of NovelAI tags
    act(() => {
      useVisualStudioDraftStore
        .getState()
        .patchComposerDraft(PROJECT_PATH, { engine: 'openai_gpt_image_1_5' });
    });
    // Re-mount cleanly so component reads persisted engine draft & compiles for OpenAI
    cleanup();
    renderFluent(
      <ComposerStudioWorkspace
        projectId={PROJECT_ID}
        projectPath={PROJECT_PATH}
        previewBeforeSrc={null}
        previewAfterSrc={null}
        onNavigateToEvolution={vi.fn()}
        onSendToOperations={onSendToOperations}
        t={t}
      />,
    );
    fireEvent.click(screen.getByTestId('vs-cabin-tab-params'));
    fireEvent.click(screen.getByTestId('vs-open-managed-ops-drawer'));
    await waitFor(() => expect(onSendToOperations).toHaveBeenCalledTimes(2));
    expect(onSendToOperations.mock.calls[1]?.[0]?.compiledPrompt).toContain(
      'editorial watercolor illustration',
    );
  });

  it('#13 PublishBundleWorkspace forwards real nodes/slots/context/outputPath for poster & outputFormat/upscale for publishRun', async () => {
    const publishExportPoster = vi.fn(async () => ({
      packId: 'pack-99',
      redactedSecretCount: 2,
      outputPath: 'C:/Synthetic-P1M2/Domain6/exports/poster-99.png',
    }));
    const publishRun = vi.fn(async () => ({
      artifacts: [{ outputPath: 'out/01.webp' }],
      detachedCount: 1,
    }));
    const publishToolsStatus = vi.fn(async () => ({
      tools: [
        {
          toolId: 'realesrgan_ncnn_vulkan',
          installed: true,
          verifiedSha256: null,
          installedVersion: '1.0.0',
          installDir: '/tools/esrgan',
          state: 'installed',
          errorMessage: null,
          meta: {
            toolId: 'realesrgan_ncnn_vulkan',
            name: 'Real-ESRGAN',
            category: 'upscaler',
          },
        },
      ],
      autoMosaicsHook: { bundled: false, enabled: false, executablePath: null, extraArgs: [] },
    }));
    (window as any).closureDesktop = {
      visualStudio: {
        assetsList: vi.fn(async () => ({ assets: [], uses: [], totalCount: 0 })),
        publishExportPoster,
        publishRun,
        publishToolsStatus,
      },
    };

    const avatarAsset = makeAsset({
      assetId: 'asset-avatar-1',
      relativePath: 'media/visual/lin.png',
    });
    useAppStore.setState({
      visualAssets: [avatarAsset],
      visualOptionalTools: [
        {
          toolId: 'realesrgan_ncnn_vulkan',
          installed: true,
          verifiedSha256: null,
          installedVersion: '1.0.0',
          installDir: '/tools/esrgan',
          state: 'installed',
          errorMessage: null,
          meta: {
            toolId: 'realesrgan_ncnn_vulkan',
            name: 'Real-ESRGAN',
            category: 'upscaler',
          },
        },
      ],
      visualAssetUses: [
        {
          useId: 'use-1',
          assetId: 'asset-avatar-1',
          projectId: PROJECT_ID,
          targetKind: 'character-avatar',
          subjectId: 'char-lin',
          slot: 'primary',
          target: { kind: 'character-avatar', subjectId: 'char-lin' },
          isPrimary: true,
          createdAt: '2026-11-26T00:00:00.000Z',
        },
      ],
      creativeFields: {
        asset_cards: [{ id: 'char-lin', type: 'character', name: '林青' }],
      },
    } as any);

    renderFluent(
      <PublishBundleWorkspace
        projectId={PROJECT_ID}
        projectPath={PROJECT_PATH}
        studioUses={[
          {
            assetId: 'asset-avatar-1',
            target: { kind: 'character-avatar', subjectId: 'char-lin' },
          } as any,
        ]}
        t={t}
      />,
    );

    // Wait for optional tools to load, pick WebP + upscaler, run publish
    const upscalerSelect = await screen.findByTestId('vs-publish-upscaler-select');
    fireEvent.change(screen.getByTestId('vs-publish-output-format-select'), {
      target: { value: 'webp' },
    });
    fireEvent.change(upscalerSelect, { target: { value: 'realesrgan_ncnn_vulkan' } });
    fireEvent.click(screen.getByTestId('vs-run-publish-pipeline-btn'));

    await waitFor(() => expect(publishRun).toHaveBeenCalledTimes(1));
    const runReq = publishRun.mock.calls[0]?.[0]?.request;
    expect(runReq?.outputFormat).toBe('webp');
    expect(runReq?.upscale?.enabled).toBe(true);
    expect(runReq?.upscale?.toolId).toBe('realesrgan_ncnn_vulkan');

    // Export poster passes GraphNode/GraphContext/slots aligned with buildCharacterGraphPosterMetadata & displays outputPath
    fireEvent.click(screen.getByTestId('vs-export-poster-btn'));
    await waitFor(() => expect(publishExportPoster).toHaveBeenCalledTimes(1));
    const posterArg = publishExportPoster.mock.calls[0]?.[0];
    expect(posterArg?.projectId).toBe(PROJECT_ID);
    expect(posterArg?.projectPath).toBe(PROJECT_PATH);
    expect(posterArg?.nodes?.[0]).toMatchObject({
      id: 'char-lin',
      assetCardId: 'char-lin',
      label: '林青',
      type: 'character',
      avatar: expect.objectContaining({
        assetId: 'asset-avatar-1',
        relativePath: 'media/visual/lin.png',
      }),
    });
    expect(posterArg?.slots?.[0]).toMatchObject({
      subjectId: 'char-lin',
      relativePath: 'media/visual/lin.png',
      avatarMode: 'authored',
    });
    expect(posterArg?.context).toMatchObject({
      projectId: PROJECT_ID,
      mode: 'authored',
      storyTimeRef: 'chapters:0',
      povRef: 'omniscient',
    });
    expect(screen.getByTestId('vs-publish-result-notice').textContent).toContain('poster-99.png');
  });

  it('#14 buildNextWorkbenchForCommit produces base !== next with composer draft & visualStudioDraftStore survives tab switch and never mutates during render', () => {
    // Pure render read does NOT call Zustand set() before any user edit
    expect(useVisualStudioDraftStore.getState().draft).toBeNull();
    renderFluent(<CoverStudioPanel projectId={PROJECT_ID} projectPath={PROJECT_PATH} t={t} />);
    expect(useVisualStudioDraftStore.getState().draft).toBeNull();
    cleanup();

    const draftStore = useVisualStudioDraftStore.getState();
    draftStore.patchComposerDraft(PROJECT_PATH, {
      intentText: '雪夜剑客',
      sizeKey: '1216x832',
      lastCompiledPayload: { positive: '1boy, snow night, sword', negative: 'blurry' },
    });
    draftStore.patchCoverDraft(PROJECT_PATH, { titleText: '星渊纪·修订', fontPreset: 'modern' });
    draftStore.patchBatchDraft(PROJECT_PATH, { dimSubjects: '林青\n苏雪' });

    const base = {
      activeTabId: 'tab-1',
      tabs: [
        {
          id: 'tab-1',
          project: {
            prompt: 'old',
            negative_prompt: 'old-neg',
            metadata: { width: 832, height: 1216 },
          },
        },
      ],
    };
    const next = buildNextWorkbenchForCommit(base, PROJECT_PATH) as any;
    expect(next).not.toBe(base);
    expect(next.tabs[0].project.prompt).toBe('1boy, snow night, sword');
    expect(next.tabs[0].project.negative_prompt).toBe('blurry');
    expect(next.tabs[0].project.metadata).toMatchObject({ width: 1216, height: 832 });

    const otherNext = buildNextWorkbenchForCommit(base, 'C:/Other/Project') as any;
    expect(otherNext.tabs[0].project.prompt).toBe('old');

    expect(useVisualStudioDraftStore.getState().draft?.cover.titleText).toBe('星渊纪·修订');
    expect(useVisualStudioDraftStore.getState().draft?.batch.dimSubjects).toBe('林青\n苏雪');
    runProjectResets();
    expect(useVisualStudioDraftStore.getState().draft).toBeNull();
  });

  it('#15 CoverStudioPanel forwards fontPreset/layout/nai_v5_native_text & preserves Konva host under shield; StudioOperationPanel uses SafeVisualImage & unlocks unknown; estimateVisualBatchAnlas aligns with backend', async () => {
    // 15a: Anlas single-source parity with hybridPromptCompiler.ts#evaluateOpusZeroAnlas
    expect(
      estimateVisualBatchAnlas({
        sampleCount: 2,
        width: 832,
        height: 1216,
        steps: 28,
        engine: 'novelai_v5_full',
        confirmedOpusTier: false,
      }),
    ).toMatchObject({ opusFreeEligible: false, perImageAnlas: 17, estimatedAnlas: 34 });

    expect(
      estimateVisualBatchAnlas({
        sampleCount: 2,
        width: 832,
        height: 1216,
        steps: 28,
        engine: 'novelai_v5_full',
        confirmedOpusTier: true,
        vibeCount: 6,
      }),
    ).toMatchObject({ opusFreeEligible: false, perImageAnlas: 4, estimatedAnlas: 8 });

    expect(
      estimateVisualBatchAnlas({
        sampleCount: 2,
        width: 832,
        height: 1216,
        steps: 28,
        engine: 'novelai_v5_full',
        confirmedOpusTier: true,
      }),
    ).toMatchObject({ opusFreeEligible: true, perImageAnlas: 0, estimatedAnlas: 0 });

    // 15b: CoverStudioPanel forwards fontPreset ('calligraphy'), preferredPlatform, layout, and titleRenderMode
    const coverRenderComposite = vi.fn(async () => ({
      savedAsset: makeAsset({ assetId: 'asset-cover-out' }),
      outputPath: 'media/visual/cover-out.png',
    }));
    const assetsList = vi.fn(async () => ({ assets: [], uses: [], totalCount: 0 }));
    (window as any).closureDesktop = {
      visualStudio: { coverRenderComposite, assetsList },
    };

    const bgAsset = makeAsset({
      assetId: 'bg-1',
      relativePath: 'media/visual/bg.png',
      rail: 'adult_only',
    });
    useAppStore.setState({ visualAssets: [bgAsset], visualSafeBlurShieldEnabled: true } as any);
    useVisualStudioDraftStore.getState().patchCoverDraft(PROJECT_PATH, {
      selectedBgAssetId: 'bg-1',
      fontPreset: 'xianxia',
      selectedPlatform: 'fanqie',
      renderMode: 'nai_v5_native_text',
      layout: {
        title: {
          xRatio: 0.12,
          yRatio: 0.25,
          widthRatio: 0.8,
          fontSizeRatio: 0.09,
          align: 'center',
        },
      },
    });

    renderFluent(<CoverStudioPanel projectId={PROJECT_ID} projectPath={PROJECT_PATH} t={t} />);
    // Konva host stays mounted even when SafeVisualImage shield is active; toggling shield off reveals same host
    const konvaHost = screen.getByTestId('vs-cover-konva-host');
    expect(konvaHost).toBeTruthy();
    expect(screen.getByTestId('vs-cover-konva-shield')).toBeTruthy();
    act(() => {
      useAppStore.setState({ visualSafeBlurShieldEnabled: false } as any);
    });
    expect(screen.queryByTestId('vs-cover-konva-shield')).toBeNull();
    expect(screen.getByTestId('vs-cover-konva-host')).toBe(konvaHost);

    fireEvent.click(screen.getByTestId('vs-cover-export-composite-btn'));
    await waitFor(() => expect(coverRenderComposite).toHaveBeenCalledTimes(1));
    expect(coverRenderComposite.mock.calls[0]?.[0]).toMatchObject({
      projectId: PROJECT_ID,
      projectPath: PROJECT_PATH,
      backgroundAssetId: 'bg-1',
      fontPreset: 'calligraphy',
      preferredPlatform: 'fanqie',
      titleRenderMode: 'nai_v5_native_text',
      setAsProjectCover: true,
      layout: expect.objectContaining({
        title: expect.objectContaining({ xRatio: 0.12, yRatio: 0.25 }),
      }),
    });

    // 15c: StudioOperationPanel renders candidate preview via SafeVisualImage & unlocks unknown via imageStudio.clearUnknown
    cleanup();
    const adultCandAsset = makeAsset({
      assetId: 'cand-asset-1',
      relativePath: 'media/visual/cand-adult.png',
      rail: 'adult_only',
    });
    useAppStore.setState({
      visualAssets: [adultCandAsset],
      visualSafeBlurShieldEnabled: true,
    } as any);
    const binding = { closureProjectId: PROJECT_ID, hostSessionId: 'hs-1', documentId: 'doc-1' };
    const opHandle = { operationId: 'op-1', conversationId: 'conv-1' };
    const unknownOpView = {
      handle: opHandle,
      revision: 2,
      phase: 'stopped',
      target: { connectionId: 'conn-nai-1', modelId: 'nai-v5' },
      requestedCount: 1,
      receivedCount: 1,
      importedCount: 1,
      maxImages: 4,
      remainingImages: 3,
      candidates: [
        {
          candidateId: 'cand-1',
          directionId: 'dir-1',
          sampleId: 's1',
          assetId: 'cand-asset-1',
          assetVersion: 1,
          contentHash: adultCandAsset.sha256,
          status: 'imported',
        },
      ],
      attempts: [{ taskId: 'task-u1', state: 'unknown', error: 'timeout' }],
    };
    const studioView: any = {
      binding,
      revision: 1,
      projectRevision: 1,
      context: { novelId: 'n1', sourceId: 'src-1' },
      sourceEntries: [{ context: { novelId: 'n1', sourceId: 'src-1' }, label: 'Main Source' }],
      media: [
        {
          assetId: 'cand-asset-1',
          version: 1,
          sha256: adultCandAsset.sha256,
          relativePath: 'media/visual/cand-adult.png',
          stage: 'indexed',
          provenance: { sourceName: 'cand-adult.png' },
        },
      ],
      uses: [],
      workbench: { activeTabId: 't1', tabs: [{ id: 't1', project: { prompt: 'test' } }] },
      operations: {
        entries: [
          {
            handle: opHandle,
            label: 'Unknown Op',
            start: {
              operationId: 'op-1',
              source: { novelId: 'n1', sourceId: 'src-1' },
              target: { connectionId: 'conn-nai-1', modelId: 'nai-v5' },
            },
          },
        ],
      },
    };
    const clearUnknown = vi.fn(async () => ({ ok: true }));
    const imageStudioRequest = vi.fn(async () => ({
      ok: true,
      view: studioView,
      data: unknownOpView,
    }));
    (window as any).closureDesktop = {
      imageStudio: { request: imageStudioRequest, clearUnknown },
    };

    renderFluent(
      <StudioOperationPanel
        projectPath={PROJECT_PATH}
        studio={studioView}
        config={{ keys: [] }}
        blocked={false}
        saveDraft={vi.fn(async () => studioView)}
        publish={vi.fn()}
        setBusy={vi.fn()}
        pendingSubmission={null}
        setPendingSubmission={vi.fn()}
        openContext={vi.fn(async () => undefined)}
        saveReference={vi.fn(async () => undefined)}
        openManual={vi.fn()}
        manageConnection={vi.fn()}
        t={t}
      />,
    );

    const historySelect = screen.getByLabelText(t('imageStudio.operation.history'));
    fireEvent.change(historySelect, { target: { value: JSON.stringify(opHandle) } });
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.restore') }));

    const clearBtn = await screen.findByTestId('studio-clear-unknown-btn');
    // Candidate preview is rendered via SafeVisualImage with adult_only blur shield
    expect(screen.getByTestId('studio-candidate-img-cand-1')).toBeTruthy();

    fireEvent.click(clearBtn);
    await waitFor(() => {
      expect(clearUnknown).toHaveBeenCalledWith({
        projectDir: PROJECT_PATH,
        connectionId: 'conn-nai-1',
        reason: 'author-reconciled',
      });
    });
  });

  it('#16 assetZipTransfer enforces ZIP caps/Windows paths/PNG dims; AssetsPanel handleUnbindBacklink calls unbindBacklink instead of SafeDelete', async () => {
    const pngBytes = makeMinimalPng(1024, 1536);
    expect(readImageDimensionsFromBytes(pngBytes, 'image/png')).toEqual({
      width: 1024,
      height: 1536,
    });

    const archive = buildZipArchive([
      { fileName: 'nested\\sub\\hero.png', bytes: pngBytes },
      { fileName: '../evil.png', bytes: pngBytes },
    ]);
    const extracted = await extractImagesFromZipBuffer(archive.buffer as ArrayBuffer);
    expect(extracted.images).toHaveLength(1);
    expect(extracted.images[0]?.fileName).toBe('hero.png');
    expect(extracted.images[0]?.width).toBe(1024);
    expect(extracted.images[0]?.height).toBe(1536);

    await expect(
      extractImagesFromZipBuffer(archive.buffer as ArrayBuffer, { maxEntries: 1 }),
    ).rejects.toThrow(/entry limit/i);
    await expect(
      extractImagesFromZipBuffer(archive.buffer as ArrayBuffer, { maxSingleFileBytes: 10 }),
    ).rejects.toThrow(/single-file/i);
    await expect(
      extractImagesFromZipBuffer(archive.buffer as ArrayBuffer, { maxTotalBytes: 10 }),
    ).rejects.toThrow(/total decompressed/i);

    const openSafeDelete = vi.fn();
    useSafeDeleteStore.setState({ openSafeDelete } as any);
    const unbindBacklink = vi.fn(async () => ({ ok: true, unbound: true, useId: 'use-b1' }));
    const useRecord = {
      useId: 'use-b1',
      assetId: 'asset-b1',
      projectId: PROJECT_ID,
      targetKind: 'character-avatar',
      subjectId: 'char-1',
      slot: 'primary',
      isPrimary: true,
      createdAt: '2026-11-26T00:00:00.000Z',
    };
    const assetsList = vi.fn(async () => ({
      assets: [makeAsset({ assetId: 'asset-b1', relativePath: 'assets/images/portrait.png' })],
      uses: [useRecord],
      totalCount: 1,
      authoritativeAllowAdult: false,
    }));
    const assetDetail = vi.fn(async () => ({
      asset: makeAsset({ assetId: 'asset-b1', relativePath: 'assets/images/portrait.png' }),
      backlinks: [useRecord],
      ancestors: [],
      descendants: [],
      sharedShaCount: 1,
    }));
    (window as any).closureDesktop = {
      visualStudio: { assetsList, assetDetail, unbindBacklink },
    };

    renderFluent(<AssetsPanel />);
    const thumb = await screen.findByAltText(/portrait/i);
    fireEvent.click(thumb);

    const unbindBtn = await screen.findByTestId('asset-backlink-unbind-use-b1');
    fireEvent.click(unbindBtn);
    await waitFor(() => {
      expect(unbindBacklink).toHaveBeenCalledWith({
        projectId: PROJECT_ID,
        useId: 'use-b1',
      });
    });
    expect(openSafeDelete).not.toHaveBeenCalled();
  });
});
