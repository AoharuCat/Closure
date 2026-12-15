import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Konva from 'konva';
import {
  BUILTIN_COVER_PLATFORM_SAFE_AREAS,
  COVER_OPUS_FREE_SPEC,
  type VisualAssetRecord,
  type VisualProductionPlan,
} from '@closure/shared-contracts';
import {
  buildSyntheticPngWithTextChunks,
  embedNovelAiStealthPngAlpha,
} from '@closure/shared-contracts/utils/novelAiStealthPng';
import { ImageStudioEditor } from '../src/features/editor/visualAssets/studio/ImageStudioEditor';
import { useVisualStudioDraftStore } from '../src/features/editor/visualAssets/studio/visualStudioDraftStore';
import {
  BossBlurToggleButton,
  SafeVisualImage,
  resetManualBossBlurActive,
} from '../src/features/editor/visualAssets/studio/SafeVisualImage';
import {
  ClosureSketchMaskCanvas,
  EDGE_SEAM_WARNING_PX,
  hasEdgeSeamRisk,
} from '../src/features/editor/visualAssets/studio/ClosureSketchMaskCanvas';
import { CoverStudioPanel } from '../src/features/editor/visualAssets/studio/CoverStudioPanel';
import {
  VisualDetailPane,
  inspectPngBytesForStudio,
} from '../src/features/editor/visualAssets/studio/VisualDetailPane';
import { VisualCompareSlider } from '../src/features/editor/visualAssets/studio/VisualCompareSlider';
import { BatchQueueWorkspace } from '../src/features/editor/visualAssets/studio/BatchQueueWorkspace';
import { PublishBundleWorkspace } from '../src/features/editor/visualAssets/studio/PublishBundleWorkspace';
import { StyleEvolutionLab } from '../src/features/editor/visualAssets/studio/StyleEvolutionLab';
import { useAppStore } from '../src/shared/store/appStore';
import { translate } from '../src/shared/i18n/useI18n';
import { discardCloseSaveParticipants } from '../src/shared/hooks/closeSaveParticipants';

const t = (key: string, vars?: Record<string, string | number>) => translate('zh-CN', key, vars);
const PROJECT_ID = 'proj-w9b3-visual-studio';
const PROJECT_PATH = 'C:/Synthetic-W9B3/Novel';

function makeSampleDirectorPlan(): VisualProductionPlan {
  return {
    planId: 'plan-1',
    projectId: PROJECT_ID,
    policy: 'auto_propose',
    cadencePreset: 'balanced_webnovel',
    bookStyleKitLocked: true,
    candidates: [
      {
        candidateId: 'cand-sheet-s',
        assetClass: 'character_sheet_multi_view',
        subjectKind: 'character',
        subjectId: 'char-lin',
        subjectLabel: '林晚照',
        characterTier: 'S',
        score: 97,
        decision: 'propose',
        rationaleZh: '主角 S 级设定卡，优先生成定妆三视图作为全书锁脸锚点。',
        evidence: [
          {
            signalKey: 'tier_s_protagonist',
            deltaScore: 97,
            summaryZh: '主角定妆锚点',
            sourceIds: ['char-lin'],
          },
        ],
        dependsOnCandidateIds: [],
        requiresBookStyleKit: true,
        recommendedWidth: 1216,
        recommendedHeight: 832,
        opusZeroAnlasEligible: true,
        estimatedAnlas: 0,
        spoilerGuardChecked: true,
      },
      {
        candidateId: 'cand-cover-a',
        assetClass: 'book_cover',
        subjectKind: 'project',
        subjectId: PROJECT_ID,
        subjectLabel: '长夜孤灯录 · 书封',
        characterTier: 'A',
        score: 94,
        decision: 'propose',
        rationaleZh: '立项概念封（Milestone A），默认 832×1216 Opus 免费窗。',
        evidence: [
          {
            signalKey: 'milestone_a_cover',
            deltaScore: 94,
            summaryZh: '总览信息完备',
            sourceIds: [PROJECT_ID],
          },
        ],
        dependsOnCandidateIds: ['cand-sheet-s'],
        requiresBookStyleKit: true,
        recommendedWidth: COVER_OPUS_FREE_SPEC.width,
        recommendedHeight: COVER_OPUS_FREE_SPEC.height,
        opusZeroAnlasEligible: true,
        estimatedAnlas: 0,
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
    executionOrder: ['cand-sheet-s', 'cand-cover-a'],
    totalEstimatedAnlas: 0,
    opusFreeCandidateCount: 2,
    paidCandidateCount: 0,
    llmTokensConsumed: 0,
    generatedAt: '2026-11-20T12:00:00.000Z',
  };
}

let bridgeMocks: Record<string, ReturnType<typeof vi.fn>>;
let readFileMock: ReturnType<typeof vi.fn>;
const createObjectUrlMock = vi.fn((_blob: Blob) => 'blob:visual-studio-test');
const revokeObjectUrlMock = vi.fn();
const origCreateObjectUrlDesc = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
const origRevokeObjectUrlDesc = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');
Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createObjectUrlMock });
Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeObjectUrlMock });

const SAMPLE_CHAPTER_BODY = '# 第一章 测灵台\n\n青云山雨夜微明，沈砚立于石阶尽头。';

function makeTestVisualAsset(overrides: Partial<VisualAssetRecord>): VisualAssetRecord {
  return {
    assetId: 'asset-sample',
    projectId: PROJECT_ID,
    sha256: 'a'.repeat(64),
    relativePath: 'media/visual/sample.png',
    mimeType: 'image/png',
    byteLength: 10240,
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
    createdAt: '2026-11-20T12:00:00.000Z',
    updatedAt: '2026-11-20T12:00:00.000Z',
    ...overrides,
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
    quadraticCurveTo: noop,
    bezierCurveTo: noop,
    arc: noop,
    arcTo: noop,
    ellipse: noop,
    rect: noop,
    fill: noop,
    stroke: noop,
    clip: noop,
    isPointInPath: () => false,
    setLineDash: noop,
    getLineDash: () => [],
    fillText: noop,
    strokeText: noop,
    measureText: (text: string) => ({ width: text.length * 8 }),
    drawImage: noop,
    createImageData: (w: number, h: number) => ({
      width: w,
      height: h,
      data: new Uint8ClampedArray(w * h * 4),
    }),
    getImageData: (_x: number, _y: number, w: number, h: number) => ({
      width: w,
      height: h,
      data: new Uint8ClampedArray(Math.max(1, w * h * 4)),
    }),
    putImageData: noop,
    createLinearGradient: () => ({ addColorStop: noop }),
    createRadialGradient: () => ({ addColorStop: noop }),
    createPattern: () => null,
  } as unknown as CanvasRenderingContext2D;
}

beforeEach(() => {
  createObjectUrlMock.mockClear();
  revokeObjectUrlMock.mockClear();
  useVisualStudioDraftStore.getState().reset();
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
    this: HTMLCanvasElement,
    contextId: string,
  ) {
    if (contextId === '2d') {
      return createMockCanvas2DContext(this);
    }
    return null;
  } as typeof HTMLCanvasElement.prototype.getContext);
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue(
    'data:image/png;base64,iVBORw0KGgo=',
  );
  const plan = makeSampleDirectorPlan();
  bridgeMocks = {
    assetsList: vi.fn(async () => ({ assets: [] })),
    assetDetail: vi.fn(async () => ({ asset: null, derivationTree: null, backlinks: [] })),
    operationQueue: vi.fn(async () => ({ proposals: [], jobs: [] })),
    operationPropose: vi.fn(async (input: Record<string, unknown>) => ({
      proposalId: 'prop-1',
      ...input,
      opStatus: 'awaiting_author_approval',
      authorActionId: null,
      createdAt: '2026-11-20T12:00:00.000Z',
      updatedAt: '2026-11-20T12:00:00.000Z',
    })),
    operationApproveAndRun: vi.fn(async (input: Record<string, unknown>) => ({
      jobId: 'job-1',
      proposalId: String(input.proposalId ?? 'prop-1'),
      projectId: PROJECT_ID,
      authorActionId: String(input.authorActionId ?? 'act-1'),
      operationKind: 'batch_matrix',
      engine: 'novelai_v5_full',
      opStatus: 'queued',
      totalItems: 4,
      completedItems: 0,
      failedItems: 0,
      unknownItems: 0,
      maxImages: 4,
      estimatedAnlas: 0,
      spentAnlas: 0,
      stopAnlas: Number(input.stopAnlas ?? 200),
      lastObservedAnlas: 1000,
      createdAssetIds: [],
      checkpointCursor: 0,
      createdAt: '2026-11-20T12:00:00.000Z',
      updatedAt: '2026-11-20T12:00:00.000Z',
    })),
    operationResume: vi.fn(async (input: Record<string, unknown>) => ({
      jobId: String(input.jobId ?? 'job-1'),
      proposalId: 'prop-1',
      projectId: PROJECT_ID,
      authorActionId: String(input.authorActionId ?? 'act-resume-1'),
      operationKind: 'batch_matrix',
      engine: 'novelai_v5_full',
      opStatus: 'running',
      totalItems: 4,
      completedItems: 1,
      failedItems: 0,
      unknownItems: 0,
      maxImages: 4,
      estimatedAnlas: 16,
      spentAnlas: 4,
      stopAnlas: Number(input.stopAnlas ?? 200),
      lastObservedAnlas: 996,
      createdAssetIds: ['asset-1'],
      checkpointCursor: 1,
      createdAt: '2026-11-20T12:00:00.000Z',
      updatedAt: '2026-11-20T12:01:00.000Z',
    })),
    assetDelete: vi.fn(async (input: Record<string, unknown>) => ({
      ok: true,
      assetId: String(input.assetId ?? ''),
      deletedAt: '2026-11-20T12:02:00.000Z',
    })),
    assetFavorite: vi.fn(async (input: Record<string, unknown>) => ({
      ok: true,
      assetId: String(input.assetId ?? ''),
      favorite: Boolean(input.favorite),
      updatedAt: '2026-11-20T12:02:00.000Z',
    })),
    assetSaveSpoiler: vi.fn(async (input: Record<string, unknown>) => ({
      ok: true,
      assetId: String(input.assetId ?? ''),
      stageLabel: String(input.stageLabel ?? ''),
      publicDisguiseOnly: Boolean(input.publicDisguiseOnly),
      blurOverride: (input.blurOverride as 'auto' | 'force_blur' | 'force_clear') ?? 'auto',
      updatedAt: '2026-11-20T12:02:00.000Z',
    })),
    stylePackList: vi.fn(async () => ({ projectPacks: [], globalPacks: [], allPacks: [] })),
    stylePackSave: vi.fn(async (input: { pack: unknown }) => ({
      saved: true,
      pack: input.pack,
      storePath: `${PROJECT_PATH}/assets/images/visual-style-packs.json`,
    })),
    compilePrompt: vi.fn(async () => ({
      engine: 'novelai_v5_full',
      novelAi: {
        baseCaption: '1girl, cowboy shot, 0.6::artist:ask_(askzy) ::, Text: "长夜孤灯"',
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
        textOverlayGuardActive: true,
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
      droppedSlop: [{ token: '8k_uhd', replacementHint: 'absurdres' }],
      diagnostics: [],
      opusCost: { opusZeroAnlas: true, totalPixels: 832 * 1216, estimatedAnlas: 0, reasons: [] },
      effortMediumLocked: false,
      crefRecommendation: null,
    })),
    dictionarySearch: vi.fn(async () => ({
      tags: [
        {
          tag: 'hanfu',
          tagNorm: 'hanfu',
          tagSpace: 'hanfu',
          zhPrimary: '汉服',
          zhAliases: ['古风长袍'],
          category: 'clothing',
          tier: 'danbooru_dso',
          postCount: 42000,
          rail: 'general',
          isV5Control: false,
          preserveParens: false,
          source: 'builtin',
          sourcePack: 'dso',
        },
      ],
      recipes: [],
      guides: [],
    })),
    directorGetPlan: vi.fn(async () => ({
      projectId: PROJECT_ID,
      policy: 'auto_propose',
      cadencePreset: 'balanced_webnovel',
      plan,
    })),
    directorAssess: vi.fn(async () => plan),
    directorSetPolicy: vi.fn(async (input: { policy: string }) => ({
      projectId: PROJECT_ID,
      policy: input.policy,
    })),
    directorSetCadence: vi.fn(async (input: { cadencePreset: string }) => ({
      projectId: PROJECT_ID,
      cadencePreset: input.cadencePreset,
    })),
    coverProposeSchemes: vi.fn(async () => []),
    coverRenderComposite: vi.fn(async () => ({
      ok: true,
      outputPath: `${PROJECT_PATH}/assets/images/cover-composite.png`,
      relativePath: 'assets/images/cover-composite.png',
      assetId: 'asset-cover-composite',
      width: 832,
      height: 1216,
      coverSpec: plan.candidates[1].coverSpec,
      titleText: '长夜孤灯录',
      authorText: '作者署名',
      subtitleText: '第一卷',
      backgroundAssetId: null,
      renderedAt: '2026-11-20T12:00:00.000Z',
    })),
    exportVisualPreflight: vi.fn(async () => ({
      checkedAtMs: 1763640000000,
      readyToExport: true,
      hasCover: true,
      coverDimensions: { width: 832, height: 1216 },
      volumeCoverCoverage: { covered: 1, total: 1 },
      chapterIllustrationCount: 2,
      sceneIllustrationCount: 3,
      characterGalleryCount: 4,
      atlasInsertCount: 1,
      redactedHiddenCount: 1,
      estimatedMediaBytes: 2048000,
      issues: [],
    })),
    exportVisualBundle: vi.fn(async () => ({
      ok: true,
      format: 'epub3',
      mimeType: 'application/epub+zip',
      suggestedFileName: '长夜孤灯录.epub',
      preflight: {
        checkedAtMs: 1763640000000,
        readyToExport: true,
        hasCover: true,
        coverDimensions: { width: 832, height: 1216 },
        volumeCoverCoverage: { covered: 1, total: 1 },
        chapterIllustrationCount: 2,
        sceneIllustrationCount: 3,
        characterGalleryCount: 4,
        atlasInsertCount: 1,
        redactedHiddenCount: 1,
        estimatedMediaBytes: 2048000,
        issues: [],
      },
      visualBundle: {
        options: {
          includeCover: true,
          includeVolumeCovers: true,
          includeChapterIllustrations: true,
          includeSceneIllustrations: true,
          includeCharacterGallery: false,
          includeAtlasInserts: false,
          publicOnlyRedaction: true,
          wipePrivatePromptMetadata: true,
          maxImageLongEdgePx: 1600,
          markdownImageMode: 'bundle_zip_with_images',
        },
        cover: null,
        volumeCovers: [],
        chapterIllustrations: [],
        characterGallery: [],
        atlasInserts: [],
        preflight: {
          checkedAtMs: 1763640000000,
          readyToExport: true,
          hasCover: true,
          coverDimensions: { width: 832, height: 1216 },
          volumeCoverCoverage: { covered: 1, total: 1 },
          chapterIllustrationCount: 2,
          sceneIllustrationCount: 3,
          characterGalleryCount: 4,
          atlasInsertCount: 1,
          redactedHiddenCount: 1,
          estimatedMediaBytes: 2048000,
          issues: [],
        },
      },
      embeddedAssetCount: 5,
      buffer: new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]),
    })),
    publishRun: vi.fn(async () => ({
      jobId: 'pub-1',
      projectId: PROJECT_ID,
      artifacts: [
        { sourceAssetId: 'cover-asset', outputPath: `${PROJECT_PATH}/exports/visuals/cover.png` },
      ],
      detachedCount: 1,
      hardlinkedCount: 1,
    })),
    publishExportPoster: vi.fn(async () => ({
      packId: 'poster-1',
      projectId: PROJECT_ID,
      bookTitle: '长夜孤灯录',
      spec: {
        posterKind: 'character_graph',
        format: 'png',
        width: 1920,
        height: 1080,
        includeAvatars: true,
        includeFactionEmblems: true,
        includeDualTrackLegend: false,
        metadataPolicy: 'wipe_all_for_public_release',
        publicOnlyRedaction: true,
      },
      avatarSlots: [],
      redactedSecretCount: 2,
      generatedAt: '2026-11-20T12:00:00.000Z',
    })),
    stylePackExportVpack: vi.fn(
      async (input: { format?: string; packName?: string; cards?: unknown[] }) => {
        if (input.format === 'xlsx') {
          return {
            format: 'xlsx',
            bytesBase64: Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x01, 0x02]).toString('base64'),
            byteLength: 6,
          };
        }
        return {
          format: 'promptcard_json',
          jsonText: JSON.stringify({
            packName: input.packName ?? 'test',
            cards: input.cards ?? [],
          }),
        };
      },
    ),
  };

  readFileMock = vi.fn(async (filePath: string) => {
    if (filePath.replace(/\\/g, '/').endsWith('chapters/ch-1.md')) {
      return SAMPLE_CHAPTER_BODY;
    }
    return null;
  });

  window.closureDesktop = {
    visualStudio: bridgeMocks,
    fs: { readFile: readFileMock },
    imageStudio: {
      request: vi.fn(async (input: { action: string; documentId?: string }) => ({
        ok: true,
        data: null,
        view: {
          binding: {
            closureProjectId: PROJECT_ID,
            hostSessionId: 'native-host',
            documentId: input.documentId ?? 'doc-1',
          },
          revision: 1,
          projectRevision: 1,
          workbench: { version: 2, activeTabId: 'tab-1', tabs: [] },
          media: [],
          uses: [],
        },
      })),
    },
  } as unknown as typeof window.closureDesktop;

  resetManualBossBlurActive();
  useAppStore.setState({
    currentProject: {
      projectId: PROJECT_ID,
      path: PROJECT_PATH,
      name: '长夜孤灯录',
      type: 'novel',
      coverImage: `${PROJECT_PATH}/assets/images/book-cover-main.png`,
      genre: '玄幻仙侠',
    },
  });
  useAppStore.setState({
    resolvedLocale: 'zh-CN',
    modelConfig: undefined as unknown as ReturnType<typeof useAppStore.getState>['modelConfig'],
    visualActiveStudioTab: 'composer',
    visualSafeBlurShieldEnabled: false,
    visualDirectorPlan: null,
    visualCompiledResult: null,
    visualProposals: [],
    visualJobs: [],
    visualAssets: [],
    novelChapters: [
      {
        id: 'ch-1',
        title: '第一章 测灵台',
        sortOrder: 0,
        status: 'final',
        sections: [{ id: 'ch-1-sec-1', sortOrder: 0, contentFile: 'chapters/ch-1.md' }],
      },
    ],
    openFiles: [],
    creativeFields: {
      asset_cards: [
        {
          id: 'char-protag',
          type: 'character',
          name: '沈砚',
          tier: 'core',
          characterTier: 'S',
          evolutionStages: [
            { stageId: 'stage-early', label: '外门杂役期', status: 'active', visibility: 'public' },
            {
              stageId: 'stage-awake',
              label: '剑骨觉醒期',
              status: 'planned',
              visibility: 'public',
            },
          ],
        },
        {
          id: 'char-disguiser',
          type: 'character',
          name: '谢无涯',
          tier: 'core',
          characterTier: 'S',
          masqueradeIdentities: [
            {
              personaId: 'mask-qingshuang',
              codename: '青云清流大师兄',
              plannedRevealEpisodeRef: 'ep-12',
            },
          ],
        },
        {
          id: 'loc-xuanbing',
          type: 'location',
          name: '玄冰秘境',
          tier: 'micro',
        },
      ],
      outline: {
        phases: [
          {
            id: 'phase-1',
            title: '卷一 · 青云外宗',
            map_location_refs: ['loc-xuanbing'],
            protagonist_tier_identity: '外门杂役',
          },
        ],
      },
      scene_graph: {
        nodes: [
          {
            id: 'sc-1',
            episodeId: 'ep-1',
            title: '测灵台退婚',
            assetRefs: ['char-protag', 'loc-xuanbing'],
          },
          {
            id: 'sc-2',
            episodeId: 'ep-2',
            title: '寒潭淬脉',
            assetRefs: ['char-protag', 'char-disguiser', 'loc-xuanbing'],
          },
          {
            id: 'sc-3',
            episodeId: 'ep-3',
            title: '生死台三剑',
            assetRefs: ['char-protag', 'loc-xuanbing'],
          },
        ],
      },
    },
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

describe('Wave 9B.3 Native Fluent v9 Visual Studio Workbench', () => {
  it('renders 0 <iframe> elements and switches cleanly across all 5 submodes with 0 nested PanelShell', async () => {
    const ui = render(<ImageStudioEditor />);
    expect(ui.container.querySelectorAll('iframe')).toHaveLength(0);
    expect(ui.container.querySelectorAll('.closure-panel .closure-panel')).toHaveLength(0);

    // Submode 1: Compose & Generate (default unified single-screen workbench)
    expect(screen.getByTestId('vs-compose-workspace')).toBeVisible();
    expect(screen.getByTestId('vs-image-tabs-bar')).toBeVisible();
    expect(screen.getByTestId('vs-prompt-cabin-tabs')).toBeVisible();
    expect(screen.getByTestId('vs-tag-block-editor')).toBeVisible();

    // Open Dictionary & 5x5 spatial grid from Prompt tab utility controls
    fireEvent.click(screen.getByTestId('vs-dict-toggle-btn'));
    expect(screen.getByTestId('vs-dict-virtual-list')).toBeVisible();
    fireEvent.click(screen.getByTestId('vs-spatial-grid-toggle'));
    expect(screen.getByTestId('vs-spatial-grid-panel')).toBeVisible();

    // Switch to Params tab -> set in-image text guard (redundant green badge removed) -> assemble & verify via GenerationBar menu
    fireEvent.click(screen.getByTestId('vs-cabin-tab-params'));
    fireEvent.change(screen.getByTestId('vs-text-overlay-input'), {
      target: { value: '长夜孤灯' },
    });
    expect(screen.queryByTestId('vs-text-guard-badge')).toBeNull();
    fireEvent.click(screen.getByTestId('vs-compose-generate-menu-trigger'));
    fireEvent.click(await screen.findByTestId('vs-assemble-prompt-btn'));
    await waitFor(() => expect(bridgeMocks.compilePrompt).toHaveBeenCalledTimes(1));
    const compiledPreview = await screen.findByTestId('vs-compiled-preview');
    expect(compiledPreview.textContent).not.toContain(
      t('imageStudio.workbench.compose.verifiedBadge'),
    );

    // Submode 2: Visual Director Board & Cover Studio Panel
    fireEvent.click(screen.getByRole('tab', { name: t('imageStudio.workbench.submode.director') }));
    expect(screen.getByTestId('visual-director-board')).toBeVisible();
    expect(screen.getByTestId('cover-studio-panel')).toBeVisible();
    expect(ui.container.querySelectorAll('iframe')).toHaveLength(0);
    expect(ui.container.querySelectorAll('.closure-panel .closure-panel')).toHaveLength(0);

    // Submode 3: Style Evolution Lab
    fireEvent.click(
      screen.getByRole('tab', { name: t('imageStudio.workbench.submode.evolution') }),
    );
    expect(screen.getByTestId('vs-style-evolution-lab')).toBeVisible();
    expect(screen.getByTestId('vs-split-beta-svg')).toBeVisible();

    // Submode 4: Batch Queue & Candidate Pool + explicit authorization dialog with stopAnlas
    fireEvent.click(screen.getByRole('tab', { name: t('imageStudio.workbench.submode.batch') }));
    expect(screen.getByTestId('vs-batch-queue-workspace')).toBeVisible();
    expect(screen.getByTestId('vs-batch-combo-count').textContent).toContain('4');
    fireEvent.click(screen.getByTestId('vs-propose-batch-btn'));
    expect(await screen.findByTestId('vs-batch-auth-dialog')).toBeVisible();
    fireEvent.change(screen.getByTestId('vs-auth-stop-anlas-input'), { target: { value: '350' } });
    fireEvent.click(screen.getByTestId('vs-auth-confirm-btn'));
    await waitFor(() =>
      expect(bridgeMocks.operationApproveAndRun).toHaveBeenCalledWith(
        expect.objectContaining({ stopAnlas: 350, authorActionId: expect.any(String) }),
      ),
    );

    // Submode 5: Publish & Derivative Bundler (passes real project cover bindings to preflight & high-contrast pass pill)
    fireEvent.click(
      await screen.findByRole('tab', { name: t('imageStudio.workbench.submode.publish') }),
    );
    expect(screen.getByTestId('vs-publish-bundle-workspace')).toBeVisible();
    expect(useAppStore.getState().visualActiveStudioTab).toBe('publish');
    fireEvent.click(screen.getByTestId('vs-export-preflight-btn'));
    await waitFor(() => expect(bridgeMocks.exportVisualPreflight).toHaveBeenCalledTimes(1));
    expect(bridgeMocks.exportVisualPreflight).toHaveBeenCalledWith(
      expect.objectContaining({
        bindings: expect.objectContaining({
          cover: expect.objectContaining({ relativePath: 'assets/images/book-cover-main.png' }),
        }),
      }),
    );
    await screen.findByTestId('vs-export-preflight-report');
    expect(screen.getByTestId('vs-preflight-status-badge')).toHaveClass('vs-pill--pass');
    fireEvent.click(screen.getByTestId('vs-export-epub-btn'));
    await waitFor(() => expect(bridgeMocks.exportVisualBundle).toHaveBeenCalledTimes(1));

    expect(ui.container.querySelectorAll('iframe')).toHaveLength(0);
  });

  it('syncs bidirectionally with visualActiveStudioTab and lands Cover Studio deep-links directly on CoverStudioPanel', async () => {
    const scrollSpy = vi.spyOn(HTMLElement.prototype, 'scrollIntoView');
    useAppStore.setState({ visualActiveStudioTab: 'cover' });

    render(<ImageStudioEditor />);
    expect(screen.getByTestId('visual-director-board')).toBeVisible();
    expect(screen.getByTestId('cover-studio-panel')).toBeVisible();
    await waitFor(() => expect(scrollSpy).toHaveBeenCalled());

    // Clicking submode tab updates store visualActiveStudioTab bidirectionally
    fireEvent.click(
      screen.getByRole('tab', { name: t('imageStudio.workbench.submode.evolution') }),
    );
    expect(screen.getByTestId('vs-style-evolution-lab')).toBeVisible();
    expect(useAppStore.getState().visualActiveStudioTab).toBe('style_explore');

    // External store jump to publish switches internal tab immediately
    useAppStore.getState().setVisualActiveStudioTab('publish');
    expect(await screen.findByTestId('vs-publish-bundle-workspace')).toBeVisible();
  });

  it('VisualDirectorBoard reads characterTier + evolutionStages + masqueradeIdentities + volumes and enqueues draft without silent spend', async () => {
    render(<ImageStudioEditor />);
    fireEvent.click(screen.getByRole('tab', { name: t('imageStudio.workbench.submode.director') }));
    await waitFor(() => expect(screen.getByTestId('vs-director-assess-btn')).toBeEnabled());
    fireEvent.click(screen.getByTestId('vs-director-assess-btn'));

    await waitFor(() => expect(bridgeMocks.directorAssess).toHaveBeenCalledTimes(1));
    const assessPayload = bridgeMocks.directorAssess.mock.calls[0][0] as {
      characters: Array<{
        cardId: string;
        tier?: string;
        evolutionStages?: unknown[];
        masqueradeIdentities?: unknown[];
      }>;
      volumes?: Array<{ volumeId: string }>;
      locations: Array<{ cardId: string; sceneCount: number }>;
    };
    expect(assessPayload.characters).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          cardId: 'char-protag',
          tier: 'S',
          evolutionStages: expect.arrayContaining([
            expect.objectContaining({ stageId: 'stage-early', activeAtCurrentOrdinal: true }),
          ]),
        }),
        expect.objectContaining({
          cardId: 'char-disguiser',
          tier: 'S',
          masqueradeIdentities: expect.arrayContaining([
            expect.objectContaining({ personaId: 'mask-qingshuang' }),
          ]),
        }),
      ]),
    );
    expect(assessPayload.volumes?.[0]?.volumeId).toBe('phase-1');
    expect(assessPayload.locations[0]).toMatchObject({ cardId: 'loc-xuanbing', sceneCount: 3 });

    const dag = await screen.findByTestId('vs-director-dag');
    expect(within(dag).getByText('林晚照')).toBeVisible();
    expect(within(dag).getByText('长夜孤灯录 · 书封')).toBeVisible();

    const cards = screen.getByTestId('vs-director-cards');
    expect(within(cards).getByText('林晚照')).toBeVisible();
    expect(within(cards).getByText('长夜孤灯录 · 书封')).toBeVisible();

    // Filter Tier S (Core Protagonist) only — de-jargonized label, no raw "Tier S"
    expect(screen.queryByRole('button', { name: 'Tier S' })).toBeNull();
    fireEvent.click(
      screen.getByRole('button', { name: t('imageStudio.workbench.director.tier.S') }),
    );
    expect(within(cards).getByText('林晚照')).toBeVisible();
    expect(within(cards).queryByText('长夜孤灯录 · 书封')).not.toBeInTheDocument();

    // Enqueue draft (must call operationPropose, NEVER operationApproveAndRun)
    fireEvent.click(screen.getByTestId('vs-enqueue-draft-cand-sheet-s'));
    await waitFor(() => expect(bridgeMocks.operationPropose).toHaveBeenCalledTimes(1));
    expect(bridgeMocks.operationApproveAndRun).not.toHaveBeenCalled();
  });

  it('CoverStudioPanel renders platform 100px safe-area thumbnails (including 9:16) and destroys Konva.Stage cleanly on unmount', () => {
    const destroySpy = vi.spyOn(Konva.Stage.prototype, 'destroy');
    const ui = render(<CoverStudioPanel projectId={PROJECT_ID} t={t} />);

    expect(screen.queryByTestId('vs-cover-opus-badge')).toBeNull();
    expect(screen.getByTestId('vs-cover-size-pill').textContent).toContain('832×1216');
    const thumbs = ui.container.querySelectorAll('[data-cover-thumb-platform]');
    expect(thumbs).toHaveLength(BUILTIN_COVER_PLATFORM_SAFE_AREAS.length);
    thumbs.forEach((el, idx) => {
      expect(el.getAttribute('data-thumbnail-check-px')).toBe('100');
      const spec = BUILTIN_COVER_PLATFORM_SAFE_AREAS[idx];
      const titleZone = el.querySelector(
        `[data-cover-thumb-title-zone="${spec.platform}"]`,
      ) as HTMLElement | null;
      expect(titleZone).not.toBeNull();
      expect(titleZone!.style.left).toBe(`${Math.round(spec.titleSafeZone.leftRatio * 100)}%`);
      expect(titleZone!.style.right).toBe(`${Math.round(spec.titleSafeZone.rightRatio * 100)}%`);
      expect(titleZone!.querySelector('.vs-cover-thumb-title')?.textContent).toBe('长夜孤灯录');
    });

    ui.unmount();
    expect(destroySpy).toHaveBeenCalled();
  });

  it('ClosureSketchMaskCanvas destroys Konva.Stage on unmount and flags EDGE=32px seam risk', () => {
    const destroySpy = vi.spyOn(Konva.Stage.prototype, 'destroy');
    const onExportMask = vi.fn();

    expect(
      hasEdgeSeamRisk(
        [
          {
            id: 's1',
            layer: 'mask',
            tool: 'mask',
            points: [[10, 10, 0.5]],
            size: 20,
            colorTokenVar: '--visual-mask-stroke',
          },
        ],
        512,
        384,
        EDGE_SEAM_WARNING_PX,
      ),
    ).toBe(true);

    const ui = render(
      <ClosureSketchMaskCanvas
        initialMaskStrokes={[
          {
            id: 'edge-stroke',
            layer: 'mask',
            tool: 'mask',
            points: [
              [8, 12, 0.5],
              [16, 20, 0.5],
            ],
            size: 24,
            colorTokenVar: '--visual-mask-stroke',
          },
        ]}
        onExportMask={onExportMask}
        t={t}
      />,
    );

    expect(screen.getByTestId('vs-seam-risk-warning')).toBeVisible();
    fireEvent.click(screen.getByTestId('vs-export-mask-btn'));
    expect(onExportMask).toHaveBeenCalledWith(
      expect.objectContaining({
        seamRisk: true,
        base64Png: expect.stringContaining('data:image/png;base64,'),
      }),
    );

    ui.unmount();
    expect(destroySpy).toHaveBeenCalled();
  });

  it('VisualDetailPane parses NovelAI PNG text chunks and Stealth PNG Alpha-LSB metadata losslessly', async () => {
    // 1. Verify Stealth PNG Alpha-LSB pure extraction helper
    const width = 64;
    const height = 64;
    const rgba = new Uint8Array(width * height * 4).fill(255);
    const stealthPayload = JSON.stringify({
      prompt: '1girl, hanfu, lantern light',
      uc: 'lowres, bad hands',
      steps: 28,
      scale: 5.5,
      seed: 123456,
    });
    const embeddedRgba = embedNovelAiStealthPngAlpha(
      rgba,
      width,
      height,
      stealthPayload,
      'stealth_pnginfo',
    );
    const stealthParsed = inspectPngBytesForStudio(new Uint8Array(), 'stealth.png', {
      rgba: embeddedRgba,
      width,
      height,
    });
    expect(stealthParsed.stealth.found).toBe(true);
    expect(stealthParsed.normalized?.prompt).toBe('1girl, hanfu, lantern light');
    expect(stealthParsed.normalized?.seed).toBe(123456);

    // 2. Verify VisualDetailPane interactive PNG file drop/inspect & restore callback
    const syntheticPng = buildSyntheticPngWithTextChunks(832, 1216, [
      { kind: 'tEXt', keyword: 'Software', text: 'NovelAI' },
      {
        kind: 'tEXt',
        keyword: 'Comment',
        text: JSON.stringify({
          prompt: '1girl, song dynasty hanfu, silver moonlight',
          uc: 'kimono, obi',
          steps: 28,
          scale: 5.2,
          seed: 778899,
        }),
      },
    ]);
    const file = new File([syntheticPng], 'novelai-sample.png', { type: 'image/png' });
    Object.defineProperty(file, 'arrayBuffer', { value: async () => syntheticPng.buffer });

    const onRestore = vi.fn();
    render(
      <VisualDetailPane
        open
        onClose={vi.fn()}
        projectPath={PROJECT_PATH}
        asset={null}
        initialTab="stealth"
        onRestoreMetadataToComposer={onRestore}
        t={t}
      />,
    );

    fireEvent.change(screen.getByTestId('vs-stealth-file-input'), { target: { files: [file] } });
    await screen.findByTestId('vs-stealth-result');
    expect(screen.getByText(/song dynasty hanfu/)).toBeVisible();
    fireEvent.click(screen.getByTestId('vs-stealth-restore-btn'));
    expect(onRestore).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: '1girl, song dynasty hanfu, silver moonlight',
        seed: 778899,
      }),
    );
  });

  it('SafeVisualImage shows general SFW art directly by default, masks adult_only/force_blur/boss-key with zero <img src> leak, and supports unveil/re-shield', () => {
    useAppStore.setState({ visualSafeBlurShieldEnabled: true });

    // 1. General-rail SFW image renders directly by default (even when visualSafeBlurShieldEnabled=true)
    const sfwUi = render(
      <>
        <BossBlurToggleButton t={t} />
        <SafeVisualImage
          src="closure-media://local/sfw-cover.png"
          alt="普通书封"
          rail="general"
          scopeKey="scope-sfw"
          t={t}
          testId="safe-img-sfw"
        />
      </>,
    );
    expect(screen.getByTestId('safe-img-sfw')).toHaveAttribute(
      'data-safe-visual-shield',
      'revealed',
    );
    expect(sfwUi.container.querySelector('img')).toHaveAttribute(
      'src',
      'closure-media://local/sfw-cover.png',
    );

    // Manual Boss Key masks even general SFW image with zero <img src> leak
    fireEvent.click(screen.getByTestId('vs-boss-blur-toggle'));
    expect(screen.getByTestId('safe-img-sfw')).toHaveAttribute(
      'data-safe-visual-shield',
      'blurred',
    );
    expect(sfwUi.container.querySelector('img')).toBeNull();
    expect(sfwUi.container.innerHTML).not.toContain('sfw-cover.png');
    fireEvent.click(screen.getByTestId('vs-boss-blur-toggle'));
    sfwUi.unmount();

    // 2. adult_only rail with shield active masks with zero <img src> leak and supports single-image unveil/re-shield
    const ui = render(
      <SafeVisualImage
        src="closure-media://local/secret-character.png"
        alt="林晚照"
        rail="adult_only"
        scopeKey="scope-1"
        t={t}
        testId="safe-img-test"
      />,
    );

    expect(ui.container.querySelector('img')).toBeNull();
    expect(ui.container.innerHTML).not.toContain('secret-character.png');
    expect(screen.getByTestId('safe-img-test')).toHaveAttribute(
      'data-safe-visual-shield',
      'blurred',
    );

    // Explicit click unveils single image
    fireEvent.click(
      screen.getByRole('button', { name: t('imageStudio.workbench.bossBlur.revealOnce') }),
    );
    const img = ui.container.querySelector('img');
    expect(img).not.toBeNull();
    expect(img).toHaveAttribute('src', 'closure-media://local/secret-character.png');

    // Re-shield removes <img src> again
    fireEvent.click(
      screen.getByRole('button', { name: t('imageStudio.workbench.bossBlur.hideAgain') }),
    );
    expect(ui.container.querySelector('img')).toBeNull();
    expect(ui.container.innerHTML).not.toContain('secret-character.png');

    // 3. blurOverride="force_blur" always masks even on general rail
    ui.rerender(
      <SafeVisualImage
        src="closure-media://local/forced-blur.png"
        alt="强制遮蔽"
        rail="general"
        blurOverride="force_blur"
        scopeKey="scope-forced"
        t={t}
        testId="safe-img-test"
      />,
    );
    expect(ui.container.querySelector('img')).toBeNull();
    expect(ui.container.innerHTML).not.toContain('forced-blur.png');
  });

  it('VisualCompareSlider adjusts curtain split via keyboard and switches all 3 backdrops', () => {
    useAppStore.setState({ visualSafeBlurShieldEnabled: false });
    const ui = render(
      <VisualCompareSlider
        beforeSrc="closure-media://local/a.png"
        afterSrc="closure-media://local/b.png"
        t={t}
      />,
    );

    const slider = screen.getByRole('slider');
    expect(slider).toHaveAttribute('aria-valuenow', '50');
    fireEvent.keyDown(slider, { key: 'ArrowRight' });
    expect(slider).toHaveAttribute('aria-valuenow', '55');

    fireEvent.click(
      screen.getByRole('button', { name: t('imageStudio.workbench.compare.backdropDark') }),
    );
    expect(ui.container.querySelector('[data-backdrop="dark"]')).not.toBeNull();
  });

  it('[Major #3] VisualDetailPane resets blurOverride immediately on asset switch with 0 <img> leak on first render frame', async () => {
    const normalAsset = makeTestVisualAsset({
      assetId: 'asset-normal-clear',
      relativePath: 'media/visual/normal-cover.png',
      rail: 'general',
      blurOverride: 'force_clear',
    });
    const privateAsset = makeTestVisualAsset({
      assetId: 'asset-private-blur',
      relativePath: 'media/visual/secret-private-cg.png',
      rail: 'general',
      blurOverride: 'force_blur',
    });
    const privateAsset2 = makeTestVisualAsset({
      assetId: 'asset-private-blur-2',
      relativePath: 'media/visual/secret-private-cg-2.png',
      rail: 'general',
      blurOverride: 'force_blur',
    });

    const ui = render(
      <VisualDetailPane
        open
        onClose={vi.fn()}
        projectPath={PROJECT_PATH}
        asset={normalAsset}
        t={t}
      />,
    );

    // Normal force_clear image mounts <img>
    const initialImg = ui.container.querySelector('img');
    expect(initialImg).not.toBeNull();
    expect(initialImg?.getAttribute('src')).toContain('normal-cover.png');

    // Mutate spoiler tab draft fields on normalAsset so we verify they reset on switch
    fireEvent.click(
      screen.getByRole('tab', { name: t('imageStudio.workbench.detail.tabSpoiler') }),
    );
    fireEvent.change(
      screen.getByPlaceholderText(t('imageStudio.workbench.detail.spoilerStagePlaceholder')),
      { target: { value: '后期觉醒态' } },
    );
    fireEvent.click(
      screen.getByRole('checkbox', { name: t('imageStudio.workbench.detail.spoilerPublicMask') }),
    );
    fireEvent.click(
      screen.getByRole('button', { name: t('imageStudio.workbench.detail.saveAnnotation') }),
    );
    await waitFor(() =>
      expect(screen.getByRole('status')).toHaveTextContent(
        t('imageStudio.workbench.detail.saveAnnotation'),
      ),
    );
    fireEvent.click(
      screen.getByRole('tab', { name: t('imageStudio.workbench.detail.tabOverview') }),
    );

    // Spy on document.createElement('img') to prove ZERO <img> nodes are created even on first render frame before useEffect
    const createdImgElements: HTMLElement[] = [];
    const origCreateElement = document.createElement.bind(document);
    const createElementSpy = vi.spyOn(document, 'createElement').mockImplementation(((
      tagName: string,
      options?: ElementCreationOptions,
    ) => {
      const el = origCreateElement(tagName, options);
      if (tagName.toLowerCase() === 'img') {
        createdImgElements.push(el);
      }
      return el;
    }) as typeof document.createElement);

    ui.rerender(
      <VisualDetailPane
        open
        onClose={vi.fn()}
        projectPath={PROJECT_PATH}
        asset={privateAsset}
        t={t}
      />,
    );

    expect(createdImgElements).toHaveLength(0);
    expect(ui.container.querySelectorAll('img')).toHaveLength(0);
    expect(ui.container.innerHTML).not.toContain('secret-private-cg.png');
    expect(screen.getByTestId('vs-detail-safe-image')).toHaveAttribute(
      'data-safe-visual-shield',
      'blurred',
    );

    // Verify spoiler tab state reset cleanly for the new asset
    fireEvent.click(
      screen.getByRole('tab', { name: t('imageStudio.workbench.detail.tabSpoiler') }),
    );
    expect(
      screen.getByPlaceholderText(t('imageStudio.workbench.detail.spoilerStagePlaceholder')),
    ).toHaveValue('');
    expect(
      screen.getByRole('checkbox', { name: t('imageStudio.workbench.detail.spoilerPublicMask') }),
    ).not.toBeChecked();
    expect(screen.queryByRole('status')).toBeNull();
    fireEvent.click(
      screen.getByRole('tab', { name: t('imageStudio.workbench.detail.tabOverview') }),
    );

    // Unveil privateAsset once, then switch to privateAsset2: must NEVER leak privateAsset2 <img> on first frame
    createElementSpy.mockRestore();
    fireEvent.click(
      screen.getByRole('button', { name: t('imageStudio.workbench.bossBlur.revealOnce') }),
    );
    expect(ui.container.querySelector('img')?.getAttribute('src')).toContain(
      'secret-private-cg.png',
    );

    const createdSecondSwitch: HTMLElement[] = [];
    vi.spyOn(document, 'createElement').mockImplementation(((
      tagName: string,
      options?: ElementCreationOptions,
    ) => {
      const el = origCreateElement(tagName, options);
      if (tagName.toLowerCase() === 'img') {
        createdSecondSwitch.push(el);
      }
      return el;
    }) as typeof document.createElement);

    ui.rerender(
      <VisualDetailPane
        open
        onClose={vi.fn()}
        projectPath={PROJECT_PATH}
        asset={privateAsset2}
        t={t}
      />,
    );

    expect(createdSecondSwitch).toHaveLength(0);
    expect(ui.container.querySelectorAll('img')).toHaveLength(0);
    expect(ui.container.innerHTML).not.toContain('secret-private-cg-2.png');
    expect(screen.getByTestId('vs-detail-safe-image')).toHaveAttribute(
      'data-safe-visual-shield',
      'blurred',
    );
  });

  it('[Major #2 UI] BatchQueueWorkspace reports error/warning on !res.ok, failed, unknown, and stopped_by_anlas_limit without fake green success', async () => {
    const runAuthFlow = async () => {
      fireEvent.click(
        await screen.findByRole('tab', { name: t('imageStudio.workbench.batch.tabMatrix') }),
      );
      fireEvent.click(screen.getByTestId('vs-propose-batch-btn'));
      expect(await screen.findByTestId('vs-batch-auth-dialog')).toBeVisible();
      fireEvent.click(screen.getByTestId('vs-auth-confirm-btn'));
    };

    render(<BatchQueueWorkspace projectId={PROJECT_ID} projectPath={PROJECT_PATH} t={t} />);

    // 1. Bridge rejection (!res.ok) -> intent="error"
    bridgeMocks.operationApproveAndRun.mockRejectedValueOnce(
      new Error('VISUAL_EXECUTOR_NOT_CONFIGURED'),
    );
    await runAuthFlow();
    await waitFor(() => {
      const banner = screen.getByTestId('vs-batch-status-notice');
      expect(banner).toHaveAttribute('data-status-intent', 'error');
      expect(banner.textContent).toContain('VISUAL_EXECUTOR_NOT_CONFIGURED');
    });

    // 2. opStatus === 'failed' -> intent="error"
    bridgeMocks.operationApproveAndRun.mockResolvedValueOnce({
      jobId: 'job-failed',
      proposalId: 'prop-1',
      projectId: PROJECT_ID,
      authorActionId: 'act-1',
      operationKind: 'batch_matrix',
      engine: 'novelai_v5_full',
      opStatus: 'failed',
      totalItems: 4,
      completedItems: 0,
      failedItems: 4,
      unknownItems: 0,
      maxImages: 4,
      estimatedAnlas: 0,
      spentAnlas: 0,
      stopAnlas: 200,
      lastObservedAnlas: 1000,
      createdAssetIds: [],
      checkpointCursor: 4,
      errorCode: 'PROVIDER_KEY_MISSING',
      errorMessage: '未配置生图供应商密钥',
      createdAt: '2026-11-20T12:00:00.000Z',
      updatedAt: '2026-11-20T12:00:00.000Z',
    });
    await runAuthFlow();
    await waitFor(() => {
      const banner = screen.getByTestId('vs-batch-status-notice');
      expect(banner).toHaveAttribute('data-status-intent', 'error');
      expect(banner.textContent).toContain('未配置生图供应商密钥');
    });

    // 3. opStatus === 'unknown' -> intent="warning"
    bridgeMocks.operationApproveAndRun.mockResolvedValueOnce({
      jobId: 'job-unknown',
      proposalId: 'prop-1',
      projectId: PROJECT_ID,
      authorActionId: 'act-1',
      operationKind: 'batch_matrix',
      engine: 'novelai_v5_full',
      opStatus: 'unknown',
      totalItems: 4,
      completedItems: 1,
      failedItems: 0,
      unknownItems: 1,
      maxImages: 4,
      estimatedAnlas: 0,
      spentAnlas: 0,
      stopAnlas: 200,
      lastObservedAnlas: 1000,
      createdAssetIds: ['a-1'],
      checkpointCursor: 1,
      errorCode: 'REMOTE_OUTCOME_UNKNOWN_NO_AUTO_RETRY',
      errorMessage: '远端超时',
      createdAt: '2026-11-20T12:00:00.000Z',
      updatedAt: '2026-11-20T12:00:00.000Z',
    });
    await runAuthFlow();
    await waitFor(() => {
      const banner = screen.getByTestId('vs-batch-status-notice');
      expect(banner).toHaveAttribute('data-status-intent', 'warning');
      expect(banner.textContent).toContain('REMOTE_OUTCOME_UNKNOWN_NO_AUTO_RETRY');
    });

    // 4. opStatus === 'stopped_by_anlas_limit' -> intent="warning"
    bridgeMocks.operationApproveAndRun.mockResolvedValueOnce({
      jobId: 'job-breaker',
      proposalId: 'prop-1',
      projectId: PROJECT_ID,
      authorActionId: 'act-1',
      operationKind: 'batch_matrix',
      engine: 'novelai_v5_full',
      opStatus: 'stopped_by_anlas_limit',
      totalItems: 4,
      completedItems: 1,
      failedItems: 0,
      unknownItems: 0,
      maxImages: 4,
      estimatedAnlas: 40,
      spentAnlas: 10,
      stopAnlas: 200,
      lastObservedAnlas: 190,
      createdAssetIds: ['a-1'],
      checkpointCursor: 1,
      errorCode: 'ANLAS_STOP_LIMIT_REACHED',
      errorMessage: '当前剩余 Anlas (190) 低于熔断底线 (200)',
      createdAt: '2026-11-20T12:00:00.000Z',
      updatedAt: '2026-11-20T12:00:00.000Z',
    });
    await runAuthFlow();
    await waitFor(() => {
      const banner = screen.getByTestId('vs-batch-status-notice');
      expect(banner).toHaveAttribute('data-status-intent', 'warning');
      expect(banner.textContent).toContain('熔断');
    });
  });

  it('[Major #4] PublishBundleWorkspace surfaces errors honestly, loads real chapter bodies, and triggers real Blob downloads', async () => {
    render(<PublishBundleWorkspace projectId={PROJECT_ID} projectPath={PROJECT_PATH} t={t} />);

    // 1. Real chapter body read + binary EPUB Blob download
    fireEvent.click(screen.getByTestId('vs-export-epub-btn'));
    await waitFor(() => expect(bridgeMocks.exportVisualBundle).toHaveBeenCalledTimes(1));
    expect(bridgeMocks.exportVisualBundle).toHaveBeenCalledWith(
      expect.objectContaining({
        format: 'epub3',
        chapters: [
          expect.objectContaining({
            id: 'ch-1',
            title: '第一章 测灵台',
            body: SAMPLE_CHAPTER_BODY,
          }),
        ],
      }),
    );
    await waitFor(() => expect(createObjectUrlMock).toHaveBeenCalledTimes(1));
    const downloadedBlob = createObjectUrlMock.mock.calls[0]?.[0] as Blob;
    expect(downloadedBlob).toBeInstanceOf(Blob);
    expect(downloadedBlob.type).toBe('application/epub+zip');
    expect(downloadedBlob.size).toBe(6);
    expect(screen.getByTestId('vs-publish-result-notice')).toHaveTextContent('长夜孤灯录.epub');
    expect(screen.queryByTestId('vs-publish-error-notice')).toBeNull();

    // 2. PDF HTML fallback triggers real HTML Blob download
    createObjectUrlMock.mockClear();
    bridgeMocks.exportVisualBundle.mockResolvedValueOnce({
      ok: true,
      format: 'pdf',
      mimeType: 'text/html; charset=utf-8',
      suggestedFileName: '长夜孤灯录.pdf',
      embeddedAssetCount: 2,
      html: '<html><body><h1>长夜孤灯录</h1><p>青云山雨夜微明</p></body></html>',
    });
    fireEvent.click(screen.getByTestId('vs-export-pdf-btn'));
    await waitFor(() => expect(createObjectUrlMock).toHaveBeenCalledTimes(1));
    const htmlBlob = createObjectUrlMock.mock.calls[0]?.[0] as Blob;
    expect(htmlBlob.type).toContain('text/html');
    expect(screen.getByTestId('vs-publish-result-notice')).toHaveTextContent('长夜孤灯录.html');

    // 3. Failure paths NEVER report green success
    act(() => {
      useAppStore.setState({
        visualAssets: [
          makeTestVisualAsset({
            assetId: 'asset-publish-cover-1',
            relativePath: 'assets/images/book-cover-main.png',
          }),
        ],
      });
    });
    bridgeMocks.publishRun.mockRejectedValueOnce(new Error('PUBLISH_DISK_FULL'));
    fireEvent.click(screen.getByTestId('vs-run-publish-pipeline-btn'));
    await waitFor(() =>
      expect(screen.getByTestId('vs-publish-error-notice')).toHaveTextContent('PUBLISH_DISK_FULL'),
    );
    expect(screen.queryByTestId('vs-publish-result-notice')).toBeNull();

    bridgeMocks.exportVisualBundle.mockRejectedValueOnce(new Error('EPUB_ENCODE_FAILED'));
    fireEvent.click(screen.getByTestId('vs-export-epub-btn'));
    await waitFor(() =>
      expect(screen.getByTestId('vs-publish-error-notice')).toHaveTextContent('EPUB_ENCODE_FAILED'),
    );
    expect(screen.queryByTestId('vs-publish-result-notice')).toBeNull();

    bridgeMocks.publishExportPoster.mockRejectedValueOnce(new Error('POSTER_RENDER_ERROR'));
    fireEvent.click(screen.getByTestId('vs-export-poster-btn'));
    await waitFor(() =>
      expect(screen.getByTestId('vs-publish-error-notice')).toHaveTextContent(
        'POSTER_RENDER_ERROR',
      ),
    );
    expect(screen.queryByTestId('vs-publish-result-notice')).toBeNull();

    // 4. Empty chapter body blocks export cleanly instead of sending body: ''
    bridgeMocks.exportVisualBundle.mockClear();
    useAppStore.setState({ novelChapters: [], openFiles: [] });
    fireEvent.click(screen.getByTestId('vs-export-epub-btn'));
    await waitFor(() => expect(screen.getByTestId('vs-publish-error-notice')).toBeVisible());
    expect(bridgeMocks.exportVisualBundle).not.toHaveBeenCalled();
  });

  it('[Minor #1] StyleEvolutionLab handleExportPack surfaces errors and triggers real JSON/XLSX Blob downloads', async () => {
    render(<StyleEvolutionLab projectId={PROJECT_ID} projectPath={PROJECT_PATH} t={t} />);

    // 1. JSON export triggers real Blob download
    fireEvent.click(screen.getByTestId('vs-style-export-json-btn'));
    await waitFor(() => expect(createObjectUrlMock).toHaveBeenCalledTimes(1));
    const jsonBlob = createObjectUrlMock.mock.calls[0]?.[0] as Blob;
    expect(jsonBlob.type).toContain('application/json');
    expect(screen.getByTestId('vs-style-status-notice')).toHaveTextContent('.json');
    expect(screen.queryByTestId('vs-style-error-notice')).toBeNull();

    // 2. XLSX export decodes bytesBase64 and triggers real binary Blob download
    createObjectUrlMock.mockClear();
    fireEvent.click(screen.getByTestId('vs-style-export-xlsx-btn'));
    await waitFor(() => expect(createObjectUrlMock).toHaveBeenCalledTimes(1));
    const xlsxBlob = createObjectUrlMock.mock.calls[0]?.[0] as Blob;
    expect(xlsxBlob.type).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    expect(xlsxBlob.size).toBe(6);
    expect(screen.getByTestId('vs-style-status-notice')).toHaveTextContent('.xlsx');
    expect(screen.queryByTestId('vs-style-error-notice')).toBeNull();

    // 3. Export failure reports error without fake green success
    bridgeMocks.stylePackExportVpack.mockRejectedValueOnce(new Error('XLSX_SERIALIZE_FAILED'));
    fireEvent.click(screen.getByTestId('vs-style-export-xlsx-btn'));
    await waitFor(() =>
      expect(screen.getByTestId('vs-style-error-notice')).toHaveTextContent(
        'XLSX_SERIALIZE_FAILED',
      ),
    );
    expect(screen.queryByTestId('vs-style-status-notice')).toBeNull();
  });

  it('uses CSS Container Queries (zero viewport @media) and anti-squeeze grids across all 5 Visual Studio submodes', () => {
    const cssPath = resolve(
      dirname(fileURLToPath(import.meta.url)),
      '../src/features/editor/visualAssets/studio/visualStudio.css',
    );
    const css = readFileSync(cssPath, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

    // Container-query architecture (responds to actual center-pane width even inside 1440px+ windows)
    expect(css).not.toMatch(/@media\s*\(/);
    expect(css).toContain('container: vs-host / inline-size;');
    expect(css).toContain('container: vs-workspace / inline-size;');
    expect(css).toContain('container: vs-card / inline-size;');
    expect(css).toContain('container: vs-subtle / inline-size;');
    expect(css).toMatch(/@container\s+vs-workspace\s*\(max-width:\s*839\.98px\)/);
    expect(css).toMatch(/@container\s+vs-card\s*\(max-width:\s*799\.98px\)/);
    expect(css).toMatch(/@container\s+vs-card\s*\(max-width:\s*639\.98px\)/);
    expect(css).toMatch(/@container\s+vs-subtle\s*\(max-width:\s*399\.98px\)/);

    // Anti-overlap guards: TabList wrap, Fluent Slider min-width override, Cover 100px auto-fit thumbs, Split-Beta sliders
    expect(css).toMatch(/\.vs-main-scroll\s+\.fui-TabList\.fui-TabList\s*\{[^}]*flex-wrap:\s*wrap/);
    expect(css).toMatch(/\.vs-host\s+\.fui-Slider\.fui-Slider\s*\{[^}]*min-width:\s*0/);
    expect(css).toMatch(
      /\.vs-cover-thumbs-row\s*\{[^}]*grid-template-columns:\s*repeat\(auto-fit,\s*minmax\(min\(100%,\s*116px\),\s*1fr\)\)/,
    );
    expect(css).toMatch(
      /\.vs-slider-grid\s*\{[^}]*grid-template-columns:\s*repeat\(auto-fit,\s*minmax\(min\(100%,\s*180px\),\s*1fr\)\)/,
    );

    // Verify all 5 submodes mount the expected responsive layout hooks
    const ui = render(<ImageStudioEditor />);
    expect(ui.container.querySelector('.vs-host')).not.toBeNull();
    expect(ui.container.querySelector('.vs-main-scroll')).not.toBeNull();

    // 1. Compose & Generate
    expect(
      ui.container.querySelector('[data-testid="vs-compose-workspace"] .vs-split-grid'),
    ).not.toBeNull();
    expect(ui.container.querySelector('.vs-prompt-cabin')).not.toBeNull();
    expect(ui.container.querySelector('.vs-tag-editor')).not.toBeNull();

    // 2. Visual Director & Cover Studio
    fireEvent.click(screen.getByRole('tab', { name: t('imageStudio.workbench.submode.director') }));
    expect(ui.container.querySelector('.vs-director-selects')).not.toBeNull();
    expect(
      ui.container.querySelector('[data-testid="cover-studio-panel"] .vs-cover-thumbs-row'),
    ).not.toBeNull();

    // 3. Style Evolution Lab
    fireEvent.click(
      screen.getByRole('tab', { name: t('imageStudio.workbench.submode.evolution') }),
    );
    expect(screen.getByTestId('vs-evolution-sliders')).toHaveClass('vs-slider-grid');

    // 4. Batch Queue & Candidate Pool
    fireEvent.click(screen.getByRole('tab', { name: t('imageStudio.workbench.submode.batch') }));
    expect(ui.container.querySelector('.vs-compact-field')).not.toBeNull();

    // 5. Publish & Derivative Bundler
    fireEvent.click(screen.getByRole('tab', { name: t('imageStudio.workbench.submode.publish') }));
    expect(
      ui.container.querySelector('[data-testid="vs-publish-bundle-workspace"] .vs-split-grid'),
    ).not.toBeNull();
  });

  it('[Wave 10 VIS-P1-5 / VIS-P2-6 / VIS-P2-7 / VIS-P2-9] enforces single-row topbar overflow menu, deduplicated detail trigger, collapsible summary capsules + sticky CTA bar, centered EmptyState stage, unified Director filter states, and clarified Cover copy', async () => {
    const cssPath = resolve(
      dirname(fileURLToPath(import.meta.url)),
      '../src/features/editor/visualAssets/studio/visualStudio.css',
    );
    const css = readFileSync(cssPath, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

    // CSS contracts: single-row topbar (wrap deferred below 720px), sticky stage & sticky CTA bar, spacious empty stage
    expect(css).toMatch(/\.vs-topbar\s*\{[^}]*flex-wrap:\s*nowrap/);
    expect(css).toMatch(/\.vs-toolbar-actions\s*\{[^}]*flex-wrap:\s*nowrap/);
    expect(css).toMatch(/@container\s+vs-host\s*\(max-width:\s*719\.98px\)/);
    expect(css).toMatch(/\.vs-compose-stage-image\s*\{[^}]*min-height:\s*min\(400px,\s*52vh\)/);
    expect(css).toMatch(/\.vs-compose-sticky-bar\s*\{[^}]*position:\s*sticky[^}]*bottom:\s*0/);
    expect(css).toMatch(/\.vs-compose-sticky-cta\s*\{[^}]*grid-template-columns:/);

    const openSettingsSection = vi.fn();
    useAppStore.setState({ openSettingsSection });

    const ui = render(<ImageStudioEditor />);

    // [VIS-P2-6] Single canonical "配方与详情" trigger (removed duplicate inside Compose stage)
    const detailTriggers = screen.getAllByRole('button', {
      name: t('imageStudio.workbench.detail.openButton'),
    });
    expect(detailTriggers).toHaveLength(1);
    expect(detailTriggers[0]).toHaveAttribute('data-testid', 'vs-open-detail-pane-btn');

    // Low-frequency tools live inside the "更多操作" overflow menu instead of wrapping topbar to row 2
    expect(screen.queryByTestId('vs-open-service-settings-btn')).toBeNull();
    expect(screen.queryByTestId('vs-open-dictionary-settings-btn')).toBeNull();
    fireEvent.click(screen.getByTestId('vs-topbar-more-btn'));
    expect(await screen.findByTestId('vs-open-legacy-media-btn')).toBeVisible();
    expect(screen.getByTestId('vs-open-dictionary-settings-btn')).toBeVisible();
    fireEvent.click(screen.getByTestId('vs-open-service-settings-btn'));
    expect(openSettingsSection).toHaveBeenCalledWith('studio-service');

    // Unified 3-tab Prompt Cabin starts on Prompt tab with draggable tag blocks and collapsed character editor
    expect(screen.getByTestId('vs-prompt-cabin-tabs')).toBeVisible();
    expect(screen.getByTestId('vs-tag-block-editor')).toBeVisible();
    expect(screen.queryByTestId('vs-capsule-char-select')).toBeNull();
    expect(screen.queryByTestId('vs-capsule-scene-select')).toBeNull();

    // Clicking character slot opens inline DNA/outfit editor and persists updates live
    fireEvent.click(screen.getByTestId('vs-char-slot-btn-char-1'));
    expect(screen.getByTestId('vs-char-inline-editor')).toBeVisible();
    fireEvent.change(screen.getByTestId('vs-capsule-dna-input'), { target: { value: '银发金瞳' } });
    expect((screen.getByTestId('vs-capsule-dna-input') as HTMLInputElement).value).toBe('银发金瞳');

    // [VIS-P2-7] Spacious EmptyState in empty stage + clear sticky bottom GenerationBar hierarchy
    const stageImage = screen.getByTestId('vs-composer-stage-image');
    expect(stageImage).toHaveClass('vs-compose-stage-image');
    expect(
      within(stageImage).getByText(t('imageStudio.workbench.compose.emptyStageTitle')),
    ).toBeVisible();

    const stickyBar = screen.getByTestId('vs-compose-sticky-actions');
    expect(stickyBar).toHaveClass('vs-compose-sticky-bar');
    const directGenBtn = within(stickyBar).getByTestId('vs-compose-direct-generate-btn');
    expect(directGenBtn.textContent).not.toContain('✨');
    fireEvent.click(within(stickyBar).getByTestId('vs-compose-generate-menu-trigger'));
    const assembleItem = await screen.findByTestId('vs-assemble-prompt-btn');
    const managedOpsItem = screen.getByTestId('vs-genbar-open-managed-ops');
    expect(assembleItem.textContent).not.toContain('✨');
    expect(managedOpsItem).toBeVisible();

    // [VIS-P2-9 & NIT] Switch to Director & Cover: verify clarified Cover scheme copy, 2-col compact controls, and unified filter active state
    fireEvent.click(screen.getByRole('tab', { name: t('imageStudio.workbench.submode.director') }));
    const directorBoard = screen.getByTestId('visual-director-board');
    const classAllBtn = directorBoard.querySelector(
      '[data-class-filter="all"]',
    ) as HTMLElement | null;
    const tierAllBtn = directorBoard.querySelector(
      '[data-tier-filter="all"]',
    ) as HTMLElement | null;
    expect(classAllBtn).not.toBeNull();
    expect(tierAllBtn).not.toBeNull();
    expect(classAllBtn).toHaveAttribute('aria-pressed', 'true');
    expect(tierAllBtn).toHaveAttribute('aria-pressed', 'true');
    // Both active filter buttons share identical Fluent appearance classes
    expect(tierAllBtn!.className).toBe(classAllBtn!.className);

    const coverPanel = screen.getByTestId('cover-studio-panel');
    expect(coverPanel.textContent).toContain(t('imageStudio.workbench.cover.schemeSingle'));
    expect(coverPanel.textContent).not.toContain('单焦点点击穿缩略图');
    expect(coverPanel.querySelector('.vs-cover-controls-stack .vs-two-col')).not.toBeNull();
    expect(ui.container.querySelector('.vs-cover-safearea-box')).not.toBeNull();
  });
});
