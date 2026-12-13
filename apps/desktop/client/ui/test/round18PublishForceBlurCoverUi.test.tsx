// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDefaultWritingRulesConfig,
  type BookDistributionProfile,
  type VisualAssetRecord,
} from '@closure/shared-contracts';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { PublishBundleWorkspace } from '../src/features/editor/visualAssets/studio/PublishBundleWorkspace';
import { useAppStore } from '../src/shared/store/appStore';
import { translate } from '../src/shared/i18n/useI18n';
import {
  clearCachedWritingRules,
  setCachedWritingRules,
} from '../src/features/writing-rules/writingRulesApi';

const PROJECT_ID = '00118';
const PROJECT_PATH = 'C:/Synthetic-R18/PublishCoverAvatarBlur';
const tZh = (key: string, vars?: Record<string, string | number>) => translate('zh-CN', key, vars);

function makeAsset(overrides: Partial<VisualAssetRecord>): VisualAssetRecord {
  return {
    assetId: 'asset-default',
    projectId: PROJECT_ID,
    sha256: 'b'.repeat(64),
    relativePath: 'assets/images/default.png',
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
    seed: 202,
    deletedAt: null,
    favorite: false,
    createdAt: '2026-11-26T00:00:00.000Z',
    updatedAt: '2026-11-26T00:00:00.000Z',
    ...overrides,
  };
}

function selectMetadataPolicy(
  value: 'wipe_all_for_public_release' | 'restore_original_for_archive',
) {
  const radioGroup = screen.getByTestId('vs-metadata-policy-radio');
  const input = radioGroup.querySelector<HTMLInputElement>(`input[value="${value}"]`);
  expect(input).not.toBeNull();
  fireEvent.click(input!);
}

describe('Round 18 [Micro P1 #3] — PublishBundleWorkspace cover & poster avatar force_blur / adult_only filtering', () => {
  const initialState = useAppStore.getState();
  let runPreflightMock: ReturnType<typeof vi.fn>;
  let exportBundleMock: ReturnType<typeof vi.fn>;
  let exportPosterMock: ReturnType<typeof vi.fn>;
  let readingProfile: BookDistributionProfile | null;

  beforeEach(() => {
    vi.clearAllMocks();
    cleanup();
    clearCachedWritingRules();
    readingProfile = 'public_serialized';

    runPreflightMock = vi.fn(async () => ({
      checkedAtMs: Date.now(),
      readyToExport: true,
      hasCover: true,
      coverDimensions: { width: 832, height: 1216 },
      volumeCoverCoverage: { covered: 0, total: 0 },
      chapterIllustrationCount: 0,
      sceneIllustrationCount: 0,
      characterGalleryCount: 0,
      atlasInsertCount: 0,
      redactedHiddenCount: 0,
      estimatedMediaBytes: 0,
      issues: [],
    }));
    exportBundleMock = vi.fn(async () => ({
      ok: true,
      format: 'epub3',
      mimeType: 'application/epub+zip',
      suggestedFileName: 'book.epub',
      embeddedAssetCount: 1,
      outputPath: `${PROJECT_PATH}/exports/book.epub`,
    }));
    exportPosterMock = vi.fn(async () => ({
      ok: true,
      packId: 'poster-r18',
      outputPath: `${PROJECT_PATH}/assets/images/posters/poster-r18.png`,
      redactedSecretCount: 0,
    }));

    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      visualStudio: {
        exportVisualBundle: exportBundleMock,
        publishExportPoster: exportPosterMock,
      },
      writingRules: {
        read: vi.fn(async () =>
          readingProfile
            ? {
                config: createDefaultWritingRulesConfig({
                  bookDistributionProfile: readingProfile,
                }),
              }
            : null,
        ),
      },
      fs: {
        readFile: vi.fn(async () => '第一章公开正文内容。'),
      },
    };

    useAppStore.setState(initialState, true);
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: {
        projectId: PROJECT_ID,
        name: '霜城密卷',
        path: PROJECT_PATH,
        type: 'novel',
      },
    } as never);
    useAppStore.setState({
      visualOptionalTools: [],
      visualAuthoritativeAllowAdult: false,
      projectWritingRulesByPath: {},
      novelChapters: [
        {
          id: 'ch-1',
          title: '第一章',
          sections: [{ id: 'sec-1', sortOrder: 0, contentFile: 'chapters/ch-1.md' }],
        },
      ],
      creativeFields: {
        asset_cards: [
          { id: 'char-blur', type: 'character', name: '隐秘角色', aliases: [] },
          { id: 'char-safe', type: 'character', name: '公开角色', aliases: [] },
          { id: 'char-adult', type: 'character', name: '暗轨角色', aliases: [] },
        ],
      },
      runVisualExportPreflight: runPreflightMock,
    } as never);
  });

  afterEach(() => {
    cleanup();
    clearCachedWritingRules();
    vi.restoreAllMocks();
    delete (window as unknown as { closureDesktop?: unknown }).closureDesktop;
  });

  it('skips force_blur & adult_only covers on public export and falls back to safe cover', async () => {
    readingProfile = 'public_serialized';
    setCachedWritingRules(
      PROJECT_PATH,
      createDefaultWritingRulesConfig({ bookDistributionProfile: 'public_serialized' }),
    );

    useAppStore.setState({
      currentProject: {
        projectId: PROJECT_ID,
        name: '霜城密卷',
        path: PROJECT_PATH,
        type: 'novel',
        coverImage: 'assets/images/covers/blur-cover.png',
      },
    } as never);
    useAppStore.setState({
      novelChapters: [
        {
          id: 'ch-1',
          title: '第一章',
          sections: [{ id: 'sec-1', sortOrder: 0, contentFile: 'chapters/ch-1.md' }],
        },
      ],
      visualAssets: [
        makeAsset({
          assetId: 'cover-blur-primary',
          relativePath: 'assets/images/covers/blur-cover.png',
          rail: 'general',
          blurOverride: 'force_blur',
          originKind: 'poster_export',
        }),
        makeAsset({
          assetId: 'cover-adult-secondary',
          relativePath: 'assets/images/covers/adult-cover.png',
          rail: 'adult_only',
          blurOverride: 'auto',
          originKind: 'poster_export',
        }),
        makeAsset({
          assetId: 'cover-safe-fallback',
          relativePath: 'assets/images/covers/safe-cover.png',
          rail: 'general',
          blurOverride: 'auto',
          originKind: 'poster_export',
        }),
      ],
    } as never);

    render(
      <ClosureFluentProvider>
        <PublishBundleWorkspace projectId={PROJECT_ID} projectPath={PROJECT_PATH} t={tZh} />
      </ClosureFluentProvider>,
    );

    fireEvent.click(screen.getByTestId('vs-export-preflight-btn'));
    await waitFor(() => expect(runPreflightMock).toHaveBeenCalledTimes(1));
    expect(runPreflightMock.mock.calls[0]?.[0]).toMatchObject({
      bindings: {
        cover: expect.objectContaining({
          assetId: 'cover-safe-fallback',
          relativePath: 'assets/images/covers/safe-cover.png',
          adultOnly: false,
        }),
      },
    });

    fireEvent.click(screen.getByTestId('vs-export-epub-btn'));
    await waitFor(() => expect(exportBundleMock).toHaveBeenCalledTimes(1));
    expect(exportBundleMock.mock.calls[0]?.[0]).toMatchObject({
      bindings: {
        cover: expect.objectContaining({
          assetId: 'cover-safe-fallback',
          relativePath: 'assets/images/covers/safe-cover.png',
        }),
      },
    });
  });

  it('omits cover (never falls back to blocked project.coverImage) when the only cover is force_blur or adult_only in public export', async () => {
    readingProfile = 'public_serialized';
    setCachedWritingRules(
      PROJECT_PATH,
      createDefaultWritingRulesConfig({ bookDistributionProfile: 'public_serialized' }),
    );

    useAppStore.setState({
      currentProject: {
        projectId: PROJECT_ID,
        name: '霜城密卷',
        path: PROJECT_PATH,
        type: 'novel',
        coverImage: 'assets/images/covers/only-blur.png',
      },
    } as never);
    useAppStore.setState({
      visualAssets: [
        makeAsset({
          assetId: 'cover-only-blur',
          relativePath: 'assets/images/covers/only-blur.png',
          rail: 'general',
          blurOverride: 'force_blur',
          originKind: 'poster_export',
        }),
      ],
    } as never);

    render(
      <ClosureFluentProvider>
        <PublishBundleWorkspace projectId={PROJECT_ID} projectPath={PROJECT_PATH} t={tZh} />
      </ClosureFluentProvider>,
    );

    fireEvent.click(screen.getByTestId('vs-export-preflight-btn'));
    await waitFor(() => expect(runPreflightMock).toHaveBeenCalledTimes(1));
    const callArg = runPreflightMock.mock.calls[0]?.[0] as { bindings?: { cover?: unknown } };
    expect(callArg.bindings?.cover).toBeUndefined();
  });

  it('retains force_blur cover ONLY in private full_archive + restore_original_for_archive on dual_track_hybrid, and blocks it on public_only or wipe policy', async () => {
    readingProfile = 'dual_track_hybrid';
    setCachedWritingRules(
      PROJECT_PATH,
      createDefaultWritingRulesConfig({ bookDistributionProfile: 'dual_track_hybrid' }),
    );

    useAppStore.setState({
      currentProject: {
        projectId: PROJECT_ID,
        name: '双轨密卷',
        path: PROJECT_PATH,
        type: 'novel',
        coverImage: 'assets/images/covers/blur-cover.png',
      },
    } as never);
    useAppStore.setState({
      visualAssets: [
        makeAsset({
          assetId: 'cover-blur-hyb',
          relativePath: 'assets/images/covers/blur-cover.png',
          rail: 'general',
          blurOverride: 'force_blur',
          originKind: 'poster_export',
        }),
        makeAsset({
          assetId: 'cover-safe-hyb',
          relativePath: 'assets/images/covers/safe-cover.png',
          rail: 'general',
          blurOverride: 'auto',
          originKind: 'poster_export',
        }),
      ],
    } as never);

    render(
      <ClosureFluentProvider>
        <PublishBundleWorkspace projectId={PROJECT_ID} projectPath={PROJECT_PATH} t={tZh} />
      </ClosureFluentProvider>,
    );

    await screen.findByTestId('vs-publish-dual-track-guard');

    // (a) full_archive + wipe_all_for_public_release -> still public release -> picks safe fallback cover
    fireEvent.click(screen.getByTestId('vs-publish-scope-full-archive'));
    fireEvent.click(screen.getByTestId('vs-export-preflight-btn'));
    await waitFor(() => expect(runPreflightMock).toHaveBeenCalledTimes(1));
    expect(runPreflightMock.mock.calls[0]?.[0]).toMatchObject({
      bindings: { cover: expect.objectContaining({ assetId: 'cover-safe-hyb' }) },
    });

    // (b) full_archive + restore_original_for_archive -> private full archive -> retains force_blur cover
    await act(async () => {
      selectMetadataPolicy('restore_original_for_archive');
    });
    fireEvent.click(screen.getByTestId('vs-export-preflight-btn'));
    await waitFor(() => expect(runPreflightMock).toHaveBeenCalledTimes(2));
    expect(runPreflightMock.mock.calls[1]?.[0]).toMatchObject({
      bindings: { cover: expect.objectContaining({ assetId: 'cover-blur-hyb' }) },
    });
  });

  it('handleExportPoster filters force_blur avatars on public release and retains them on private full archive', async () => {
    readingProfile = 'dual_track_hybrid';
    setCachedWritingRules(
      PROJECT_PATH,
      createDefaultWritingRulesConfig({ bookDistributionProfile: 'dual_track_hybrid' }),
    );

    useAppStore.setState({
      visualAssets: [
        makeAsset({
          assetId: 'avatar-blur',
          relativePath: 'assets/images/char-blur.png',
          rail: 'general',
          blurOverride: 'force_blur',
        }),
        makeAsset({
          assetId: 'avatar-safe',
          relativePath: 'assets/images/char-safe.png',
          rail: 'general',
          blurOverride: 'auto',
        }),
        makeAsset({
          assetId: 'avatar-adult',
          relativePath: 'assets/images/char-adult.png',
          rail: 'adult_only',
          blurOverride: 'auto',
        }),
      ],
    } as never);

    const studioUses = [
      { assetId: 'avatar-blur', target: { kind: 'character-avatar', subjectId: 'char-blur' } },
      { assetId: 'avatar-safe', target: { kind: 'character-avatar', subjectId: 'char-safe' } },
      { assetId: 'avatar-adult', target: { kind: 'character-portrait', subjectId: 'char-adult' } },
    ];

    render(
      <ClosureFluentProvider>
        <PublishBundleWorkspace
          projectId={PROJECT_ID}
          projectPath={PROJECT_PATH}
          studioUses={studioUses as never}
          t={tZh}
        />
      </ClosureFluentProvider>,
    );

    await screen.findByTestId('vs-publish-dual-track-guard');

    // 1. Default public_only + wipe_all_for_public_release -> excludes force_blur AND adult_only avatars
    fireEvent.click(screen.getByTestId('vs-export-poster-btn'));
    await waitFor(() => expect(exportPosterMock).toHaveBeenCalledTimes(1));
    const pubPayload = exportPosterMock.mock.calls[0]?.[0] as {
      exportScope?: string;
      slots: Array<{ subjectId: string; assetId: string | null; avatarMode: string }>;
      nodes: Array<{ id: string; avatar?: unknown }>;
    };
    expect(pubPayload.exportScope).toBe('public_only');
    expect(pubPayload.slots.find((s) => s.subjectId === 'char-blur')).toMatchObject({
      assetId: null,
      avatarMode: 'text_only',
    });
    expect(pubPayload.nodes.find((n) => n.id === 'char-blur')?.avatar).toBeUndefined();
    expect(pubPayload.slots.find((s) => s.subjectId === 'char-adult')).toMatchObject({
      assetId: null,
      avatarMode: 'text_only',
    });
    expect(pubPayload.slots.find((s) => s.subjectId === 'char-safe')).toMatchObject({
      assetId: 'avatar-safe',
      avatarMode: 'authored',
    });

    // 2. full_archive + wipe_all_for_public_release -> still excludes force_blur avatar!
    fireEvent.click(screen.getByTestId('vs-publish-scope-full-archive'));
    fireEvent.click(screen.getByTestId('vs-export-poster-btn'));
    await waitFor(() => expect(exportPosterMock).toHaveBeenCalledTimes(2));
    const fullWipePayload = exportPosterMock.mock.calls[1]?.[0] as {
      exportScope?: string;
      slots: Array<{ subjectId: string; assetId: string | null; avatarMode: string }>;
    };
    expect(fullWipePayload.exportScope).toBe('full_archive');
    expect(fullWipePayload.slots.find((s) => s.subjectId === 'char-blur')).toMatchObject({
      assetId: null,
      avatarMode: 'text_only',
    });
    expect(fullWipePayload.slots.find((s) => s.subjectId === 'char-adult')).toMatchObject({
      assetId: 'avatar-adult',
      avatarMode: 'authored',
    });

    // 3. full_archive + restore_original_for_archive -> private full archive retains force_blur avatar!
    await act(async () => {
      selectMetadataPolicy('restore_original_for_archive');
    });
    fireEvent.click(screen.getByTestId('vs-export-poster-btn'));
    await waitFor(() => expect(exportPosterMock).toHaveBeenCalledTimes(3));
    const archivePayload = exportPosterMock.mock.calls[2]?.[0] as {
      exportScope?: string;
      slots: Array<{ subjectId: string; assetId: string | null; avatarMode: string }>;
    };
    expect(archivePayload.exportScope).toBe('full_archive');
    expect(archivePayload.slots.find((s) => s.subjectId === 'char-blur')).toMatchObject({
      assetId: 'avatar-blur',
      avatarMode: 'authored',
    });
  });
});
