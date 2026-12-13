import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ModelConfig,
  VisualAssetRecord,
  VisualPipelineJob,
  VisualProductionPlan,
  VisualStylePack,
} from '@closure/shared-contracts';
import { BUILTIN_COVER_PLATFORM_SAFE_AREAS, COVER_OPUS_FREE_SPEC } from '@closure/shared-contracts';
import type { ImageStudioView } from '@closure/shared-contracts/contracts/image-studio';
import { ImageStudioEditor } from '../src/features/editor/visualAssets/studio/ImageStudioEditor';
import { BatchQueueWorkspace } from '../src/features/editor/visualAssets/studio/BatchQueueWorkspace';
import { ComposerStudioWorkspace } from '../src/features/editor/visualAssets/studio/ComposerStudioWorkspace';
import { CoverStudioPanel } from '../src/features/editor/visualAssets/studio/CoverStudioPanel';
import { VisualDetailPane } from '../src/features/editor/visualAssets/studio/VisualDetailPane';
import { PublishBundleWorkspace } from '../src/features/editor/visualAssets/studio/PublishBundleWorkspace';
import { StyleEvolutionLab } from '../src/features/editor/visualAssets/studio/StyleEvolutionLab';
import { StudioOperationPanel } from '../src/features/editor/visualAssets/studio/StudioOperationPanel';
import { snapVisualDimensionToMultipleOf64 } from '../src/features/editor/visualAssets/studio/visualStudioWave6Helpers';
import { useVisualStudioDraftStore } from '../src/features/editor/visualAssets/studio/visualStudioDraftStore';
import { resetManualBossBlurActive } from '../src/features/editor/visualAssets/studio/SafeVisualImage';
import { useAppStore } from '../src/shared/store/appStore';
import { useModalStackStore } from '../src/shared/store/modalStackStore';
import { useConfirmStore } from '../src/shared/store/confirmStore';
import { translate } from '../src/shared/i18n/useI18n';
import { discardCloseSaveParticipants } from '../src/shared/hooks/closeSaveParticipants';

const t = (key: string, vars?: Record<string, string | number>) => translate('zh-CN', key, vars);
const PROJECT_ID = 'proj-wave6-visual-fixes';
const PROJECT_PATH = 'C:/Synthetic-W6/VisualStudio';

let jobProgressListeners: Array<
  (event: { kind: 'job_progress' | 'job_controlled'; job: VisualPipelineJob }) => void
> = [];
let bridgeMocks: Record<string, ReturnType<typeof vi.fn>>;

const createObjectUrlMock = vi.fn((_blob: Blob) => 'blob:wave6-visual-test');
const revokeObjectUrlMock = vi.fn();
const origCreateObjectUrlDesc = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
const origRevokeObjectUrlDesc = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');
Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createObjectUrlMock });
Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeObjectUrlMock });

function makeAsset(overrides: Partial<VisualAssetRecord>): VisualAssetRecord {
  return {
    assetId: 'asset-w6-default',
    projectId: PROJECT_ID,
    sha256: 'b'.repeat(64),
    relativePath: 'media/visual/default.png',
    mimeType: 'image/png',
    byteLength: 20480,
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
    seed: 101,
    deletedAt: null,
    favorite: false,
    createdAt: '2026-11-24T01:00:00.000Z',
    updatedAt: '2026-11-24T01:00:00.000Z',
    ...overrides,
  };
}

function makePlan(): VisualProductionPlan {
  return {
    planId: 'plan-w6',
    projectId: PROJECT_ID,
    policy: 'auto_propose',
    cadencePreset: 'balanced_webnovel',
    bookStyleKitLocked: true,
    candidates: [
      {
        candidateId: 'cand-w6-cover',
        assetClass: 'book_cover',
        subjectKind: 'project',
        subjectId: PROJECT_ID,
        subjectLabel: '墨雨长安 · 书封',
        characterTier: 'S',
        score: 96,
        decision: 'propose',
        rationaleZh: '书封提案',
        evidence: [],
        dependsOnCandidateIds: [],
        requiresBookStyleKit: true,
        recommendedWidth: COVER_OPUS_FREE_SPEC.width,
        recommendedHeight: COVER_OPUS_FREE_SPEC.height,
        opusZeroAnlasEligible: true,
        estimatedAnlas: 17,
        coverSpec: {
          width: COVER_OPUS_FREE_SPEC.width,
          height: COVER_OPUS_FREE_SPEC.height,
          opusZeroAnlas: true,
          compositionScheme: 'single_focal_thumbnail_punch',
          titleRenderMode: 'konva_vector_overlay_no_text',
          platforms: [...BUILTIN_COVER_PLATFORM_SAFE_AREAS],
          milestone: 'milestone_a_concept',
        },
        spoilerGuardChecked: true,
      },
    ],
    executionOrder: ['cand-w6-cover'],
    totalEstimatedAnlas: 17,
    opusFreeCandidateCount: 1,
    paidCandidateCount: 0,
    llmTokensConsumed: 0,
    generatedAt: '2026-11-24T01:00:00.000Z',
  };
}

function createMockCanvas2DContext(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const noop = () => undefined;
  return {
    canvas,
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    lineCap: 'butt',
    lineJoin: 'miter',
    miterLimit: 10,
    globalAlpha: 1,
    globalCompositeOperation: 'source-over',
    font: '12px sans-serif',
    textAlign: 'start',
    textBaseline: 'alphabetic',
    shadowBlur: 0,
    shadowColor: 'transparent',
    shadowOffsetX: 0,
    shadowOffsetY: 0,
    save: noop,
    restore: noop,
    scale: noop,
    rotate: noop,
    translate: noop,
    transform: noop,
    setTransform: noop,
    resetTransform: noop,
    clearRect: noop,
    fillRect: noop,
    strokeRect: noop,
    beginPath: noop,
    closePath: noop,
    moveTo: noop,
    lineTo: noop,
    bezierCurveTo: noop,
    quadraticCurveTo: noop,
    arc: noop,
    arcTo: noop,
    rect: noop,
    clip: noop,
    fill: noop,
    stroke: noop,
    fillText: noop,
    strokeText: noop,
    drawImage: noop,
    setLineDash: noop,
    getLineDash: () => [],
    measureText: (txt: string) => ({ width: txt.length * 8 }) as TextMetrics,
    createLinearGradient: () => ({ addColorStop: noop }) as unknown as CanvasGradient,
    createRadialGradient: () => ({ addColorStop: noop }) as unknown as CanvasGradient,
    createPattern: () => null,
    getImageData: (_x: number, _y: number, w: number, h: number) =>
      ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }) as ImageData,
    putImageData: noop,
    createImageData: (w: number, h: number) =>
      ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }) as ImageData,
  } as unknown as CanvasRenderingContext2D;
}

function makeMinimalStudioView(overrides?: Partial<ImageStudioView>): ImageStudioView {
  return {
    context: {
      sourceKind: 'asset-card',
      sourceId: 'char-lin',
      sourceRevision: 'rev-1',
      title: '林晚照',
      summary: '银发白袍剑修',
    },
    work: {
      workId: 'work-1',
      sourceKind: 'asset-card',
      sourceId: 'char-lin',
      title: '林晚照',
      draft: {
        prompt: '1girl, silver hair, white hanfu, moonlight',
        negativePrompt: 'lowres, bad anatomy',
        notes: '',
      },
      latestVersionId: 'ver-1',
      updatedAt: '2026-11-24T01:00:00.000Z',
    },
    references: [],
    uses: [],
    media: [],
    warnings: [],
    workbench: {
      activeTabId: 'tab-1',
      tabs: [],
    },
    ...overrides,
  } as unknown as ImageStudioView;
}

beforeEach(() => {
  vi.clearAllMocks();
  jobProgressListeners = [];
  window.localStorage.clear();
  resetManualBossBlurActive();
  useVisualStudioDraftStore.getState().reset();
  useModalStackStore.setState({ entries: [] });
  useConfirmStore.setState({ confirmOpen: false, confirmOptions: null, confirmResolve: null });

  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
    this: HTMLCanvasElement,
    contextId: string,
  ) {
    if (contextId === '2d') return createMockCanvas2DContext(this);
    return null;
  } as typeof HTMLCanvasElement.prototype.getContext);
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue(
    'data:image/png;base64,iVBORw0KGgo=',
  );

  const plan = makePlan();
  bridgeMocks = {
    assetsList: vi.fn(async () => ({ assets: [] })),
    assetDetail: vi.fn(async () => ({ asset: null, derivationTree: null, backlinks: [] })),
    operationQueue: vi.fn(async () => ({ proposals: [], jobs: [] })),
    operationPropose: vi.fn(async (input: Record<string, unknown>) => ({
      proposalId: `prop-${Math.random().toString(36).slice(2, 7)}`,
      ...input,
      opStatus: 'awaiting_author_approval',
      authorActionId: null,
      createdAt: '2026-11-24T01:00:00.000Z',
      updatedAt: '2026-11-24T01:00:00.000Z',
    })),
    operationApproveAndRun: vi.fn(async (input: Record<string, unknown>) => ({
      jobId: 'job-w6-1',
      proposalId: String(input.proposalId ?? 'prop-1'),
      projectId: PROJECT_ID,
      authorActionId: String(input.authorActionId ?? 'act-1'),
      operationKind: 'batch_matrix',
      engine: 'novelai_v5_full',
      opStatus: 'completed',
      totalItems: 4,
      completedItems: 4,
      failedItems: 0,
      unknownItems: 0,
      maxImages: 4,
      estimatedAnlas: 68,
      spentAnlas: 68,
      stopAnlas: Number(input.stopAnlas ?? 200),
      lastObservedAnlas: 932,
      createdAssetIds: ['a-1', 'a-2'],
      checkpointCursor: 4,
      createdAt: '2026-11-24T01:00:00.000Z',
      updatedAt: '2026-11-24T01:02:00.000Z',
    })),
    operationControl: vi.fn(async () => ({ jobId: 'job-w6-1', opStatus: 'paused' })),
    operationResume: vi.fn(async (input: Record<string, unknown>) => ({
      jobId: String(input.jobId ?? 'job-paused-1'),
      proposalId: 'prop-paused',
      projectId: PROJECT_ID,
      authorActionId: String(input.authorActionId ?? 'act-resume'),
      operationKind: 'batch_matrix',
      engine: 'novelai_v5_full',
      opStatus: 'running',
      totalItems: 4,
      completedItems: 2,
      failedItems: 0,
      unknownItems: 0,
      maxImages: 4,
      estimatedAnlas: 68,
      spentAnlas: 34,
      stopAnlas: Number(input.stopAnlas ?? 200),
      lastObservedAnlas: 966,
      createdAssetIds: ['a-1', 'a-2'],
      checkpointCursor: 2,
      createdAt: '2026-11-24T01:00:00.000Z',
      updatedAt: '2026-11-24T01:05:00.000Z',
    })),
    assetDelete: vi.fn(async (input: Record<string, unknown>) => ({
      ok: true,
      assetId: String(input.assetId ?? ''),
      deletedAt: '2026-11-24T01:05:00.000Z',
    })),
    assetFavorite: vi.fn(async (input: Record<string, unknown>) => ({
      ok: true,
      assetId: String(input.assetId ?? ''),
      favorite: Boolean(input.favorite),
      updatedAt: '2026-11-24T01:05:00.000Z',
    })),
    assetSaveSpoiler: vi.fn(async (input: Record<string, unknown>) => ({
      ok: true,
      assetId: String(input.assetId ?? ''),
      stageLabel: String(input.stageLabel ?? ''),
      publicDisguiseOnly: Boolean(input.publicDisguiseOnly),
      blurOverride: (input.blurOverride as 'auto' | 'force_blur' | 'force_clear') ?? 'auto',
      updatedAt: '2026-11-24T01:05:00.000Z',
    })),
    stylePackList: vi.fn(async () => ({ projectPacks: [], globalPacks: [], allPacks: [] })),
    stylePackSave: vi.fn(async (input: { pack: unknown }) => ({ saved: true, pack: input.pack })),
    stylePackImportVpack: vi.fn(async () => ({
      format: 'promptcard_json',
      cardPack: {
        cards: [
          {
            id: 'imported-card-1',
            name: '墨竹风骨',
            prompt: '0.65::artist:ink_master ::, sumi-e ink wash, bamboo mist',
            tags: ['ink', 'bamboo'],
          },
          {
            id: 'imported-card-2',
            name: '残阳剑影',
            prompt: '0.55::artist:crimson_blade ::, sunset glow, sword',
            tags: ['sunset'],
          },
        ],
      },
    })),
    stylePackExportVpack: vi.fn(async () => ({
      format: 'promptcard_json',
      jsonText: '{"cards":[]}',
    })),
    styleExploreRun: vi.fn(async () => ({
      roundId: 'round-1',
      projectId: PROJECT_ID,
      mode: 'deep_evolution',
      familyId: 'fam-1',
      rootParentSetId: 'root-1',
      generationIndex: 1,
      candidates: [],
      createdAt: '2026-11-24T01:00:00.000Z',
    })),
    styleExploreBranch: vi.fn(async () => ({
      roundId: 'round-bc-1',
      projectId: PROJECT_ID,
      mode: 'aesthetic_branch_backcross',
      familyId: 'fam-1',
      rootParentSetId: 'root-1',
      generationIndex: 2,
      candidates: [],
      createdAt: '2026-11-24T01:00:00.000Z',
    })),
    styleExploreReview: vi.fn(async () => ({ ok: true })),
    compilePrompt: vi.fn(async () => ({
      engine: 'novelai_v5_full',
      novelAi: {
        baseCaption: '1girl, silver hair, hanfu, lantern light',
        negativeCaption: 'lowres, bad anatomy',
        charCaptions: [],
        useCoords: true,
        tagHintQt: 0,
        width: 832,
        height: 1216,
        steps: 28,
        scale: 5.5,
        cfgRescale: 0.4,
        sampler: 'k_euler_ancestral',
        decrisper: false,
        antiSplitMode: 'anti_split',
        textOverlayGuardActive: false,
      },
      novelAiWireParameters: {},
      openaiGptImage15: {
        target: 'openai_gpt_image_1_5',
        prompt: 'Clean painterly portrait',
        referenceAssetIds: [],
      },
      googleGeminiImagen4: {
        target: 'google_gemini_imagen_4',
        prompt: 'Clean painterly portrait',
        referenceAssetIds: [],
      },
      groundedTokens: [],
      droppedSlop: [],
      diagnostics: [],
      opusCost: { opusZeroAnlas: true, totalPixels: 832 * 1216, estimatedAnlas: 17, reasons: [] },
      effortMediumLocked: false,
      crefRecommendation: null,
    })),
    dictionarySearch: vi.fn(async () => ({ tags: [], recipes: [], guides: [] })),
    directorGetPlan: vi.fn(async () => ({
      projectId: PROJECT_ID,
      policy: 'auto_propose',
      cadencePreset: 'balanced_webnovel',
      plan,
    })),
    directorAssess: vi.fn(async () => plan),
    coverProposeSchemes: vi.fn(async () => []),
    coverRenderComposite: vi.fn(async () => ({
      ok: true,
      outputPath: `${PROJECT_PATH}/assets/images/cover-composite.png`,
      relativePath: 'assets/images/cover-composite.png',
      assetId: 'asset-cover-rendered',
      width: 832,
      height: 1216,
      renderedAt: '2026-11-24T01:02:00.000Z',
    })),
    exportVisualPreflight: vi.fn(async () => ({
      checkedAtMs: 1763640000000,
      readyToExport: true,
      hasCover: true,
      coverDimensions: { width: 832, height: 1216 },
      volumeCoverCoverage: { covered: 1, total: 1 },
      chapterIllustrationCount: 1,
      sceneIllustrationCount: 1,
      characterGalleryCount: 0,
      atlasInsertCount: 0,
      redactedHiddenCount: 0,
      estimatedMediaBytes: 102400,
      issues: [],
    })),
    exportVisualBundle: vi.fn(async () => ({
      ok: true,
      format: 'epub3',
      mimeType: 'application/epub+zip',
      suggestedFileName: 'book.epub',
      bytesBase64: 'UEsDBBQ=',
    })),
    publishRun: vi.fn(async () => ({
      jobId: 'pub-w6-1',
      status: 'completed',
      outputDir: `${PROJECT_PATH}/exports/visuals`,
      exportedFiles: ['cover.png'],
      totalFiles: 1,
      failedFiles: 0,
      warnings: [],
    })),
    publishExportPoster: vi.fn(async () => ({
      ok: true,
      posterHtml: '<html></html>',
      assetCount: 1,
    })),
    optionalToolsProbe: vi.fn(async () => ({ tools: [] })),
    onJobProgress: vi.fn(
      (
        cb: (event: { kind: 'job_progress' | 'job_controlled'; job: VisualPipelineJob }) => void,
      ) => {
        jobProgressListeners.push(cb);
        return () => {
          jobProgressListeners = jobProgressListeners.filter((fn) => fn !== cb);
        };
      },
    ),
  };

  const mockDesktop = {
    visualStudio: bridgeMocks,
    fs: {
      readFile: vi.fn(async () => '# 第一章 墨雨\n\n夜雨落长安。'),
      exportManuscriptPdf: vi.fn(async () => ({ ok: true, filePath: 'C:/out/book.pdf' })),
    },
    imageStudio: {
      open: vi.fn(async () => ({ ok: true, view: makeMinimalStudioView() })),
      save: vi.fn(async () => ({ ok: true, view: makeMinimalStudioView() })),
      saveReference: vi.fn(async () => ({ ok: true, view: makeMinimalStudioView() })),
      adopt: vi.fn(async () => ({ ok: true, view: makeMinimalStudioView() })),
      operation: {
        prepare: vi.fn(async () => ({
          ok: true,
          result: { maxSamples: 3, supportedReferences: [] },
        })),
        versions: vi.fn(async () => ({ ok: true, versions: [] })),
        start: vi.fn(async () => ({ ok: true })),
        plan: vi.fn(async () => ({ ok: true })),
        refresh: vi.fn(async () => ({ ok: true })),
        stop: vi.fn(async () => ({ ok: true })),
      },
    },
    models: { loadConfig: vi.fn(async () => ({ keys: [], defaultModel: null, taskModels: {} })) },
  };
  Object.defineProperty(window, 'closureDesktop', {
    configurable: true,
    writable: true,
    value: mockDesktop,
  });

  useAppStore.setState({
    currentProject: {
      projectId: PROJECT_ID,
      id: PROJECT_ID,
      name: '墨雨长安',
      path: PROJECT_PATH,
      coverImage: 'assets/images/main-cover.png',
      author: '作者甲',
      createdAt: '2026-11-01',
      updatedAt: '2026-11-24',
    } as never,
    resolvedLocale: 'zh-CN',
    visualAssets: [],
    visualProposals: [],
    visualJobs: [],
    visualStylePacks: [],
    visualExploreRound: null,
    visualDirectorPlan: null,
    visualActiveStudioTab: 'compose',
    visualSafeBlurShieldEnabled: false,
    visualQueueError: null,
    visualExportPreflight: null,
    visualExportPreflightLoading: false,
    visualExportPreflightError: null,
    novelChapters: [
      {
        id: 'ch-1',
        title: '第一章 雨夜入城',
        path: `${PROJECT_PATH}/chapters/ch-1.md`,
        wordCount: 2400,
      },
      {
        id: 'ch-2',
        title: '第二章 剑阁听雪',
        path: `${PROJECT_PATH}/chapters/ch-2.md`,
        wordCount: 2800,
      },
    ] as never,
    creativeFields: {
      asset_cards: [
        {
          id: 'char-lin',
          type: 'character',
          name: '林晚照',
          gender: '女',
          appearance: '银发长剑，月白汉服，清冷少女',
          tags: ['silver hair', 'white hanfu'],
          tier: 'core',
          characterTier: 'S',
        },
        {
          id: 'char-shen',
          type: 'character',
          name: '沈砚',
          gender: '男',
          appearance: '黑衣束发青年，玄铁长刀，冷峻眼神',
          tags: ['black robe', 'dark hair', 'blade'],
          tier: 'core',
          characterTier: 'S',
        },
        {
          id: 'loc-rain',
          type: 'location',
          name: '青云古寺',
          description: '暴雨夜古寺檐下，红灯笼摇曳，雾气氤氲',
        },
      ],
      outline: { phases: [] },
      scene_graph: {
        nodes: [
          {
            id: 'sc-ch2-duel',
            episodeId: 'ch-2',
            title: '雪夜论剑',
            assetRefs: ['char-lin', 'char-shen'],
          },
        ],
      },
    } as never,
    openSettingsSection: vi.fn(),
  });
});

afterEach(() => {
  cleanup();
  resetManualBossBlurActive();
  discardCloseSaveParticipants();
  vi.restoreAllMocks();
});

afterAll(() => {
  if (origCreateObjectUrlDesc) {
    Object.defineProperty(URL, 'createObjectURL', origCreateObjectUrlDesc);
  } else {
    delete (URL as unknown as Record<string, unknown>).createObjectURL;
  }
  if (origRevokeObjectUrlDesc) {
    Object.defineProperty(URL, 'revokeObjectURL', origRevokeObjectUrlDesc);
  } else {
    delete (URL as unknown as Record<string, unknown>).revokeObjectURL;
  }
});

describe('Wave 6 Visual Studio P0/P1 End-to-End Fixes', () => {
  it('[P0-10] BatchQueueWorkspace compiles real English itemPrompts & non-zero Anlas, closes dialog non-blockingly into live queue, supports resume, and registers dialogs in modalStackStore', async () => {
    let resolveApprove!: (val: VisualPipelineJob) => void;
    bridgeMocks.operationApproveAndRun.mockImplementationOnce(
      () =>
        new Promise<VisualPipelineJob>((resolve) => {
          resolveApprove = resolve;
        }),
    );

    const pausedJob: VisualPipelineJob = {
      jobId: 'job-paused-9',
      proposalId: 'prop-old',
      projectId: PROJECT_ID,
      authorActionId: 'act-old',
      operationKind: 'batch_matrix',
      engine: 'novelai_v5_full',
      opStatus: 'paused',
      totalItems: 4,
      completedItems: 1,
      failedItems: 0,
      unknownItems: 0,
      maxImages: 4,
      estimatedAnlas: 68,
      spentAnlas: 17,
      stopAnlas: 200,
      lastObservedAnlas: 983,
      createdAssetIds: ['a-1'],
      checkpointCursor: 1,
      createdAt: '2026-11-24T00:50:00.000Z',
      updatedAt: '2026-11-24T00:55:00.000Z',
    };
    useAppStore.setState({ visualJobs: [pausedJob] });
    bridgeMocks.operationQueue.mockResolvedValue({ proposals: [], jobs: [pausedJob] });

    render(<BatchQueueWorkspace projectId={PROJECT_ID} projectPath={PROJECT_PATH} t={t} />);

    // Open matrix authorization dialog -> must register in modalStackStore with non-zero Anlas & compiled English prompt preview
    fireEvent.click(screen.getByTestId('vs-propose-batch-btn'));
    expect(await screen.findByTestId('vs-batch-auth-dialog')).toBeVisible();
    expect(
      useModalStackStore.getState().entries.some((e) => e.id === 'visual-batch-auth-dialog'),
    ).toBe(true);
    expect(screen.getByTestId('vs-auth-estimated-anlas').textContent).toMatch(/[1-9]\d*/);
    expect(screen.getByTestId('vs-auth-prompt-preview').textContent).not.toMatch(/[\u4e00-\u9fff]/);

    // Approve while operationApproveAndRun stays pending -> dialog MUST close immediately and switch to live queue!
    fireEvent.click(screen.getByTestId('vs-auth-confirm-btn'));

    await waitFor(() => expect(bridgeMocks.operationPropose).toHaveBeenCalledTimes(1));
    const proposePayload = bridgeMocks.operationPropose.mock.calls[0]?.[0] as {
      compiledPrompt?: string;
      negativePrompt?: string;
      estimatedAnlas?: number;
      itemPrompts?: Array<{ compiledPrompt: string }>;
    };
    expect(proposePayload.compiledPrompt).toBeTruthy();
    expect(proposePayload.compiledPrompt).not.toMatch(/[\u4e00-\u9fff]/);
    expect(proposePayload.negativePrompt).toContain('lowres');
    expect(proposePayload.estimatedAnlas).toBeGreaterThan(0);
    expect(proposePayload.itemPrompts?.length).toBeGreaterThanOrEqual(4);
    for (const item of proposePayload.itemPrompts ?? []) {
      expect(item.compiledPrompt.length).toBeGreaterThan(10);
      expect(item.compiledPrompt).not.toMatch(/[\u4e00-\u9fff]/);
    }

    await waitFor(() => expect(screen.queryByTestId('vs-batch-auth-dialog')).toBeNull());
    expect(
      useModalStackStore.getState().entries.some((e) => e.id === 'visual-batch-auth-dialog'),
    ).toBe(false);
    // Live queue tab is active right away (Resume button for paused job is visible even before approve promise settles)
    const resumeBtn = await screen.findByTestId('vs-resume-job-job-paused-9');
    expect(resumeBtn).toBeVisible();

    // Push live progress event and verify real-time queue progress updates
    act(() => {
      for (const listener of jobProgressListeners) {
        listener({
          kind: 'job_progress',
          job: {
            ...pausedJob,
            jobId: 'job-live-stream',
            opStatus: 'running',
            completedItems: 2,
            totalItems: 4,
            updatedAt: '2026-11-24T01:10:00.000Z',
          },
        });
      }
    });
    expect(await screen.findByText(/job-live-stream/)).toBeVisible();

    // Click Resume on paused job -> invokes Wave 5 visualStudio.operationResume
    fireEvent.click(resumeBtn);
    await waitFor(() =>
      expect(bridgeMocks.operationResume).toHaveBeenCalledWith(
        expect.objectContaining({ jobId: 'job-paused-9', stopAnlas: 200 }),
      ),
    );

    // Resolve deferred approve promise cleanly
    await act(async () => {
      resolveApprove({
        ...pausedJob,
        jobId: 'job-w6-done',
        opStatus: 'completed',
        completedItems: 4,
        updatedAt: '2026-11-24T01:15:00.000Z',
      });
    });
  });

  it('[P0-10 & P1-17] BatchQueueWorkspace removes 12-item hard cap, filters soft-deleted assets, and wires Favorite + modal-stack-confirmed Delete', async () => {
    const assets: VisualAssetRecord[] = [];
    for (let i = 1; i <= 30; i++) {
      assets.push(
        makeAsset({ assetId: `asset-pool-${i}`, relativePath: `media/visual/p-${i}.png` }),
      );
    }
    assets.push(
      makeAsset({
        assetId: 'asset-soft-deleted',
        relativePath: 'media/visual/gone.png',
        deletedAt: '2026-11-24T00:00:00.000Z',
      }),
    );
    useAppStore.setState({ visualAssets: assets });
    bridgeMocks.assetsList.mockResolvedValue({ assets });

    render(<BatchQueueWorkspace projectId={PROJECT_ID} projectPath={PROJECT_PATH} t={t} />);
    fireEvent.click(
      screen.getByRole('tab', { name: new RegExp(t('imageStudio.workbench.batch.tabQueue')) }),
    );

    // Soft-deleted asset excluded; page 1 renders 24 (> 12!)
    expect(screen.queryByTestId('vs-candidate-card-asset-soft-deleted')).toBeNull();
    expect(screen.getByTestId('vs-candidate-card-asset-pool-1')).toBeVisible();
    expect(screen.getByTestId('vs-candidate-card-asset-pool-24')).toBeVisible();
    expect(screen.queryByTestId('vs-candidate-card-asset-pool-30')).toBeNull();

    // Toggle "Show All" -> reveals all 30 active assets
    fireEvent.click(screen.getByTestId('vs-candidate-pool-show-all'));
    expect(screen.getByTestId('vs-candidate-card-asset-pool-30')).toBeVisible();

    // Favorite asset-pool-1
    fireEvent.click(screen.getByTestId('vs-asset-favorite-asset-pool-1'));
    await waitFor(() =>
      expect(bridgeMocks.assetFavorite).toHaveBeenCalledWith({
        projectId: PROJECT_ID,
        assetId: 'asset-pool-1',
        favorite: true,
      }),
    );

    // Delete asset-pool-2 -> opens confirmation dialog registered in modalStackStore, then invokes assetDelete
    fireEvent.click(screen.getByTestId('vs-asset-delete-asset-pool-2'));
    expect(await screen.findByTestId('vs-asset-delete-dialog')).toBeVisible();
    expect(
      useModalStackStore.getState().entries.some((e) => e.id === 'visual-batch-delete-dialog'),
    ).toBe(true);

    fireEvent.click(screen.getByTestId('vs-asset-delete-confirm-btn'));
    await waitFor(() =>
      expect(bridgeMocks.assetDelete).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: PROJECT_ID,
          assetId: 'asset-pool-2',
          projectPath: PROJECT_PATH,
        }),
      ),
    );
    await waitFor(() => expect(screen.queryByTestId('vs-candidate-card-asset-pool-2')).toBeNull());
  });

  it('[P0-11] ComposerStudioWorkspace keeps independent multi-character DNA/gender per slot, propagates stopAnlas, and hands off compiled prompt & mask to StudioOperationPanel + opens studio-dictionary', async () => {
    const onSendToOperations = vi.fn();
    const onStopAnlasChange = vi.fn();

    render(
      <ComposerStudioWorkspace
        projectId={PROJECT_ID}
        projectPath={PROJECT_PATH}
        previewBeforeSrc={null}
        previewAfterSrc={null}
        stopAnlas={200}
        onStopAnlasChange={onStopAnlasChange}
        onOpenDetailPane={vi.fn()}
        onNavigateToEvolution={vi.fn()}
        onSendToOperations={onSendToOperations}
        t={t}
      />,
    );

    // Open Character Slot 1 inline editor & select 林晚照 (female)
    fireEvent.click(screen.getByTestId('vs-char-slot-btn-char-1'));
    fireEvent.change(screen.getByTestId('vs-capsule-char-select'), {
      target: { value: 'char-lin' },
    });

    // Switch to Slot 2 -> select 沈砚 (male)
    fireEvent.click(screen.getByTestId('vs-char-slot-btn-char-2'));
    fireEvent.change(screen.getByTestId('vs-capsule-char-select'), {
      target: { value: 'char-shen' },
    });

    // Open Scene/Chapter popover & pick location card using real 'loc:' option value
    fireEvent.click(screen.getByTestId('vs-scene-source-trigger'));
    fireEvent.change(await screen.findByTestId('vs-capsule-scene-select'), {
      target: { value: 'loc:loc-rain' },
    });
    // Update stopAnlas in Params tab
    fireEvent.click(screen.getByTestId('vs-cabin-tab-params'));
    fireEvent.change(screen.getByTestId('vs-stop-anlas-input'), { target: { value: '450' } });
    expect(onStopAnlasChange).toHaveBeenCalledWith(450);

    // Assemble prompt via GenerationBar menu -> verify compilePrompt IR has 2 independent characters & ZERO raw CJK
    fireEvent.click(screen.getByTestId('vs-compose-generate-menu-trigger'));
    fireEvent.click(await screen.findByTestId('vs-assemble-prompt-btn'));
    await waitFor(() => expect(bridgeMocks.compilePrompt).toHaveBeenCalledTimes(1));
    const compileCall = bridgeMocks.compilePrompt.mock.calls[0]?.[0] as {
      ir: {
        spatialAndLightingNlu: string[];
        characters: Array<{
          genderAndSpeciesTags: string[];
          permanentDnaTags: string[];
          attireAndPropsNlu: string;
          poseAndActionNlu: string;
        }>;
      };
    };
    expect(compileCall.ir.characters).toHaveLength(2);
    expect(compileCall.ir.characters[0]?.genderAndSpeciesTags).toEqual(['1girl']);
    expect(compileCall.ir.characters[1]?.genderAndSpeciesTags).toEqual(['1boy']);
    expect(compileCall.ir.characters[0]?.permanentDnaTags).not.toEqual(
      compileCall.ir.characters[1]?.permanentDnaTags,
    );
    expect(JSON.stringify(compileCall.ir.spatialAndLightingNlu)).not.toMatch(/[\u4e00-\u9fff]/);
    expect(JSON.stringify(compileCall.ir.characters)).not.toMatch(/[\u4e00-\u9fff]/);

    // Mutate scene to Chinese chapter ('ch:ch-1') + Chinese intent AFTER compiling once -> dirty fingerprint MUST force recompile with zero bare CJK!
    bridgeMocks.compilePrompt.mockResolvedValueOnce({
      engine: 'novelai_v5_full',
      novelAi: {
        baseCaption: '1girl, 1boy, rainy night, moonlight, fresh-recompiled',
        negativeCaption: 'lowres, bad anatomy',
        charCaptions: [],
        useCoords: true,
        tagHintQt: 0,
        width: 832,
        height: 1216,
        steps: 28,
        scale: 5.5,
        cfgRescale: 0.4,
        sampler: 'k_euler_ancestral',
        decrisper: false,
        antiSplitMode: 'anti_split',
        textOverlayGuardActive: false,
      },
      novelAiWireParameters: {},
      openaiGptImage15: {
        target: 'openai_gpt_image_1_5',
        prompt: 'Updated portrait',
        referenceAssetIds: [],
      },
      googleGeminiImagen4: {
        target: 'google_gemini_imagen_4',
        prompt: 'Updated portrait',
        referenceAssetIds: [],
      },
      groundedTokens: [],
      droppedSlop: [],
      diagnostics: [],
      opusCost: { opusZeroAnlas: true, totalPixels: 832 * 1216, estimatedAnlas: 17, reasons: [] },
      effortMediumLocked: false,
      crefRecommendation: null,
    });
    fireEvent.click(screen.getByTestId('vs-cabin-tab-prompt'));
    fireEvent.click(screen.getByTestId('vs-scene-source-trigger'));
    fireEvent.change(await screen.findByTestId('vs-capsule-scene-select'), {
      target: { value: 'ch:ch-1' },
    });
    fireEvent.click(screen.getByTestId('vs-prompt-mode-text'));
    fireEvent.change(screen.getByTestId('vs-compose-positive-input'), {
      target: { value: '月光下持长剑对峙' },
    });

    // Opening Managed Ops handoff MUST trigger a 2nd compilePrompt call (never send stale compiledResult!) and emit zero bare CJK
    fireEvent.click(screen.getByTestId('vs-cabin-tab-params'));
    fireEvent.click(screen.getByTestId('vs-open-managed-ops-drawer'));
    await waitFor(() => expect(bridgeMocks.compilePrompt).toHaveBeenCalledTimes(2));
    const recompileCall = bridgeMocks.compilePrompt.mock.calls[1]?.[0] as {
      ir: {
        spatialAndLightingNlu: string[];
        characters: Array<{
          permanentDnaTags: string[];
          attireAndPropsNlu: string;
          poseAndActionNlu: string;
        }>;
      };
    };
    expect(JSON.stringify(recompileCall.ir.spatialAndLightingNlu)).not.toMatch(/[\u4e00-\u9fff]/);
    expect(JSON.stringify(recompileCall.ir.characters)).not.toMatch(/[\u4e00-\u9fff]/);
    await waitFor(() =>
      expect(onSendToOperations).toHaveBeenCalledWith(
        expect.objectContaining({
          compiledPrompt: expect.stringContaining('fresh-recompiled'),
          stopAnlas: 450,
        }),
      ),
    );

    // Verify topbar overflow menu studio-dictionary shortcut in ImageStudioEditor
    cleanup();
    const openSettingsSection = vi.fn();
    useAppStore.setState({ openSettingsSection });
    render(<ImageStudioEditor />);
    fireEvent.click(screen.getByTestId('vs-topbar-more-btn'));
    fireEvent.click(await screen.findByTestId('vs-open-dictionary-settings-btn'));
    expect(openSettingsSection).toHaveBeenCalledWith('studio-dictionary');
  });

  it('[P0-12] CoverStudioPanel reports real composite PNG success only when ok===true, surfaces explicit errors on ok===false or rejection, and sends real compiledPrompt on draft enqueue', async () => {
    render(<CoverStudioPanel projectId={PROJECT_ID} projectPath={PROJECT_PATH} t={t} />);

    // 1. Success path with ok: true
    fireEvent.click(screen.getByTestId('vs-cover-export-composite-btn'));
    await waitFor(() => {
      const notice = screen.getByTestId('vs-cover-status-notice');
      expect(notice).toHaveAttribute('data-status-intent', 'success');
      expect(notice.textContent).toContain('cover-composite.png');
    });

    // 2. Backend returns ok: false -> MUST render error, NEVER fake success
    bridgeMocks.coverRenderComposite.mockResolvedValueOnce({
      ok: false,
      error: 'SHARP_PNG_COMPOSITE_FAILED',
    });
    fireEvent.click(screen.getByTestId('vs-cover-export-composite-btn'));
    await waitFor(() => {
      const notice = screen.getByTestId('vs-cover-status-notice');
      expect(notice).toHaveAttribute('data-status-intent', 'error');
      expect(notice.textContent).toContain('SHARP_PNG_COMPOSITE_FAILED');
    });

    // 3. Bridge rejection -> MUST render error, NEVER fake success
    bridgeMocks.coverRenderComposite.mockRejectedValueOnce(new Error('COVER_DISK_WRITE_DENIED'));
    fireEvent.click(screen.getByTestId('vs-cover-export-composite-btn'));
    await waitFor(() => {
      const notice = screen.getByTestId('vs-cover-status-notice');
      expect(notice).toHaveAttribute('data-status-intent', 'error');
      expect(notice.textContent).toContain('COVER_DISK_WRITE_DENIED');
    });

    // 4. Enqueue cover draft sends real English compiledPrompt and non-zero estimatedAnlas
    fireEvent.click(screen.getByTestId('vs-cover-enqueue-draft-btn'));
    await waitFor(() => expect(bridgeMocks.operationPropose).toHaveBeenCalledTimes(1));
    const coverPropose = bridgeMocks.operationPropose.mock.calls[0]?.[0] as {
      compiledPrompt?: string;
      estimatedAnlas?: number;
    };
    expect(coverPropose.compiledPrompt).toBeTruthy();
    expect(coverPropose.compiledPrompt).not.toMatch(/[\u4e00-\u9fff]/);
    expect(coverPropose.estimatedAnlas).toBeGreaterThan(0);
  });

  it('[P0-12 & P1-17] VisualDetailPane + ImageStudioEditor persist spoiler via real assetSaveSpoiler IPC (showing real error on failure), support detail favorite/delete, and pass assetId+kind on derive variant', async () => {
    const asset = makeAsset({
      assetId: 'asset-detail-hero',
      relativePath: 'media/visual/hero.png',
      spoilerStageLabel: '初始隐姓',
      spoilerPublicDisguiseOnly: false,
    });
    useAppStore.setState({ visualAssets: [asset] });
    bridgeMocks.assetsList.mockResolvedValue({ assets: [asset] });

    render(<ImageStudioEditor />);
    fireEvent.click(screen.getByTestId('vs-open-detail-pane-btn'));
    expect(await screen.findByTestId('visual-detail-pane')).toBeVisible();

    // 1. Spoiler save calls real assetSaveSpoiler IPC; error renders vs-spoiler-save-error without fake success
    fireEvent.click(
      screen.getByRole('tab', { name: t('imageStudio.workbench.detail.tabSpoiler') }),
    );
    bridgeMocks.assetSaveSpoiler.mockResolvedValueOnce({
      ok: false,
      assetId: 'asset-detail-hero',
      stageLabel: '终章觉醒',
      publicDisguiseOnly: true,
      blurOverride: 'force_blur',
      error: 'SQLITE_BUSY_LOCKED',
    });
    fireEvent.change(
      screen.getByPlaceholderText(t('imageStudio.workbench.detail.spoilerStagePlaceholder')),
      { target: { value: '终章觉醒' } },
    );
    fireEvent.click(screen.getByTestId('vs-spoiler-save-btn'));
    await waitFor(() =>
      expect(screen.getByTestId('vs-spoiler-save-error')).toHaveTextContent('SQLITE_BUSY_LOCKED'),
    );
    expect(screen.queryByTestId('vs-spoiler-save-status')).toBeNull();

    // Successful spoiler save persists via IPC, refreshes activeAsset with new fields, AND preserves vs-spoiler-save-status!
    const refreshedAsset = makeAsset({
      ...asset,
      spoilerStageLabel: '终章觉醒',
      updatedAt: '2026-11-24T01:09:00.000Z',
    });
    bridgeMocks.assetsList.mockResolvedValue({ assets: [refreshedAsset] });
    fireEvent.click(screen.getByTestId('vs-spoiler-save-btn'));
    await waitFor(() => expect(screen.getByTestId('vs-spoiler-save-status')).toBeVisible());
    await waitFor(() =>
      expect(useAppStore.getState().visualAssets[0]?.spoilerStageLabel).toBe('终章觉醒'),
    );
    expect(screen.getByTestId('vs-spoiler-save-status')).toBeVisible();
    expect(bridgeMocks.assetSaveSpoiler).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: PROJECT_ID,
        assetId: 'asset-detail-hero',
        stageLabel: '终章觉醒',
      }),
    );

    // 2. Overview tab: Favorite button + Derive variant passes assetId & kind into operations panel
    fireEvent.click(
      screen.getByRole('tab', { name: t('imageStudio.workbench.detail.tabOverview') }),
    );
    fireEvent.click(screen.getByTestId('vs-detail-favorite-btn'));
    await waitFor(() =>
      expect(bridgeMocks.assetFavorite).toHaveBeenCalledWith({
        projectId: PROJECT_ID,
        assetId: 'asset-detail-hero',
        favorite: true,
      }),
    );

    fireEvent.click(screen.getByTestId('vs-derive-outpaint-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('vs-compose-workspace')).toBeVisible();
      expect(screen.getByTestId('vs-derive-active-chip')).toBeVisible();
      expect(screen.getByTestId('vs-derive-active-chip')).toHaveTextContent('asset-detail-hero');
    });
  });

  it('[P1-17] PublishBundleWorkspace binds chapter illustrations strictly via real bindings (not array index), filters deletedAt, and blocks publish when no active assets exist', async () => {
    // 1. No active assets (only a soft-deleted one) -> blocks publish without fabricating 'cover-asset'
    useAppStore.setState({
      visualAssets: [
        makeAsset({
          assetId: 'asset-deleted-cover',
          relativePath: 'assets/images/deleted-cover.png',
          deletedAt: '2026-11-24T00:10:00.000Z',
        }),
      ],
    });
    const ui = render(
      <PublishBundleWorkspace projectId={PROJECT_ID} projectPath={PROJECT_PATH} t={t} />,
    );
    fireEvent.click(screen.getByTestId('vs-run-publish-pipeline-btn'));
    await waitFor(() => expect(screen.getByTestId('vs-publish-error-notice')).toBeVisible());
    expect(bridgeMocks.publishRun).not.toHaveBeenCalled();

    // 2. Real bindings: asset-for-ch2 explicitly bound to ch-2 via studioUses (even though it's index 0 in visualAssets!)
    //    asset-unbound has NO binding -> must NOT be falsely assigned to ch-1 by array index!
    //    asset-deleted-ch1 is soft-deleted -> must be excluded!
    const activeAssets: VisualAssetRecord[] = [
      makeAsset({
        assetId: 'asset-bound-ch2',
        relativePath: 'media/visual/duel-scene.png',
      }),
      makeAsset({
        assetId: 'asset-unbound-random',
        relativePath: 'media/visual/misc-sketch.png',
      }),
      makeAsset({
        assetId: 'asset-deleted-ch1',
        relativePath: 'media/visual/ch-1-old.png',
        deletedAt: '2026-11-24T00:20:00.000Z',
      }),
    ];
    act(() => {
      useAppStore.setState({ visualAssets: activeAssets });
    });
    ui.rerender(
      <PublishBundleWorkspace
        projectId={PROJECT_ID}
        projectPath={PROJECT_PATH}
        studioUses={[
          {
            assetId: 'asset-bound-ch2',
            target: { kind: 'scene-illustration', subjectId: 'sc-ch2-duel' },
          } as never,
        ]}
        t={t}
      />,
    );

    fireEvent.click(screen.getByTestId('vs-export-preflight-btn'));
    await waitFor(() => expect(bridgeMocks.exportVisualPreflight).toHaveBeenCalledTimes(1));
    const preflightCall = bridgeMocks.exportVisualPreflight.mock.calls[0]?.[0] as {
      bindings: {
        chapterIllustrations: Array<{ chapterId: string; asset: { assetId: string } }>;
      };
    };
    expect(preflightCall.bindings.chapterIllustrations).toEqual([
      expect.objectContaining({
        chapterId: 'ch-2',
        asset: expect.objectContaining({ assetId: 'asset-bound-ch2' }),
      }),
    ]);
  });

  it('[P1-17] StyleEvolutionLab evolves strictly from user seeds/picks (zero hardcoded ask_askzy/ciloranko) and persists imported prompt cards with delete & reset across remounts', async () => {
    const activePack: VisualStylePack = {
      packId: 'pack-user-1',
      formatVersion: 1,
      name: '青绿山水卷',
      scope: 'project',
      projectId: PROJECT_ID,
      targetPrimaryEngine: 'novelai',
      genreTags: ['xianxia'],
      novelAiConfig: {
        defaultModel: 'nai-diffusion-5-full',
        artistString: '0.6::artist:user_chosen_painter ::',
        artistWeights: [{ artistId: 'user_chosen_painter', weight: 0.6, role: 'primary' }],
        eraAndMediumTags: ['ink wash'],
        qualityPrefix: 'masterpiece',
        negativeGuardUc: 'lowres',
        antiSplitMode: 'anti_split',
        sampler: 'k_euler_ancestral',
        steps: 28,
        cfgScale: 5.5,
        cfgRescale: 0.4,
        decrisper: false,
        vibeEncodings: [],
      },
      naturalLanguageStyleGuide: {
        medium: 'watercolor',
        lighting: 'soft',
        palette: 'jade',
        brushworkAndTexture: 'fine',
        cameraLanguage: 'wide',
        avoidances: [],
      },
      motifCardIds: [],
      previewAssetIds: [],
      lockedForBook: true,
      createdAt: '2026-11-24T01:00:00.000Z',
      updatedAt: '2026-11-24T01:00:00.000Z',
    };
    useAppStore.setState({ visualStylePacks: [activePack] });

    const ui = render(
      <StyleEvolutionLab projectId={PROJECT_ID} projectPath={PROJECT_PATH} t={t} />,
    );

    // Run exploration -> must use user's style pack artist, NEVER hardcoded ask_(askzy) / ciloranko
    fireEvent.click(screen.getByTestId('vs-run-explore-btn'));
    await waitFor(() => expect(bridgeMocks.styleExploreRun).toHaveBeenCalledTimes(1));
    const explorePayload = bridgeMocks.styleExploreRun.mock.calls[0]?.[0] as {
      parents: Array<{ artistWeights: Array<{ artistId: string }> }>;
    };
    const serialized = JSON.stringify(explorePayload);
    expect(serialized).toContain('user_chosen_painter');
    expect(serialized).not.toContain('ask_(askzy)');
    expect(serialized).not.toContain('ciloranko');

    // Import JSON prompt card pack -> persists across unmount/remount (tab switch)
    const jsonFile = new File(['{"cards":[]}'], 'my-cards.json', { type: 'application/json' });
    Object.defineProperty(jsonFile, 'text', { value: async () => '{"cards":[]}' });
    fireEvent.change(screen.getByTestId('vs-style-import-file-input'), {
      target: { files: [jsonFile] },
    });
    expect(await screen.findByTestId('vs-style-cards-list')).toHaveTextContent('墨竹风骨');

    ui.unmount();
    render(<StyleEvolutionLab projectId={PROJECT_ID} projectPath={PROJECT_PATH} t={t} />);
    expect(screen.getByTestId('vs-style-cards-list')).toHaveTextContent('墨竹风骨');
    expect(screen.getByTestId('vs-style-cards-list')).toHaveTextContent('残阳剑影');

    // Delete a single card & verify remaining
    fireEvent.click(screen.getByTestId('vs-style-card-delete-imported-card-1'));
    expect(screen.getByTestId('vs-style-cards-list')).not.toHaveTextContent('墨竹风骨');
    expect(screen.getByTestId('vs-style-cards-list')).toHaveTextContent('残阳剑影');

    // Reset entire card pack (clears imported cards and restores defaults)
    fireEvent.click(screen.getByTestId('vs-style-cards-reset-btn'));
    expect(screen.getByTestId('vs-style-cards-list')).not.toHaveTextContent('残阳剑影');
    expect(screen.getByTestId('vs-style-cards-list')).not.toHaveTextContent('墨竹风骨');
  });

  it('[P1-17 & P1-19] StudioOperationPanel renders manageConnection shortcut when no image model is configured and displays exported mask & stopAnlas handoff', async () => {
    const manageConnection = vi.fn();
    const emptyConfig: ModelConfig = {
      keys: [],
      defaultModel: null,
      taskModels: {},
    } as unknown as ModelConfig;
    render(
      <StudioOperationPanel
        projectPath={PROJECT_PATH}
        studio={makeMinimalStudioView()}
        config={emptyConfig}
        blocked={false}
        saveDraft={vi.fn(async () => makeMinimalStudioView())}
        publish={vi.fn()}
        setBusy={vi.fn()}
        pendingSubmission={null}
        setPendingSubmission={vi.fn()}
        openContext={vi.fn(async () => undefined)}
        saveReference={vi.fn(async () => undefined)}
        openManual={vi.fn()}
        manageConnection={manageConnection}
        composerHandoff={{
          requestId: 1,
          compiledPrompt: '1girl, silver hair, hanfu, lantern light',
          negativePrompt: 'lowres, bad anatomy',
          width: 832,
          height: 1216,
          steps: 28,
          engine: 'novelai_v5_full',
          stopAnlas: 450,
          estimatedAnlas: 17,
          opusFreeEligible: true,
          intentText: 'lantern portrait',
        }}
        exportedMaskBase64="data:image/png;base64,iVBORw0KGgo="
        stopAnlas={450}
        t={t}
      />,
    );

    expect(screen.getByTestId('studio-no-target-notice')).toBeVisible();
    expect(screen.getByTestId('vs-ops-mask-banner')).toBeVisible();
    expect(screen.getByTestId('vs-ops-compiled-prompt-card')).toBeVisible();
    expect(screen.getByTestId('vs-ops-stop-anlas-pill')).toHaveTextContent('450');
    const btn = screen.getByTestId('studio-manage-connection-btn');
    expect(btn).toBeVisible();
    fireEvent.click(btn);
    expect(manageConnection).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId('vs-ops-propose-pipeline-btn'));
    await waitFor(() =>
      expect(bridgeMocks.operationPropose).toHaveBeenCalledWith(
        expect.objectContaining({
          operationKind: 'inpaint',
          maskBase64: 'data:image/png;base64,iVBORw0KGgo=',
          compiledPrompt: '1girl, silver hair, hanfu, lantern light',
        }),
      ),
    );
  });

  it('[P1-20] Non-Chinese locales (ja-JP, de-DE, ru-RU) render Visual Studio workspaces with zero raw imageStudio.* keys and zero leaked Chinese UI strings', () => {
    for (const locale of ['ja-JP', 'de-DE', 'ru-RU'] as const) {
      const tLoc = (key: string, vars?: Record<string, string | number>) =>
        translate(locale, key, vars);
      useAppStore.setState({
        resolvedLocale: locale,
        currentProject: {
          id: PROJECT_ID,
          name: 'Sample Novel',
          path: PROJECT_PATH,
          author: 'Author',
          createdAt: '2026-11-01',
          updatedAt: '2026-11-24',
        } as never,
        creativeFields: {
          asset_cards: [],
          outline: { phases: [] },
          scene_graph: { nodes: [] },
        } as never,
      });

      const ui = render(
        <div>
          <BatchQueueWorkspace projectId={PROJECT_ID} projectPath={PROJECT_PATH} t={tLoc} />
          <CoverStudioPanel projectId={PROJECT_ID} projectPath={PROJECT_PATH} t={tLoc} />
          <StyleEvolutionLab projectId={PROJECT_ID} projectPath={PROJECT_PATH} t={tLoc} />
          <PublishBundleWorkspace projectId={PROJECT_ID} projectPath={PROJECT_PATH} t={tLoc} />
        </div>,
      );
      const renderedText = ui.container.textContent ?? '';
      expect(renderedText).not.toContain('imageStudio.');
      if (locale !== 'ja-JP') {
        expect(renderedText).not.toMatch(/[\u4e00-\u9fff]/);
      }
      ui.unmount();
    }
  });

  it('[Review #3] StyleEvolutionLab backcross branch overrides prior exploreRound candidates and submits triage against backcross roundId', async () => {
    bridgeMocks.styleExploreRun.mockResolvedValueOnce({
      roundId: 'round-gen1',
      generationIndex: 1,
      requestId: 'req-gen1',
      mode: 'deep_evolution',
      familyId: 'fam-1',
      rootParentSetId: 'root-1',
      seed: 11,
      candidates: [
        {
          candidateIndex: 0,
          artistWeights: [{ artistId: 'artist_gen1_alpha', weight: 0.6, role: 'primary' }],
          formattedPrompt: '0.60::artist:artist_gen1_alpha ::',
          parentIds: ['user-seed-artists'],
          backcrossApplied: false,
          weightChanges: [],
        },
      ],
    });
    bridgeMocks.styleExploreBranch.mockResolvedValueOnce({
      roundId: 'round-bc-2',
      generationIndex: 2,
      requestId: 'req-bc-2',
      mode: 'aesthetic_branch_backcross',
      familyId: 'fam-1',
      rootParentSetId: 'root-1',
      seed: 22,
      backcross: true,
      candidates: [
        {
          candidateIndex: 0,
          artistWeights: [{ artistId: 'artist_backcross_child', weight: 0.72, role: 'primary' }],
          formattedPrompt: '0.72::artist:artist_backcross_child ::',
          parentIds: ['round-round-gen1-cand-0'],
          backcrossApplied: true,
          weightChanges: [],
        },
      ],
    });

    render(<StyleEvolutionLab projectId={PROJECT_ID} projectPath={PROJECT_PATH} t={t} />);
    fireEvent.change(screen.getByTestId('vs-evolution-seed-artists-input'), {
      target: { value: 'artist_gen1_alpha:0.6' },
    });

    // 1. Run regular explore -> renders gen1 candidate
    fireEvent.click(screen.getByTestId('vs-run-explore-btn'));
    await waitFor(() =>
      expect(screen.getByTestId('vs-evolution-triage-stage')).toHaveTextContent(
        'artist_gen1_alpha',
      ),
    );

    // Keep gen1 candidate
    fireEvent.keyDown(screen.getByTestId('vs-evolution-triage-stage'), { key: 'ArrowLeft' });
    await waitFor(() =>
      expect(bridgeMocks.styleExploreReview).toHaveBeenCalledWith(
        expect.objectContaining({ roundId: 'round-gen1', decision: 'keep' }),
      ),
    );

    // 2. Run backcross branch -> MUST immediately replace active candidates (NOT shadowed by round-gen1)
    fireEvent.click(screen.getByTestId('vs-run-backcross-btn'));
    await waitFor(() =>
      expect(screen.getByTestId('vs-evolution-triage-stage')).toHaveTextContent(
        'artist_backcross_child',
      ),
    );
    expect(screen.getByTestId('vs-evolution-triage-stage')).not.toHaveTextContent(
      'artist_gen1_alpha',
    );

    // 3. Triage backcross candidate -> MUST submit against backcross roundId 'round-bc-2'
    fireEvent.keyDown(screen.getByTestId('vs-evolution-triage-stage'), { key: 'ArrowDown' });
    await waitFor(() =>
      expect(bridgeMocks.styleExploreReview).toHaveBeenCalledWith(
        expect.objectContaining({ roundId: 'round-bc-2', decision: 'favorite' }),
      ),
    );
  });

  it('[Review #4] Derive Variant snaps non-64-multiple dimensions into [64, 4096] multipleOf(64) before operationPropose', async () => {
    expect(snapVisualDimensionToMultipleOf64(1080, 832)).toBe(1088);
    expect(snapVisualDimensionToMultipleOf64(1920, 1216)).toBe(1920);
    expect(snapVisualDimensionToMultipleOf64(600, 832)).toBe(576);
    expect(snapVisualDimensionToMultipleOf64(750, 832)).toBe(768);
    expect(snapVisualDimensionToMultipleOf64(30, 832)).toBe(64);
    expect(snapVisualDimensionToMultipleOf64(9999, 832)).toBe(4096);

    const emptyConfig: ModelConfig = {
      keys: [],
      defaultModel: null,
      taskModels: {},
    } as unknown as ModelConfig;
    render(
      <StudioOperationPanel
        projectPath={PROJECT_PATH}
        studio={makeMinimalStudioView()}
        config={emptyConfig}
        blocked={false}
        saveDraft={vi.fn(async () => makeMinimalStudioView())}
        publish={vi.fn()}
        setBusy={vi.fn()}
        pendingSubmission={null}
        setPendingSubmission={vi.fn()}
        openContext={vi.fn(async () => undefined)}
        saveReference={vi.fn(async () => undefined)}
        openManual={vi.fn()}
        manageConnection={vi.fn()}
        composerHandoff={{
          requestId: 2,
          compiledPrompt: '1girl, hanfu, lantern glow',
          negativePrompt: 'lowres',
          width: 1080,
          height: 1920,
          steps: 28,
          engine: 'novelai_v5_full',
          stopAnlas: 200,
          estimatedAnlas: 34,
          opusFreeEligible: false,
          intentText: 'outpaint',
        }}
        deriveRequest={{
          requestId: 2,
          assetId: 'asset-imported-1080p',
          kind: 'outpaint',
          width: 1080,
          height: 1920,
        }}
        t={t}
      />,
    );

    fireEvent.click(screen.getByTestId('vs-ops-propose-pipeline-btn'));
    await waitFor(() =>
      expect(bridgeMocks.operationPropose).toHaveBeenCalledWith(
        expect.objectContaining({
          operationKind: 'outpaint',
          sourceAssetId: 'asset-imported-1080p',
          width: 1088,
          height: 1920,
        }),
      ),
    );
  });

  it('[Review #6/#7/#8/#9] Project switch isolation, approved-proposal re-approve guard, CoverStudio /covers/ binding match, closure-global-dialog class, and 64-image cap display', async () => {
    // 1. StyleEvolutionLab projectId switch never leaks old project cards into new project's localStorage
    const evoUi = render(
      <StyleEvolutionLab projectId="proj-alpha" projectPath={PROJECT_PATH} t={t} />,
    );
    const jsonFile = new File(['{"cards":[]}'], 'alpha-cards.json', { type: 'application/json' });
    Object.defineProperty(jsonFile, 'text', { value: async () => '{"cards":[]}' });
    fireEvent.change(screen.getByTestId('vs-style-import-file-input'), {
      target: { files: [jsonFile] },
    });
    expect(await screen.findByTestId('vs-style-cards-list')).toHaveTextContent('墨竹风骨');

    evoUi.rerender(<StyleEvolutionLab projectId="proj-beta" projectPath={PROJECT_PATH} t={t} />);
    await waitFor(() =>
      expect(screen.getByTestId('vs-style-cards-list')).not.toHaveTextContent('墨竹风骨'),
    );
    expect(
      window.localStorage.getItem('closure:visual-evolution:v1:proj-beta') ?? '',
    ).not.toContain('墨竹风骨');
    evoUi.unmount();

    // 2. BatchQueueWorkspace: filters cross-project jobs, blocks re-approve on 'approved' proposals,
    //    adds closure-global-dialog class, and caps displayed totalImages at 64
    const pendingProp = {
      proposalId: 'prop-wait-1',
      projectId: PROJECT_ID,
      operationKind: 'batch_matrix' as const,
      engine: 'novelai_v5_full' as const,
      sourceOrigin: 'author_ui' as const,
      title: 'Pending batch',
      targetSubjectKind: 'project' as const,
      targetSubjectId: PROJECT_ID,
      sampleCount: 2,
      maxImages: 2,
      estimatedAnlas: 34,
      stopAnlas: 200,
      opusFreeEligible: true,
      width: 832,
      height: 1216,
      steps: 28,
      opStatus: 'awaiting_author_approval' as const,
      authorActionId: null,
      createdAt: '2026-11-24T01:00:00.000Z',
      updatedAt: '2026-11-24T01:00:00.000Z',
    };
    const approvedProp = {
      ...pendingProp,
      proposalId: 'prop-already-approved',
      title: 'Already approved batch',
      opStatus: 'approved' as const,
    };
    const foreignJob: VisualPipelineJob = {
      jobId: 'job-foreign-proj',
      proposalId: 'prop-foreign',
      projectId: 'proj-other-unrelated',
      authorActionId: 'act-f',
      operationKind: 'batch_matrix',
      engine: 'novelai_v5_full',
      opStatus: 'running',
      totalItems: 2,
      completedItems: 1,
      failedItems: 0,
      unknownItems: 0,
      maxImages: 2,
      estimatedAnlas: 34,
      spentAnlas: 17,
      stopAnlas: 200,
      lastObservedAnlas: 900,
      createdAssetIds: [],
      checkpointCursor: 1,
      createdAt: '2026-11-24T01:00:00.000Z',
      updatedAt: '2026-11-24T01:00:00.000Z',
    };
    bridgeMocks.operationQueue.mockResolvedValue({
      proposals: [pendingProp, approvedProp],
      jobs: [foreignJob],
    });
    useAppStore.setState({
      visualProposals: [pendingProp, approvedProp],
      visualJobs: [foreignJob],
    });

    const batchUi = render(
      <BatchQueueWorkspace projectId={PROJECT_ID} projectPath={PROJECT_PATH} t={t} />,
    );
    // Verify 64-image cap in auth dialog & closure-global-dialog class
    const textareas = batchUi.container.querySelectorAll('textarea');
    fireEvent.change(textareas[0]!, {
      target: { value: Array.from({ length: 10 }, (_, i) => `char${i}`).join('\n') },
    });
    fireEvent.change(textareas[1]!, {
      target: { value: Array.from({ length: 8 }, (_, i) => `pose${i}`).join('\n') },
    });
    fireEvent.click(screen.getByTestId('vs-propose-batch-btn'));
    const authDialog = await screen.findByTestId('vs-batch-auth-dialog');
    expect(authDialog).toHaveClass('closure-global-dialog');
    expect(authDialog.textContent).toContain('64');
    expect(authDialog.textContent).not.toContain('80 张');

    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.atlas.cancel') }));
    fireEvent.click(
      screen.getByRole('tab', { name: new RegExp(t('imageStudio.workbench.batch.tabQueue')) }),
    );
    expect(await screen.findByTestId('vs-approve-proposal-prop-wait-1')).toBeVisible();
    expect(screen.queryByTestId('vs-approve-proposal-prop-already-approved')).toBeNull();
    expect(screen.queryByText(/job-foreign-proj/)).toBeNull();
    batchUi.unmount();

    // 3. PublishBundleWorkspace: matches CoverStudio '/covers/' / 'poster_export' cover AND updates outputDir on projectPath switch
    const compositeCover = makeAsset({
      assetId: 'asset-random-id-99',
      relativePath: 'assets/images/covers/cover-single_focal-1763640000.png',
      originKind: 'poster_export',
    });
    useAppStore.setState({
      currentProject: {
        projectId: PROJECT_ID,
        id: PROJECT_ID,
        name: '墨雨长安',
        path: PROJECT_PATH,
        author: '作者甲',
        createdAt: '2026-11-01',
        updatedAt: '2026-11-24',
      } as never,
      visualAssets: [compositeCover],
    });
    const pubUi = render(
      <PublishBundleWorkspace projectId={PROJECT_ID} projectPath={PROJECT_PATH} t={t} />,
    );
    fireEvent.click(screen.getByTestId('vs-export-preflight-btn'));
    await waitFor(() => expect(bridgeMocks.exportVisualPreflight).toHaveBeenCalledTimes(1));
    expect(bridgeMocks.exportVisualPreflight).toHaveBeenCalledWith(
      expect.objectContaining({
        bindings: expect.objectContaining({
          cover: expect.objectContaining({
            assetId: 'asset-random-id-99',
            relativePath: 'assets/images/covers/cover-single_focal-1763640000.png',
          }),
        }),
      }),
    );

    pubUi.rerender(
      <PublishBundleWorkspace
        projectId="proj-second"
        projectPath="C:/Synthetic-W6/ProjectB"
        t={t}
      />,
    );
    const outInput = pubUi.container.querySelector(
      'input[value*="ProjectB"]',
    ) as HTMLInputElement | null;
    expect(outInput?.value).toBe('C:/Synthetic-W6/ProjectB/exports/visuals');
    pubUi.unmount();
  });
});
