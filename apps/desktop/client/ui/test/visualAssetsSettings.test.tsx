/**
 * Wave 9B Batch 9B.3 Test Suite (`visualAssetsSettings.test.tsx`):
 * 1. Unified Visual Assets Center (`AssetsPanel` + `AssetsDetailPane` + `assetClustering` + `assetZipTransfer`):
 *    - SQLite registry merge + `@tanstack/react-virtual` rendering + zero nested `<PanelShell>`
 *    - Right-hand `DetailPane` SHA-256 dedup status, derivation lineage tree, reverse Backlinks (jump & unbind)
 *    - SafeDelete routing (never directly hard-deletes)
 *    - Async chunked weighted Jaccard similarity clustering (70%–95% slider, non-blocking)
 *    - ZIP batch export/import round-trip
 * 2. SafeDelete 7th Bucket (`visual_assets`) in `SafeDeleteModal`:
 *    - 7th bucket classification & affected backlinks display (cover / character sheet / scene / atlas base)
 *    - Default safe policy「保留被引用正典图」(no delete executed) vs explicit「解绑并软删至回收站」(`forceHardConflicts: true`)
 * 3. Upgraded `StudioDictionarySettingsPage` (5 Tabs, zero `localStorage`, zero raw i18n keys):
 *    - Tab 1: Built-in FTS5 stats (52,701 / 3,960 / 12 / 20 / 0 adult leak) + `includeLocalAdultRail` default `false` guard + live bilingual FTS5 search preview
 *    - Tab 2: One-click folder/multi-file Personal Prompt Codex Importer + source list toggle & remove
 *    - Tab 3: All 4 Community Open-Source Dictionary Packs (not-bundled notice, progress bar, one-click install with `explicitUserConfirmed: true`, uninstall)
 *    - Tab 4: All 6 Heavy Optional Local Tools (not-bundled + SHA-256 notice, explicit confirmation download, `auto_mosaics` external-hook-only card)
 *    - Tab 5: Complete 20 Official Open-Source & Community Credits rendering (incl. 一般所长、LBEILC、monineko、SuzumiyaAkizuki、Nya-Foundation, etc.)
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/shared/api/assets', () => ({
  readAssetsDirectory: (...args: unknown[]) =>
    (
      window as unknown as {
        closureDesktop?: { readDirectory?: (...a: unknown[]) => Promise<unknown[]> };
      }
    ).closureDesktop?.fs?.readDirectory?.(...args) ?? Promise.resolve([]),
  listAssets: (...args: unknown[]) =>
    (
      window as unknown as {
        closureDesktop?: { listAssets?: (...a: unknown[]) => Promise<unknown[]> };
      }
    ).closureDesktop?.assets?.listAssets?.(...args) ?? Promise.resolve([]),
  upsertAsset: (...args: unknown[]) =>
    (
      window as unknown as { closureDesktop?: { upsertAsset?: (...a: unknown[]) => Promise<void> } }
    ).closureDesktop?.assets?.upsertAsset?.(...args) ?? Promise.resolve(undefined),
  updateAsset: (...args: unknown[]) =>
    (
      window as unknown as { closureDesktop?: { updateAsset?: (...a: unknown[]) => Promise<void> } }
    ).closureDesktop?.assets?.updateAsset?.(...args) ?? Promise.resolve(undefined),
  deleteAsset: vi.fn(async () => undefined),
  deleteEntry: vi.fn(async () => undefined),
  pathExists: vi.fn(async () => true),
  saveBase64Image: vi.fn(async () => ({ relativePath: '', absolutePath: '' })),
  showItemInFolder: (...args: unknown[]) =>
    (
      window as unknown as { closureDesktop?: { showItemInFolder?: (...a: unknown[]) => void } }
    ).closureDesktop?.system?.showItemInFolder?.(...args),
  importAssets: vi.fn(async () => []),
}));
import {
  BUILTIN_COMMUNITY_DICTIONARY_PACK_CATALOG,
  BUILTIN_VISUAL_CREDIT_ATTRIBUTIONS,
  OPTIONAL_LOCAL_VISUAL_TOOL_REGISTRY_META,
  type CommunityDictionaryInstallProgress,
  type DeleteImpactReport,
  type PersonalCodexSourceSummary,
  type VisualAssetRecord,
} from '@closure/shared-contracts';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { useAppStore } from '../src/shared/store/appStore';
import { translate } from '../src/shared/i18n/useI18n';
import { AssetsPanel } from '../src/features/assets/AssetsPanel';
import {
  clusterAssetsAsync,
  type UnifiedVisualAsset,
} from '../src/features/assets/assetClustering';
import {
  buildZipArchive,
  extractImagesFromZipBuffer,
} from '../src/features/assets/assetZipTransfer';
import { SafeDeleteModal, classifyBlastRef } from '../src/features/safe-delete/SafeDeleteModal';
import { useSafeDeleteStore } from '../src/features/safe-delete/safeDeleteStore';
import { StudioDictionarySettingsPage } from '../src/shared/components/settings/StudioDictionarySettingsPage';

const t = (key: string, vars?: Record<string, string | number>) => translate('zh-CN', key, vars);

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const SHA_C = 'c'.repeat(64);

function makeVisualAsset(overrides: Partial<VisualAssetRecord> = {}): VisualAssetRecord {
  return {
    assetId: 'asset-hero-01',
    projectId: 'proj-wave9b',
    sha256: SHA_A,
    relativePath: 'assets/images/hero-portrait.png',
    mimeType: 'image/png',
    byteLength: 245760,
    width: 832,
    height: 1216,
    originKind: 'generated',
    parentAssetId: null,
    derivationKind: 'root',
    recipeId: 'recipe-1',
    stylePackId: 'pack-watercolor',
    sourceHash: null,
    promptFingerprint:
      'artist:wlop, artist:ciloranko, watercolor, silver hair, blue eyes, moonlight balcony, upper body, cinematic lighting',
    rail: 'general',
    blurOverride: 'auto',
    metadataSource: 'nai_stealth_alpha',
    seed: 12345678,
    createdAt: '2026-11-20T10:00:00.000Z',
    updatedAt: '2026-11-20T10:00:00.000Z',
    deletedAt: null,
    ...overrides,
  };
}

let communityProgressListener: ((evt: CommunityDictionaryInstallProgress) => void) | null = null;
let mockVisualStudioBridge: Record<string, ReturnType<typeof vi.fn>>;
let mockPreviewDeleteImpact: ReturnType<typeof vi.fn>;
let mockExecuteSafeDelete: ReturnType<typeof vi.fn>;
let mockPickProjectDirectory: ReturnType<typeof vi.fn>;

beforeEach(() => {
  communityProgressListener = null;
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );

  const asset1 = makeVisualAsset({
    assetId: 'asset-hero-01',
    sha256: SHA_A,
    relativePath: 'assets/images/hero-portrait.png',
    promptFingerprint:
      'artist:wlop, artist:ciloranko, watercolor, silver hair, blue eyes, moonlight balcony, upper body, cinematic lighting',
  });
  const asset2 = makeVisualAsset({
    assetId: 'asset-hero-02',
    sha256: SHA_A, // Intentionally shared SHA-256 with asset1 to test dedup badge
    relativePath: 'assets/images/hero-portrait-alt.png',
    parentAssetId: 'asset-hero-01',
    derivationKind: 'inpaint',
    promptFingerprint:
      'artist:wlop, artist:ciloranko, watercolor, silver hair, blue eyes, moonlight balcony, upper body, soft glow',
  });
  const asset3 = makeVisualAsset({
    assetId: 'asset-castle-03',
    sha256: SHA_B,
    relativePath: 'assets/images/crimson-castle.png',
    originKind: 'sketch_to_map',
    stylePackId: 'pack-ink',
    promptFingerprint:
      'artist:mika_pikazo, ink wash, dark gothic cathedral, red moon, wide shot, dramatic shadows, storm clouds',
  });

  const initialSources: PersonalCodexSourceSummary[] = [
    {
      sourceId: 'src-existing-01',
      label: '水彩画师个人笔记',
      mode: 'directory',
      rootPaths: ['D:/Codex/Watercolor'],
      enabled: true,
      generalEntryCount: 42,
      adultOnlyEntryCount: 3,
      importedAt: '2026-11-20T09:00:00.000Z',
    },
  ];

  mockVisualStudioBridge = {
    assetsList: vi.fn(async () => ({
      assets: [asset1, asset2, asset3],
    })),
    assetDetail: vi.fn(async ({ assetId }: { assetId: string }) => ({
      asset: assetId === 'asset-hero-01' ? asset1 : assetId === 'asset-hero-02' ? asset2 : asset3,
      derivationTree: {
        rootAssetId: 'asset-hero-01',
        targetAssetId: assetId,
        ancestors: assetId === 'asset-hero-02' ? [asset1] : [],
        descendants: assetId === 'asset-hero-01' ? [asset2] : [],
        edges: [],
      },
      backlinks:
        assetId === 'asset-hero-01'
          ? [
              {
                useId: 'use-cover-1',
                projectId: 'proj-wave9b',
                assetId: 'asset-hero-01',
                targetKind: 'project-cover',
                subjectId: 'book-main',
                slot: 'cover',
                stageId: null,
                personaId: null,
                passageAnchorHash: null,
                revision: 1,
                createdAt: '2026-11-20T10:00:00.000Z',
                updatedAt: '2026-11-20T10:00:00.000Z',
              },
              {
                useId: 'use-char-1',
                projectId: 'proj-wave9b',
                assetId: 'asset-hero-01',
                targetKind: 'character-identity-sheet',
                subjectId: 'char-lin',
                slot: 'identity_sheet',
                stageId: 'stage-young',
                personaId: null,
                passageAnchorHash: null,
                revision: 1,
                createdAt: '2026-11-20T10:00:00.000Z',
                updatedAt: '2026-11-20T10:00:00.000Z',
              },
            ]
          : [],
    })),
    assetImport: vi.fn(async () => ({ asset: asset1, deduplicated: false })),
    assetExtractMetadata: vi.fn(async () => ({
      isPng: true,
      width: 832,
      height: 1216,
      chunks: [],
      fields: { Comment: 'silver hair, watercolor' },
      normalized: { prompt: 'artist:wlop, silver hair, blue eyes, moonlight balcony' },
      stealth: { found: true },
    })),
    stylePackList: vi.fn(async () => ({
      projectPacks: [],
      globalPacks: [
        {
          packId: 'pack-watercolor',
          formatVersion: 1,
          name: '清透水彩长篇统一画风包',
          scope: 'global',
          targetPrimaryEngine: 'novelai',
          genreTags: ['fantasy'],
          novelAiConfig: {
            defaultModel: 'nai-diffusion-4-5-full',
            artistString: 'artist:wlop, artist:ciloranko',
            artistWeights: [
              { artistId: 'wlop', weight: 0.7, role: 'primary' },
              { artistId: 'ciloranko', weight: 0.4, role: 'companion' },
            ],
            ucPreset: 'heavy',
            extraNegativeTags: [],
            antiHanfuDrift: false,
            defaultSampler: 'k_euler_ancestral',
            defaultNoiseSchedule: 'karras',
            defaultSteps: 28,
            defaultScale: 5.5,
            defaultCfgRescale: 0.1,
            defaultEffort: 'Medium',
          },
          lockedForBook: true,
          createdAt: '2026-11-20T08:00:00.000Z',
          updatedAt: '2026-11-20T08:00:00.000Z',
        },
      ],
      allPacks: [],
    })),
    dictionaryStats: vi.fn(async () => ({
      builtinDbPath: 'resources/visual-dictionary.sqlite',
      builtinConnected: true,
      tagsGeneral: 52701,
      recipesGeneral: 3960,
      guidesGeneral: 12,
      creditsTotal: 20,
      localProfileConnected: true,
      includeLocalAdultRail: false,
      personalCodexGeneral: 42,
      personalCodexAdultOnly: 3,
      communityDictGeneral: 0,
      communityDictAdultOnly: 0,
    })),
    dictionarySearch: vi.fn(async () => ({
      tags: [
        {
          tag: 'silver_hair',
          tagNorm: 'silver_hair',
          tagSpace: 'silver hair',
          zhPrimary: '银发',
          zhAliases: ['白银长发', '月银发色'],
          category: 'identity',
          tier: 'danbooru_dso',
          postCount: 245000,
          rail: 'general',
          isV5Control: false,
          preserveParens: false,
          source: 'builtin',
          sourcePack: 'builtin',
        },
      ],
      recipes: [
        {
          id: 1,
          recipeKey: 'suozhang-watercolor-moon',
          title: '所长 N4.5 月光水彩光影配方',
          recipeKind: 'lighting_pattern',
          domain: 'anime_watercolor',
          naVersion: 'nai_v4_5',
          promptPositive: 'artist:wlop, moonlight rim lighting, soft watercolor wash',
          promptNegative: 'lowres, bad anatomy',
          charCaptions: [],
          nluNotes: '',
          params: {},
          tags: ['watercolor', 'moonlight'],
          sourceDoc: 'distilled',
          sourceSection: 'lighting',
          rail: 'general',
          source: 'builtin',
        },
      ],
      guides: [
        {
          id: 1,
          guideKey: 'nai-v45-v5-syntax',
          title: 'NovelAI V4.5 / V5 混合语法编排规范',
          topic: 'syntax',
          naVersion: 'nai_v5',
          summary: '全局画风与多角色独立槽位协同编写要点。',
          rules: [],
          examples: [],
          sourceDoc: 'distilled',
          rail: 'general',
        },
      ],
    })),
    getScopePrefs: vi.fn(async () => ({
      includeLocalAdultRail: false,
      linkSafeVisualBlurShield: false,
      enabledCommunityPackIds: [],
      enabledCodexSourceIds: ['src-existing-01'],
    })),
    setScopePrefs: vi.fn(async (patch: Record<string, unknown>) => ({
      includeLocalAdultRail: false,
      linkSafeVisualBlurShield: false,
      enabledCommunityPackIds: [],
      enabledCodexSourceIds: ['src-existing-01'],
      ...patch,
    })),
    codexListSources: vi.fn(async () => initialSources),
    codexPickLocalFiles: vi.fn(async (options?: { mode?: 'files' | 'directory' }) =>
      options?.mode === 'directory'
        ? [{ grantId: 'grant_codex_dir_1', filePath: 'D:/MyPromptCodex', name: 'MyPromptCodex' }]
        : [{ grantId: 'grant_codex_1', filePath: 'D:/ExternalCodex/rain.md', name: 'rain.md' }],
    ),
    codexImportLocal: vi.fn(async (input: { sourceLabel?: string; paths: string[] }) => ({
      source: {
        sourceId: 'src-new-02',
        label: input.sourceLabel || '个人法典整目录',
        mode: 'directory' as const,
        rootPaths: input.paths,
        enabled: true,
        generalEntryCount: 120,
        adultOnlyEntryCount: 8,
        importedAt: '2026-11-20T12:00:00.000Z',
      },
      importedFiles: ['D:/MyCodex/ch1.docx', 'D:/MyCodex/styles.md'],
      skippedFiles: [],
      totalEntries: 128,
      generalEntryCount: 120,
      adultOnlyEntryCount: 8,
    })),
    codexToggleSource: vi.fn(
      async ({ sourceId, enabled }: { sourceId: string; enabled: boolean }) => ({
        ...initialSources[0]!,
        sourceId,
        enabled,
      }),
    ),
    codexRemoveSource: vi.fn(async () => ({ removed: true, removedEntries: 45 })),
    listCommunityPacks: vi.fn(async () =>
      BUILTIN_COMMUNITY_DICTIONARY_PACK_CATALOG.map((p) =>
        p.id === 'dso-zh-full'
          ? { ...p, installed: true, entryCount: 52475, enabled: true }
          : { ...p, installed: false },
      ),
    ),
    installCommunityPack: vi.fn(async (req: { packId: string }) => {
      const pack =
        BUILTIN_COMMUNITY_DICTIONARY_PACK_CATALOG.find((p) => p.id === req.packId) ??
        BUILTIN_COMMUNITY_DICTIONARY_PACK_CATALOG[0]!;
      return {
        pack: { ...pack, installed: true, entryCount: 51718, enabled: true },
        actualSha256: SHA_C,
        localArchivePath: 'profile/visual-packs/pack.zip',
        indexedEntries: 51718,
        generalCount: 48000,
        adultOnlyCount: 3718,
      };
    }),
    removeCommunityPack: vi.fn(async () => ({ removed: true, removedEntries: 52475 })),
    publishToolsStatus: vi.fn(async () => ({
      tools: OPTIONAL_LOCAL_VISUAL_TOOL_REGISTRY_META.map((meta) => ({
        toolId: meta.toolId,
        installed: false,
        verifiedSha256: null,
        installedVersion: null,
        installDir: null,
        state: 'not_installed' as const,
        errorMessage: null,
        meta,
      })),
      autoMosaicsHook: {
        bundled: false as const,
        enabled: false,
        executablePath: null,
        extraArgs: [],
      },
    })),
    publishToolDownload: vi.fn(
      async ({ descriptor }: { descriptor: { toolId: string; sha256: string } }) => ({
        toolId: descriptor.toolId,
        installed: true,
        verifiedSha256: descriptor.sha256,
        installedVersion: 'v0.2.5.0',
        installDir: 'profile/visual-tools/realesrgan_ncnn_vulkan',
        state: 'ready' as const,
        errorMessage: null,
      }),
    ),
    publishToolCancel: vi.fn(async ({ toolId }: { toolId: string }) => ({
      toolId,
      cancelled: true,
    })),
    creditsList: vi.fn(async () =>
      BUILTIN_VISUAL_CREDIT_ATTRIBUTIONS.map((c) => ({
        id: c.order,
        packId: c.creditId,
        name: c.name,
        authors: c.authors.join(' / '),
        sourceUrl: c.sourceUrl,
        licenseSpdx: c.license,
        licenseNotice: c.integrationMode,
        scopeSummary: c.distilledContentSummary,
        rail: 'general' as const,
        sortOrder: c.order,
      })),
    ),
    onAssetsChanged: vi.fn(() => () => {}),
    onToolDownloadProgress: vi.fn(() => () => {}),
    onCommunityDictInstallProgress: vi.fn(
      (cb: (evt: CommunityDictionaryInstallProgress) => void) => {
        communityProgressListener = cb;
        return () => {
          communityProgressListener = null;
        };
      },
    ),
  };

  mockPreviewDeleteImpact = vi.fn();
  mockExecuteSafeDelete = vi.fn();
  mockPickProjectDirectory = vi.fn(async () => 'D:/MyPromptCodex');

  (window as unknown as { closureDesktop: Record<string, unknown> }).closureDesktop = {
    visualStudio: mockVisualStudioBridge,
    openExternalLink: vi.fn(async () => undefined),
    fs: {
      readDirectory: vi.fn(async () => []),
      previewDeleteImpact: mockPreviewDeleteImpact,
      executeSafeDelete: mockExecuteSafeDelete,
    },
    assets: {
      listAssets: vi.fn(async () => []),
      upsertAsset: vi.fn(async () => undefined),
      updateAsset: vi.fn(async () => undefined),
    },
    project: { pickProjectDirectory: mockPickProjectDirectory },
    system: { showItemInFolder: vi.fn(async () => undefined) },
  };

  useSafeDeleteStore.getState().reset();

  useAppStore.setState({
    resolvedLocale: 'zh-CN',
    theme: 'light',
    currentProject: {
      projectId: 'proj-wave9b',
      name: '星陨纪年',
      path: 'C:/Projects/Starfall',
      type: 'novel',
    },
    activePage: 'assets',
    setActivePage: vi.fn((page) => useAppStore.setState({ activePage: page })),
    novelChapters: [],
    visualSafeBlurShieldEnabled: false,
    refreshAtlasSnapshot: vi.fn(async () => null),
    navigateFromAtlas: vi.fn(),
    focusWorldMap: vi.fn(),
  } as never);
  // Populate creativeFields after project-switch reset subscription fires
  useAppStore.setState({
    creativeFields: {
      asset_cards: [{ id: 'char-lin', name: '林雪夜', type: 'character' }],
    },
  } as never);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// ═══════════════════════════════════════════════════════════════════════════════
// 1. Unified Visual Assets Center (`AssetsPanel` + Async Jaccard + ZIP + Backlinks)
// ═══════════════════════════════════════════════════════════════════════════════

describe('Wave 9B.3 · Unified Visual Assets Center (AssetsPanel)', () => {
  it('merges SQLite visual assets with virtual scrolling, opens sibling DetailPane (0 nested PanelShell) with SHA-256 dedup, derivation lineage, reverse Backlinks, and routes delete through SafeDelete 7th bucket', async () => {
    const { container } = render(
      <ClosureFluentProvider>
        <AssetsPanel />
      </ClosureFluentProvider>,
    );

    // Virtualized asset cards rendered from SQLite unified registry (synced state hides noisy engineering badge)
    const heroCard = await screen.findByTestId('asset-card-asset-hero-01');
    expect(screen.queryByTestId('assets-registry-sync-badge')).toBeNull();
    expect(screen.getByTestId('assets-virtual-scroll-container')).toBeInTheDocument();

    // Select asset -> opens sibling DetailPane
    fireEvent.click(heroCard);

    const detailPane = await screen.findByTestId('asset-detail-pane');
    expect(detailPane).toBeInTheDocument();

    // Strict guard: ZERO nested <PanelShell> (main PanelShell + sibling DetailPane, never nested)
    expect(container.querySelectorAll('.closure-panel .closure-panel')).toHaveLength(0);
    // Strict guard: ZERO raw i18n keys leaked into visible text
    expect(container.textContent).not.toMatch(/\b(assets|safeDelete|visualSettings)\.[a-zA-Z]/);

    // SHA-256 deduplication status badge (shared across asset-hero-01 and asset-hero-02)
    await waitFor(() => {
      expect(screen.getByTestId('asset-dedup-status-badge')).toHaveTextContent('2');
    });
    expect(screen.getByTestId('asset-sha256-value')).toHaveTextContent(SHA_A.slice(0, 16));

    // Derivation lineage descendants shown
    expect(screen.getByTestId('asset-lineage-section')).toHaveTextContent('hero-portrait-alt.png');

    // Reverse Backlinks list rendered (project cover + character identity sheet)
    await waitFor(() => {
      expect(screen.getByTestId('asset-backlinks-count-badge')).toHaveTextContent('2');
    });
    expect(screen.getByTestId('asset-backlink-item-use-cover-1')).toBeInTheDocument();
    expect(screen.getByTestId('asset-backlink-item-use-char-1')).toHaveTextContent('林雪夜');

    // One-click Backlink jump navigates to cover host ('overview')
    fireEvent.click(screen.getByTestId('asset-backlink-jump-use-cover-1'));
    expect(useAppStore.getState().setActivePage).toHaveBeenCalledWith('overview');

    // Safe unbind button routes through SafeDelete instead of hard-unbinding
    fireEvent.click(screen.getByTestId('asset-backlink-unbind-use-char-1'));
    expect(useSafeDeleteStore.getState().modalOpen).toBe(true);
    expect(useSafeDeleteStore.getState().modalRequest?.projectPath).toBe('C:/Projects/Starfall');
    expect(useSafeDeleteStore.getState().modalRequest?.target).toEqual(
      expect.objectContaining({
        kind: 'visual_asset',
        id: 'asset-hero-01',
      }),
    );

    // Primary delete button ALSO routes through SafeDelete 7th bucket (never hard-deletes)
    useSafeDeleteStore.getState().closeModal();
    fireEvent.click(screen.getByTestId('asset-safe-delete-btn'));
    expect(useSafeDeleteStore.getState().modalOpen).toBe(true);
    expect(useSafeDeleteStore.getState().modalRequest?.target).toEqual(
      expect.objectContaining({
        kind: 'visual_asset',
        id: 'asset-hero-01',
      }),
    );
  });

  it('clusters assets asynchronously with weighted Jaccard similarity and updates clusters via 70%–95% slider', async () => {
    const similarA: UnifiedVisualAsset = {
      assetId: 'a1',
      projectId: 'p',
      assetType: 'image',
      assetName: 'Moon A',
      assetGroup: '',
      assetStatus: 'active',
      relativePath: 'assets/images/a1.png',
      absolutePath: '/p/assets/images/a1.png',
      version: 1,
      updatedAt: '2026-11-20T10:00:00Z',
      promptFingerprint:
        'artist:wlop, artist:ciloranko, watercolor, silver hair, blue eyes, moonlight, upper body',
    };
    const similarB: UnifiedVisualAsset = {
      ...similarA,
      assetId: 'a2',
      assetName: 'Moon B',
      relativePath: 'assets/images/a2.png',
      absolutePath: '/p/assets/images/a2.png',
      promptFingerprint:
        'artist:wlop, artist:ciloranko, watercolor, silver hair, blue eyes, starry sky, upper body',
    };
    const distinctC: UnifiedVisualAsset = {
      ...similarA,
      assetId: 'c3',
      assetName: 'Castle C',
      relativePath: 'assets/images/c3.png',
      absolutePath: '/p/assets/images/c3.png',
      promptFingerprint:
        'artist:mika_pikazo, ink wash, dark gothic cathedral, red moon, wide shot, storm',
    };

    const looseClusters = await clusterAssetsAsync([similarA, similarB, distinctC], {
      mode: 'similar',
      thresholdPercent: 70,
    });
    expect(looseClusters).toHaveLength(2);
    expect(looseClusters[0]!.items.map((i) => i.assetId)).toEqual(['a1', 'a2']);

    const strictClusters = await clusterAssetsAsync([similarA, similarB, distinctC], {
      mode: 'similar',
      thresholdPercent: 95,
    });
    expect(strictClusters).toHaveLength(3);

    // Also verify UI similarity slider in AssetsPanel
    render(
      <ClosureFluentProvider>
        <AssetsPanel />
      </ClosureFluentProvider>,
    );
    await screen.findByTestId('asset-card-asset-hero-01');

    const groupingSelect = screen.getByTestId('assets-grouping-select');
    fireEvent.change(groupingSelect, { target: { value: 'similar' } });

    const sliderBar = await screen.findByTestId('assets-jaccard-bar');
    expect(sliderBar).toBeInTheDocument();
    expect(screen.getByTestId('assets-jaccard-value')).toHaveTextContent('85%');

    const sliderInput = within(sliderBar).getByRole('slider');
    expect(sliderInput).toHaveAttribute('min', '70');
    expect(sliderInput).toHaveAttribute('max', '95');
    fireEvent.change(sliderInput, { target: { value: '95' } });
    await waitFor(() => {
      expect(screen.getByTestId('assets-jaccard-value')).toHaveTextContent('95%');
    });
  });

  it('round-trips PNG image entries cleanly through pure-TS ZIP batch archive helper', async () => {
    const fakePng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const zipBytes = buildZipArchive([
      { fileName: 'images/hero.png', bytes: fakePng },
      { fileName: 'manifest.json', bytes: new TextEncoder().encode('{"count":1}') },
    ]);
    const extracted = await extractImagesFromZipBuffer(zipBytes.buffer as ArrayBuffer);
    expect(extracted.images).toHaveLength(1);
    expect(extracted.images[0]!.fileName).toBe('hero.png');
    expect(extracted.images[0]!.mimeType).toBe('image/png');
    expect(Array.from(extracted.images[0]!.bytes)).toEqual(Array.from(fakePng));
    expect(extracted.skipped).toBe(1); // manifest.json skipped as non-image
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// 2. SafeDelete 7th Bucket (`visual_assets`) Confirmation Dialog
// ═══════════════════════════════════════════════════════════════════════════════

describe('Wave 9B.3 · SafeDelete 7th Bucket (visual_assets)', () => {
  it('classifies visual backlinks into 7th bucket and distinguishes keep-referenced-canon (default) vs unbind-and-soft-delete-to-trash', async () => {
    const report: DeleteImpactReport = {
      target: {
        kind: 'visual_asset',
        id: 'asset-hero-01',
        label: '林雪夜封面定妆图',
      },
      basisRevision: 'rev-42',
      exists: true,
      autoCleanableRefs: [],
      reassignableRefs: [],
      hardNarrativeConflicts: [
        {
          scope: 'visual_assets',
          path: 'closure_visual_asset_uses.project-cover.book-main.cover',
          summary: '书籍封面引用了该正典图',
          detail: 'slot=cover',
        },
        {
          scope: 'visual_assets',
          path: 'closure_visual_asset_uses.character-identity-sheet.char-lin.identity_sheet',
          summary: '角色「林雪夜」定妆三视图',
          detail: 'stage=stage-young',
        },
        {
          scope: 'visual_assets',
          path: 'closure_visual_asset_uses.scene-illustration.scene-01.illustration',
          summary: '第一章月夜对峙场景插画',
        },
        {
          scope: 'visual_assets',
          path: 'closure_visual_asset_uses.atlas-base-image.map-north.base',
          summary: '北境世界地图底图',
        },
      ],
      blockedReason: '该视觉资产被 4 处正典位置引用，默认保护不被误删。',
      summaryZh: '受影响 4 处视觉正典引用。',
    };

    // Pure bucket classifier check
    expect(classifyBlastRef(report.hardNarrativeConflicts[0]!)).toBe('visual_assets');

    mockPreviewDeleteImpact.mockResolvedValue(report);
    mockExecuteSafeDelete.mockResolvedValue({
      ok: true,
      applied: true,
      dryRun: false,
      opId: 'op-visual-1',
      report,
      removedRefs: report.hardNarrativeConflicts,
      updatedRefs: [],
      externalCleanupHints: [],
      sqliteCleanedRows: 4,
      trashEntryId: 'trash-visual-01',
    });

    useSafeDeleteStore.getState().openSafeDelete({
      projectPath: 'C:/Projects/Starfall',
      target: report.target,
    });

    render(
      <ClosureFluentProvider>
        <SafeDeleteModal />
      </ClosureFluentProvider>,
    );

    // 7th bucket renders with count badge = 4 and role badges for cover/character/scene/atlas
    const visualBucket = await screen.findByTestId('safe-delete-bucket-visual-assets');
    expect(visualBucket).toBeInTheDocument();
    expect(screen.getByTestId('safe-delete-visual-assets-badge')).toHaveTextContent('4');
    expect(visualBucket).toHaveTextContent('书籍/分卷封面');
    expect(visualBucket).toHaveTextContent('角色定妆/立绘');
    expect(visualBucket).toHaveTextContent('场景/章节插画');
    expect(visualBucket).toHaveTextContent('地图底图/地标');

    // Default policy is「保留被引用正典图」— safe protection
    const keepPolicyRadio = screen.getByTestId('policy-visual-keep-canon');
    const unbindPolicyRadio = screen.getByTestId('policy-visual-unbind-soft-delete');
    expect(keepPolicyRadio).toHaveAttribute('aria-checked', 'true');
    expect(unbindPolicyRadio).toHaveAttribute('aria-checked', 'false');

    // Clicking primary safe-keep button cancels without calling executeSafeDelete
    fireEvent.click(screen.getByTestId('safe-delete-keep-canon-btn'));
    expect(mockExecuteSafeDelete).not.toHaveBeenCalled();

    // Re-open modal and explicitly switch to「解绑全部引用并软删至回收站」
    act(() => {
      useSafeDeleteStore.getState().openSafeDelete({
        projectPath: 'C:/Projects/Starfall',
        target: report.target,
      });
    });

    const unbindRadioReopened = await screen.findByTestId('policy-visual-unbind-soft-delete');
    fireEvent.click(unbindRadioReopened);
    expect(unbindRadioReopened).toHaveAttribute('aria-checked', 'true');

    // Confirm danger checkbox + execute soft delete
    const forceCheckbox = screen.getByTestId('safe-delete-force-conflicts-checkbox');
    fireEvent.click(forceCheckbox);
    const confirmBtn = screen.getByTestId('safe-delete-confirm-btn');
    expect(confirmBtn).not.toBeDisabled();
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(mockExecuteSafeDelete).toHaveBeenCalledWith(
        expect.objectContaining({
          projectPath: 'C:/Projects/Starfall',
          target: report.target,
          forceHardConflicts: true,
        }),
      );
    });
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// 3. Upgraded Settings Page (`StudioDictionarySettingsPage`, 5 Tabs, 0 localStorage)
// ═══════════════════════════════════════════════════════════════════════════════

describe('Wave 9B.3 · StudioDictionarySettingsPage (5 Tabs + Dual-Rail + 20 Credits)', () => {
  it('uses zero localStorage, renders built-in FTS5 stats, enforces includeLocalAdultRail default false, and previews live bilingual FTS5 search', async () => {
    const getItemSpy = vi.spyOn(Storage.prototype, 'getItem');
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');

    render(
      <ClosureFluentProvider>
        <StudioDictionarySettingsPage t={t} />
      </ClosureFluentProvider>,
    );

    // 6-tile SQLite stats grid starts collapsed inside an expander; expanding reveals exact counts
    const statsExpander = screen.getByTestId('visual-settings-kb-stats-expander');
    expect(statsExpander).toHaveAttribute('data-expanded', 'false');
    expect(screen.queryByTestId('stat-tags-general')).toBeNull();
    expect(screen.queryByTestId('visual-settings-zero-leak-badge')).toBeNull();

    fireEvent.click(within(statsExpander).getByRole('button'));
    await waitFor(() => {
      expect(screen.getByTestId('stat-tags-general')).toHaveTextContent('52,701');
    });
    expect(screen.getByTestId('stat-recipes-general')).toHaveTextContent('3,960');
    expect(screen.getByTestId('stat-guides-general')).toHaveTextContent('12');
    expect(screen.getByTestId('stat-credits-total')).toHaveTextContent('20');

    // Backward-compatible group header preserved for existing integration tests
    expect(screen.getByText('Danbooru 与自定义翻译词典管理')).toBeInTheDocument();

    // Fail-closed guard: includeLocalAdultRail & linkSafeVisualBlurShield MUST default to false (without redundant echo badge)
    const adultSwitch = screen.getByTestId('visual-settings-adult-rail-switch');
    const blurShieldSwitch = screen.getByTestId('visual-settings-blur-shield-switch');
    expect(adultSwitch).not.toBeChecked();
    expect(blurShieldSwitch).not.toBeChecked();
    expect(screen.queryByTestId('visual-settings-adult-rail-status')).toBeNull();

    // Explicit opt-in persists includeLocalAdultRail: true without silently forcing blur shield ON
    fireEvent.click(adultSwitch);
    await waitFor(() => {
      expect(mockVisualStudioBridge.setScopePrefs).toHaveBeenCalledWith({
        includeLocalAdultRail: true,
      });
    });

    // Author can still explicitly opt-in to blur shield protection
    fireEvent.click(blurShieldSwitch);
    await waitFor(() => {
      expect(mockVisualStudioBridge.setScopePrefs).toHaveBeenCalledWith({
        linkSafeVisualBlurShield: true,
      });
    });

    // Live bilingual FTS5 search preview
    const searchInput = screen.getByTestId('visual-settings-fts-search-input');
    fireEvent.change(searchInput, { target: { value: '银发' } });
    fireEvent.click(screen.getByTestId('visual-settings-fts-search-btn'));

    await waitFor(() => {
      expect(mockVisualStudioBridge.dictionarySearch).toHaveBeenCalledWith(
        expect.objectContaining({
          query: '银发',
          includeRecipes: true,
          includeGuides: true,
        }),
      );
    });
    expect(await screen.findByTestId('fts-tag-item-silver_hair')).toHaveTextContent('银发');
    expect(screen.getByTestId('visual-settings-fts-results')).toHaveTextContent(
      '所长 N4.5 月光水彩光影配方',
    );

    // Zero legacy visual-dictionary localStorage access (ignore unrelated ClosureFluentProvider custom-theme hydration)
    const visualStorageGets = getItemSpy.mock.calls.filter(
      ([k]) => !String(k).startsWith('closure:custom-theme'),
    );
    expect(visualStorageGets).toHaveLength(0);
    expect(setItemSpy).not.toHaveBeenCalled();
  });

  it('Tab 2 · imports a full personal codex directory and toggles/removes imported sources', async () => {
    render(
      <ClosureFluentProvider>
        <StudioDictionarySettingsPage t={t} />
      </ClosureFluentProvider>,
    );

    fireEvent.click(screen.getByTestId('visual-settings-tab-codex-importer'));

    // One-click whole directory selection
    fireEvent.click(await screen.findByTestId('codex-pick-dir-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('codex-paths-textarea')).toHaveValue('D:/MyPromptCodex');
    });

    fireEvent.change(screen.getByTestId('codex-source-label-input'), {
      target: { value: '我的长篇视觉法典' },
    });
    fireEvent.click(screen.getByTestId('codex-import-submit-btn'));

    await waitFor(() => {
      expect(mockVisualStudioBridge.codexImportLocal).toHaveBeenCalledWith(
        expect.objectContaining({
          mode: 'directory',
          recursive: true,
          paths: ['D:/MyPromptCodex'],
          defaultRatingScope: 'general',
          sourceLabel: '我的长篇视觉法典',
        }),
      );
    });

    // Existing imported source toggle & remove
    const toggle = await screen.findByTestId('codex-source-toggle-src-existing-01');
    fireEvent.click(toggle);
    await waitFor(() => {
      expect(mockVisualStudioBridge.codexToggleSource).toHaveBeenCalledWith({
        sourceId: 'src-existing-01',
        enabled: false,
      });
    });

    fireEvent.click(screen.getByTestId('codex-source-remove-src-existing-01'));
    await waitFor(() => {
      expect(mockVisualStudioBridge.codexRemoveSource).toHaveBeenCalledWith({
        sourceId: 'src-existing-01',
      });
    });
  });

  it('Tab 3 · renders all 4 community dictionary packs with not-bundled notice, live progress bar, one-click install & uninstall', async () => {
    render(
      <ClosureFluentProvider>
        <StudioDictionarySettingsPage t={t} />
      </ClosureFluentProvider>,
    );

    fireEvent.click(screen.getByTestId('visual-settings-tab-community-packs'));

    expect(await screen.findByTestId('community-packs-not-bundled-banner')).toHaveTextContent(
      '不随 Closure 源码或安装包分发',
    );
    expect(screen.getByTestId('community-pack-card-a1111-danbooru-full')).toBeInTheDocument();
    expect(screen.getByTestId('community-pack-card-dso-zh-full')).toBeInTheDocument();
    expect(
      screen.getByTestId('community-pack-card-promptcard-synonyms-artists'),
    ).toBeInTheDocument();
    expect(screen.getByTestId('community-pack-card-custom-url')).toBeInTheDocument();

    // Push a live install progress event and verify ProgressBar appears
    act(() => {
      communityProgressListener?.({
        packId: 'promptcard-synonyms-artists',
        stage: 'downloading',
        bytesDownloaded: 512000,
        totalBytes: 1024000,
        indexedEntries: 0,
        generalCount: 0,
        adultOnlyCount: 0,
      });
    });
    expect(
      await screen.findByTestId('community-pack-progress-promptcard-synonyms-artists'),
    ).toBeInTheDocument();

    // One-click install passes explicitUserConfirmed: true
    fireEvent.click(screen.getByTestId('community-pack-install-promptcard-synonyms-artists'));
    await waitFor(() => {
      expect(mockVisualStudioBridge.installCommunityPack).toHaveBeenCalledWith(
        expect.objectContaining({
          packId: 'promptcard-synonyms-artists',
          explicitUserConfirmed: true,
        }),
      );
    });

    // Uninstall installed pack (dso-zh-full)
    fireEvent.click(screen.getByTestId('community-pack-remove-dso-zh-full'));
    await waitFor(() => {
      expect(mockVisualStudioBridge.removeCommunityPack).toHaveBeenCalledWith({
        packId: 'dso-zh-full',
      });
    });
  });

  it('CR-waves-acd-1 · Tab 2 & Tab 3 local file buttons invoke native main-process grant pickers', async () => {
    mockVisualStudioBridge.codexPickLocalFiles = vi.fn(async () => [
      { grantId: 'grant_codex_1', filePath: 'D:/ExternalCodex/rain.md', name: 'rain.md' },
    ]);
    mockVisualStudioBridge.pickCommunityPackArchive = vi.fn(async () => ({
      grantId: 'grant_pack_1',
      filePath: 'D:/ExternalPacks/tags.csv',
      name: 'tags.csv',
    }));

    render(
      <ClosureFluentProvider>
        <StudioDictionarySettingsPage t={t} />
      </ClosureFluentProvider>,
    );

    // Tab 2: Pick files via native dialog
    fireEvent.click(screen.getByTestId('visual-settings-tab-codex-importer'));
    fireEvent.click(await screen.findByTestId('codex-pick-files-btn'));
    await waitFor(() => {
      expect(mockVisualStudioBridge.codexPickLocalFiles).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('codex-paths-textarea')).toHaveValue('D:/ExternalCodex/rain.md');
    });
    fireEvent.click(screen.getByTestId('codex-import-submit-btn'));
    await waitFor(() => {
      expect(mockVisualStudioBridge.codexImportLocal).toHaveBeenCalledWith(
        expect.objectContaining({
          mode: 'files',
          paths: ['D:/ExternalCodex/rain.md'],
        }),
      );
    });

    // Tab 3: Pick local community pack archive via native dialog
    fireEvent.click(screen.getByTestId('visual-settings-tab-community-packs'));
    fireEvent.click(await screen.findByTestId('community-pick-local-pack-btn'));
    await waitFor(() => {
      expect(mockVisualStudioBridge.pickCommunityPackArchive).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('community-custom-local-input')).toHaveValue(
        'D:/ExternalPacks/tags.csv',
      );
      expect(screen.getByTestId('community-custom-format-select')).toHaveValue('csv');
    });
    fireEvent.click(screen.getByTestId('community-pack-install-custom-url'));
    await waitFor(() => {
      expect(mockVisualStudioBridge.installCommunityPack).toHaveBeenCalledWith(
        expect.objectContaining({
          packId: 'custom-url',
          localArchivePath: 'D:/ExternalPacks/tags.csv',
          format: 'csv',
          explicitUserConfirmed: true,
        }),
      );
    });
  });

  it('Tab 4 · renders all 6 optional heavy local tools with SHA-256 confirmation download and unbundled auto_mosaics external hook', async () => {
    render(
      <ClosureFluentProvider>
        <StudioDictionarySettingsPage t={t} />
      </ClosureFluentProvider>,
    );

    fireEvent.click(screen.getByTestId('visual-settings-tab-local-tools'));

    expect(await screen.findByTestId('local-tools-not-bundled-banner')).toHaveTextContent(
      '强制 SHA-256 校验',
    );
    for (const meta of OPTIONAL_LOCAL_VISUAL_TOOL_REGISTRY_META) {
      expect(screen.getByTestId(`local-tool-card-${meta.toolId}`)).toBeInTheDocument();
    }

    // auto_mosaics omits redundant disabled double-negative badges while preserving external hook card
    const autoMosaicsCard = screen.getByTestId('local-tool-auto-mosaics-card');
    expect(autoMosaicsCard).toBeInTheDocument();
    expect(autoMosaicsCard).not.toHaveTextContent('未捆绑 · 可选外部本地钩子路径配置');
    expect(autoMosaicsCard).not.toHaveTextContent('未启用');

    // Open explicit confirmation panel for Real-ESRGAN, enter SHA-256 + confirm checkbox -> invokes publishToolDownload
    fireEvent.click(screen.getByTestId('local-tool-download-btn-realesrgan_ncnn_vulkan'));
    const confirmPanel = await screen.findByTestId(
      'local-tool-confirm-panel-realesrgan_ncnn_vulkan',
    );
    expect(confirmPanel).toBeInTheDocument();

    const submitBtn = screen.getByTestId('local-tool-confirm-submit-realesrgan_ncnn_vulkan');
    expect(submitBtn).toBeDisabled();

    fireEvent.change(screen.getByTestId('local-tool-sha-input-realesrgan_ncnn_vulkan'), {
      target: { value: SHA_A },
    });
    fireEvent.click(screen.getByTestId('local-tool-confirm-checkbox-realesrgan_ncnn_vulkan'));
    expect(submitBtn).not.toBeDisabled();
    fireEvent.click(submitBtn);

    await waitFor(() => {
      expect(mockVisualStudioBridge.publishToolDownload).toHaveBeenCalledWith(
        expect.objectContaining({
          explicitUserConfirmed: true,
          descriptor: expect.objectContaining({
            toolId: 'realesrgan_ncnn_vulkan',
            bundledByDefault: false,
            requiresExplicitUserConfirmation: true,
            sha256: SHA_A,
          }),
        }),
      );
    });
  });

  it('Tab 5 · renders all 20 official open-source & community credits with full authors, licenses, and source URLs', async () => {
    render(
      <ClosureFluentProvider>
        <StudioDictionarySettingsPage t={t} />
      </ClosureFluentProvider>,
    );

    fireEvent.click(screen.getByTestId('visual-settings-tab-credits'));

    const creditsList = await screen.findByTestId('visual-credits-list');
    const cards = within(creditsList).getAllByRole('article');
    expect(cards).toHaveLength(20);
    expect(screen.getByTestId('visual-credits-count-badge')).toHaveTextContent('20 / 20');

    // Verify key required attributions across the 20 entries
    expect(creditsList).toHaveTextContent('一般所长');
    expect(creditsList).toHaveTextContent('LBEILC');
    expect(creditsList).toHaveTextContent('monineko');
    expect(creditsList).toHaveTextContent('SuzumiyaAkizuki');
    expect(creditsList).toHaveTextContent('Nya-Foundation');
    expect(creditsList).toHaveTextContent('DominikDoom');
    expect(creditsList).toHaveTextContent('xinntao');
    expect(creditsList).toHaveTextContent('Camais03');
    expect(creditsList).toHaveTextContent('Microsoft');

    // Verify search filter narrows accurately
    fireEvent.change(screen.getByTestId('visual-credits-search-input'), {
      target: { value: 'LBEILC' },
    });
    expect(within(screen.getByTestId('visual-credits-list')).getAllByRole('article')).toHaveLength(
      1,
    );
  });

  it('W9B-QA1-03 · never leaks bare visualSettings.creditsMode_* keys when SQLite rows carry raw prose licenseNotice and non-prefixed packIds', async () => {
    mockVisualStudioBridge.creditsList.mockResolvedValueOnce(
      BUILTIN_VISUAL_CREDIT_ATTRIBUTIONS.map((c, idx) => ({
        id: c.order,
        packId: c.creditId.replace(/^credit-\d+-/, ''),
        name: c.name,
        authors: c.authors.join(' / '),
        sourceUrl: c.sourceUrl,
        licenseSpdx: c.license,
        licenseNotice:
          idx === 0
            ? 'Copyright (c) LBEILC — GPL-3.0-only（依据 AGPLv3 §13 合规集成）'
            : idx === 1
              ? 'Real-ESRGAN BSD-3-Clause upstream binary'
              : idx === 2
                ? 'Camie Tagger GPL-3.0'
                : idx === 3
                  ? 'Kohaku / TIPO Apache-2.0'
                  : idx === 4
                    ? ''
                    : 'Unknown arbitrary upstream notice text',
        scopeSummary: c.distilledContentSummary,
        rail: 'general' as const,
        sortOrder: c.order,
      })),
    );

    const { container } = render(
      <ClosureFluentProvider>
        <StudioDictionarySettingsPage t={t} />
      </ClosureFluentProvider>,
    );

    fireEvent.click(screen.getByTestId('visual-settings-tab-credits'));
    const creditsList = await screen.findByTestId('visual-credits-list');
    expect(within(creditsList).getAllByRole('article')).toHaveLength(20);
    // Strict zero bare i18n keys assertion across all 20 real SQLite-style credit cards
    expect(container.textContent).not.toMatch(/visualSettings\.creditsMode_/);
    expect(container.textContent).not.toMatch(/\bvisualSettings\.[a-zA-Z0-9_]+/);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// 4. CDP QA Rework Regressions (W9B-QA1-08 & W9B-QA1-11)
// ═══════════════════════════════════════════════════════════════════════════════

describe('Wave 9B.3 CDP QA Regressions (W9B-QA1-08 & W9B-QA1-11)', () => {
  it('W9B-QA1-08 · SafeDeleteModal synchronizes top summary with Bucket 7 conflicts, adds blocked-warning colon, and formats backlinks in natural Chinese without raw useId', async () => {
    const staleReport: DeleteImpactReport = {
      target: {
        kind: 'visual_asset',
        id: 'asset-char-protag-sheet',
        label: 'char-protag-sheet',
      },
      basisRevision: 'rev-88',
      exists: true,
      autoCleanableRefs: [],
      reassignableRefs: [],
      hardNarrativeConflicts: [
        {
          scope: 'visual_assets',
          path: 'closure_visual_asset_uses.character-identity-sheet.char-lin.identity_sheet',
          summary:
            '视觉资产正被引用：character-identity-sheet (对象 char-lin, 槽位 identity_sheet)',
          detail: 'useId=use-char-protag-sheet',
        },
      ],
      blockedReason:
        '该视觉资产存在 1 处有效引用（封面/设定卡/场景/图册），已阻止硬删；请先解绑或显式确认强制解绑删除。',
      // Stale backend summary from before visual backlink enrichment (0 vs 1 contradiction!)
      summaryZh:
        '影响扫描完成：发现 0 项硬叙事/锁定冲突、0 项可重绑定引用、0 项可自动级联清理引用（共 0 处）。',
    };

    mockPreviewDeleteImpact.mockResolvedValueOnce(staleReport);

    useSafeDeleteStore.getState().openSafeDelete({
      projectPath: 'C:/Projects/Starfall',
      target: staleReport.target,
    });

    render(
      <ClosureFluentProvider>
        <SafeDeleteModal />
      </ClosureFluentProvider>,
    );

    const visualBucket = await screen.findByTestId('safe-delete-bucket-visual-assets');
    // Top summary must reflect the 1 hard conflict / 1 visual ref (never 0 vs 1 contradiction)
    const topSummary = screen.getByTestId('safe-delete-top-summary');
    expect(topSummary).toHaveTextContent('发现 1 项硬冲突');
    expect(topSummary).toHaveTextContent('含 1 处视觉正典引用');
    expect(topSummary).toHaveTextContent('共 1 处');
    expect(topSummary).not.toHaveTextContent('共 0 处');

    // Blocked warning title has trailing colon separating title from body
    expect(screen.getByTestId('safe-delete-blocked-warning')).toHaveTextContent(
      '检测到锁定或保护阻断：',
    );

    // Bucket 7 displays natural Chinese resolved subject name and strips raw internal useId / targetKind
    expect(visualBucket).toHaveTextContent('林雪夜');
    expect(visualBucket).toHaveTextContent('角色定妆三视图');
    expect(visualBucket).not.toHaveTextContent('useId=');
    expect(visualBucket).not.toHaveTextContent('character-identity-sheet');
    expect(visualBucket).not.toHaveTextContent('identity_sheet');
  });

  it('W9B-QA1-11 · AssetsPanel deduplicates filesystem + SQLite north-realm-base duplicates and AssetsDetailPane hides raw internal stageId badges', async () => {
    const northRealmSha = 'd'.repeat(64);
    const northAsset = makeVisualAsset({
      assetId: 'asset-north-realm',
      sha256: northRealmSha,
      relativePath: 'assets/atlas/north-realm-base.png',
      originKind: 'sketch_to_map',
    });
    const northDupSql = makeVisualAsset({
      assetId: 'asset-north-realm-copy',
      sha256: northRealmSha,
      relativePath: 'assets/images/north-realm-base.png',
      originKind: 'imported',
    });
    const heroAsset = makeVisualAsset({
      assetId: 'asset-hero-01',
      sha256: SHA_A,
      relativePath: 'assets/images/hero-portrait.png',
    });

    mockVisualStudioBridge.assetsList.mockResolvedValueOnce({
      assets: [northAsset, northDupSql, heroAsset],
    });
    (
      window.closureDesktop as unknown as { readDirectory: ReturnType<typeof vi.fn> }
    ).fs.readDirectory.mockResolvedValueOnce([
      { name: 'north-realm-base.png', isDir: false, path: '/north-realm-base.png' },
      { name: 'hero-portrait.png', isDir: false, path: '/hero-portrait.png' },
    ]);

    render(
      <ClosureFluentProvider>
        <AssetsPanel />
      </ClosureFluentProvider>,
    );

    await screen.findByTestId('asset-card-asset-north-realm');
    // Only 1 north-realm-base card should exist (deduplicated across SQLite SHA-256 + filesystem scan)
    expect(screen.getAllByText('north-realm-base')).toHaveLength(1);
    expect(screen.queryByTestId('asset-card-asset-north-realm-copy')).not.toBeInTheDocument();

    // Selecting hero asset softens raw stageId ('stage-young') instead of printing raw ID badge
    fireEvent.click(screen.getByTestId('asset-card-asset-hero-01'));
    const charBacklink = await screen.findByTestId('asset-backlink-item-use-char-1');
    expect(charBacklink).toHaveTextContent('林雪夜');
    expect(charBacklink).toHaveTextContent('阶段版本');
    expect(charBacklink).not.toHaveTextContent('stage-young');
  });

  it('M-P1-39 · deduplicates cross-extension campus-map (.jpg vs .webp) and catches upsertAsset failures safely', async () => {
    const mapAsset = makeVisualAsset({
      assetId: 'asset-campus-map',
      sha256: 'e'.repeat(64),
      relativePath: 'maps/assets/campus-map.jpg',
      originKind: 'imported',
    });
    mockVisualStudioBridge.assetsList.mockResolvedValueOnce({ assets: [mapAsset] });
    (
      window.closureDesktop as unknown as {
        readDirectory: ReturnType<typeof vi.fn>;
        upsertAsset: ReturnType<typeof vi.fn>;
      }
    ).fs.readDirectory.mockResolvedValueOnce([
      { name: 'campus-map.webp', isDir: false, path: '/campus-map.webp' },
      { name: 'cover.webp', isDir: false, path: '/cover.webp' },
    ]);
    (
      window.closureDesktop as unknown as { upsertAsset: ReturnType<typeof vi.fn> }
    ).assets.upsertAsset = vi
      .fn()
      .mockRejectedValueOnce(new Error('FOREIGN KEY constraint failed'));

    render(
      <ClosureFluentProvider>
        <AssetsPanel />
      </ClosureFluentProvider>,
    );

    await screen.findByTestId('asset-card-asset-campus-map');
    // campus-map.webp is deduplicated against maps/assets/campus-map.jpg by extension-less stem
    expect(screen.getAllByText('campus-map')).toHaveLength(1);
    expect(screen.getByText('cover')).toBeInTheDocument();
    // Mixed fallback view never claims "SQLite 注册表已同步"
    expect(screen.getByTestId('assets-registry-sync-badge')).not.toHaveTextContent(
      'SQLite 注册表已同步',
    );
  });
});
