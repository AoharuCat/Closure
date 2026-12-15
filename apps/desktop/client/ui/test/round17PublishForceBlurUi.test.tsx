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

const PROJECT_ID = '00117';
const PROJECT_PATH = 'C:/Synthetic-R17/PublishForceBlur';
const tZh = (key: string, vars?: Record<string, string | number>) => translate('zh-CN', key, vars);
const tEn = (key: string, vars?: Record<string, string | number>) => translate('en-US', key, vars);

function makeAsset(overrides: Partial<VisualAssetRecord>): VisualAssetRecord {
  return {
    assetId: 'asset-default',
    projectId: PROJECT_ID,
    sha256: 'a'.repeat(64),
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
    seed: 101,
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

describe('Round 17 Micro P2 #3 — PublishBundleWorkspace force_blur & publicOnlyRedaction UI filtering', () => {
  const initialState = useAppStore.getState();
  let publishRunMock: ReturnType<typeof vi.fn>;
  let readingProfile: BookDistributionProfile | null;

  beforeEach(() => {
    vi.clearAllMocks();
    cleanup();
    clearCachedWritingRules();
    readingProfile = null;

    publishRunMock = vi.fn(async (input: { request: { sourceAssetIds: string[] } }) => ({
      jobId: 'pub-r17-1',
      projectId: PROJECT_ID,
      artifacts: input.request.sourceAssetIds.map((id) => ({
        artifactId: `art-${id}`,
        sourceAssetId: id,
        outputPath: `${PROJECT_PATH}/exports/visuals/${id}.png`,
      })),
      detachedCount: input.request.sourceAssetIds.length,
      hardlinkedCount: input.request.sourceAssetIds.length,
    }));

    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      visualStudio: {
        publishRun: publishRunMock,
      },
      setting: {
        loadWritingRules: vi.fn(async () =>
          readingProfile
            ? {
                config: createDefaultWritingRulesConfig({
                  bookDistributionProfile: readingProfile,
                }),
              }
            : null,
        ),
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
      novelChapters: [],
      creativeFields: {},
      visualAssets: [
        makeAsset({
          assetId: 'asset-normal-auto',
          relativePath: 'assets/images/normal-auto.png',
          rail: 'general',
          blurOverride: 'auto',
        }),
        makeAsset({
          assetId: 'asset-normal-clear',
          relativePath: 'assets/images/normal-clear.png',
          rail: 'general',
          blurOverride: 'force_clear',
        }),
        makeAsset({
          assetId: 'asset-spoiler-blur',
          relativePath: 'assets/images/spoiler-blur.png',
          rail: 'general',
          blurOverride: 'force_blur',
        }),
        makeAsset({
          assetId: 'asset-adult-cg',
          relativePath: 'assets/images/adult-cg.png',
          rail: 'adult_only',
          blurOverride: 'auto',
        }),
        makeAsset({
          assetId: 'asset-deleted',
          relativePath: 'assets/images/deleted.png',
          rail: 'general',
          blurOverride: 'auto',
          deletedAt: '2026-11-26T00:05:00.000Z',
        }),
      ],
    } as never);
  });

  afterEach(() => {
    cleanup();
    clearCachedWritingRules();
    vi.restoreAllMocks();
    delete (window as unknown as { closureDesktop?: unknown }).closureDesktop;
  });

  it('excludes force_blur, adult_only, and soft-deleted assets on public_serialized (both wipe and restore policies) and passes publicOnlyRedaction/excludeForceBlur context', async () => {
    readingProfile = 'public_serialized';
    setCachedWritingRules(
      PROJECT_PATH,
      createDefaultWritingRulesConfig({ bookDistributionProfile: 'public_serialized' }),
    );

    render(
      <ClosureFluentProvider>
        <PublishBundleWorkspace projectId={PROJECT_ID} projectPath={PROJECT_PATH} t={tZh} />
      </ClosureFluentProvider>,
    );

    // 1. Default policy: wipe_all_for_public_release
    fireEvent.click(screen.getByTestId('vs-run-publish-pipeline-btn'));
    await waitFor(() => expect(publishRunMock).toHaveBeenCalledTimes(1));

    const firstCall = publishRunMock.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(firstCall).toMatchObject({
      projectPath: PROJECT_PATH,
      exportScope: 'public_only',
      bookDistributionProfile: 'public_serialized',
      publicOnlyRedaction: true,
      excludeForceBlur: true,
      request: expect.objectContaining({
        metadataPolicy: 'wipe_all_for_public_release',
        sourceAssetIds: ['asset-normal-auto', 'asset-normal-clear'],
      }),
    });

    // 2. Switching to restore_original_for_archive on public_serialized still stays publicOnly=true
    selectMetadataPolicy('restore_original_for_archive');
    fireEvent.click(screen.getByTestId('vs-run-publish-pipeline-btn'));
    await waitFor(() => expect(publishRunMock).toHaveBeenCalledTimes(2));

    const secondCall = publishRunMock.mock.calls[1]?.[0] as Record<string, unknown>;
    expect(secondCall).toMatchObject({
      exportScope: 'public_only',
      publicOnlyRedaction: true,
      excludeForceBlur: true,
      request: expect.objectContaining({
        metadataPolicy: 'restore_original_for_archive',
        sourceAssetIds: ['asset-normal-auto', 'asset-normal-clear'],
      }),
    });
  });

  it('blocks publishRun with localized error when all active assets are filtered out by force_blur / adult_only in public release', async () => {
    readingProfile = 'public_serialized';
    useAppStore.setState({
      resolvedLocale: 'en-US',
      visualAssets: [
        makeAsset({ assetId: 'asset-only-blur', rail: 'general', blurOverride: 'force_blur' }),
        makeAsset({ assetId: 'asset-only-adult', rail: 'adult_only', blurOverride: 'auto' }),
      ],
    } as never);

    render(
      <ClosureFluentProvider>
        <PublishBundleWorkspace projectId={PROJECT_ID} projectPath={PROJECT_PATH} t={tEn} />
      </ClosureFluentProvider>,
    );

    fireEvent.click(screen.getByTestId('vs-run-publish-pipeline-btn'));
    const notice = await screen.findByTestId('vs-publish-error-notice');
    expect(notice.textContent).toContain(
      translate('en-US', 'imageStudio.workbench.publish.noActiveAssetsError'),
    );
    expect(notice.textContent).not.toMatch(/[\u4e00-\u9fff]/);
    expect(publishRunMock).not.toHaveBeenCalled();
  });

  it('dual_track_hybrid excludes force_blur & adult_only on public_only or wipe policy, and retains them ONLY on full_archive + restore_original_for_archive', async () => {
    readingProfile = 'dual_track_hybrid';
    setCachedWritingRules(
      PROJECT_PATH,
      createDefaultWritingRulesConfig({ bookDistributionProfile: 'dual_track_hybrid' }),
    );

    render(
      <ClosureFluentProvider>
        <PublishBundleWorkspace projectId={PROJECT_ID} projectPath={PROJECT_PATH} t={tZh} />
      </ClosureFluentProvider>,
    );

    await screen.findByTestId('vs-publish-dual-track-guard');

    // (a) public_only + restore_original_for_archive -> still public release -> excludes force_blur & adult_only
    selectMetadataPolicy('restore_original_for_archive');
    fireEvent.click(screen.getByTestId('vs-run-publish-pipeline-btn'));
    await waitFor(() => expect(publishRunMock).toHaveBeenCalledTimes(1));
    expect(publishRunMock.mock.calls[0]?.[0]).toMatchObject({
      exportScope: 'public_only',
      publicOnlyRedaction: true,
      excludeForceBlur: true,
      request: expect.objectContaining({
        metadataPolicy: 'restore_original_for_archive',
        sourceAssetIds: ['asset-normal-auto', 'asset-normal-clear'],
      }),
    });

    // (b) full_archive + wipe_all_for_public_release -> public release policy -> still excludes force_blur & adult_only
    fireEvent.click(screen.getByTestId('vs-publish-scope-full-archive'));
    selectMetadataPolicy('wipe_all_for_public_release');
    fireEvent.click(screen.getByTestId('vs-run-publish-pipeline-btn'));
    await waitFor(() => expect(publishRunMock).toHaveBeenCalledTimes(2));
    expect(publishRunMock.mock.calls[1]?.[0]).toMatchObject({
      exportScope: 'full_archive',
      publicOnlyRedaction: true,
      excludeForceBlur: true,
      request: expect.objectContaining({
        metadataPolicy: 'wipe_all_for_public_release',
        sourceAssetIds: ['asset-normal-auto', 'asset-normal-clear'],
      }),
    });

    // (c) full_archive + restore_original_for_archive -> private full archive -> retains force_blur & adult_only
    selectMetadataPolicy('restore_original_for_archive');
    fireEvent.click(screen.getByTestId('vs-run-publish-pipeline-btn'));
    await waitFor(() => expect(publishRunMock).toHaveBeenCalledTimes(3));
    expect(publishRunMock.mock.calls[2]?.[0]).toMatchObject({
      exportScope: 'full_archive',
      bookDistributionProfile: 'dual_track_hybrid',
      publicOnlyRedaction: false,
      excludeForceBlur: false,
      request: expect.objectContaining({
        metadataPolicy: 'restore_original_for_archive',
        sourceAssetIds: [
          'asset-normal-auto',
          'asset-normal-clear',
          'asset-spoiler-blur',
          'asset-adult-cg',
        ],
      }),
    });
  });

  it('resolves live cold-cache adult_native_r18 profile via resolveLiveExportScope: excludes on wipe_all_for_public_release, retains on restore_original_for_archive', async () => {
    // Cold cache: do NOT call setCachedWritingRules; rely on live writingRules.read IPC
    readingProfile = 'adult_native_r18';

    render(
      <ClosureFluentProvider>
        <PublishBundleWorkspace projectId={PROJECT_ID} projectPath={PROJECT_PATH} t={tZh} />
      </ClosureFluentProvider>,
    );

    // 1. Default wipe_all_for_public_release -> excludes force_blur & adult_only
    fireEvent.click(screen.getByTestId('vs-run-publish-pipeline-btn'));
    await waitFor(() => expect(publishRunMock).toHaveBeenCalledTimes(1));
    expect(publishRunMock.mock.calls[0]?.[0]).toMatchObject({
      exportScope: 'full_archive',
      bookDistributionProfile: 'adult_native_r18',
      publicOnlyRedaction: true,
      excludeForceBlur: true,
      request: expect.objectContaining({
        metadataPolicy: 'wipe_all_for_public_release',
        sourceAssetIds: ['asset-normal-auto', 'asset-normal-clear'],
      }),
    });

    // 2. Switch to restore_original_for_archive -> private archive retains all active assets
    await act(async () => {
      selectMetadataPolicy('restore_original_for_archive');
    });
    fireEvent.click(screen.getByTestId('vs-run-publish-pipeline-btn'));
    await waitFor(() => expect(publishRunMock).toHaveBeenCalledTimes(2));
    expect(publishRunMock.mock.calls[1]?.[0]).toMatchObject({
      exportScope: 'full_archive',
      bookDistributionProfile: 'adult_native_r18',
      publicOnlyRedaction: false,
      excludeForceBlur: false,
      request: expect.objectContaining({
        metadataPolicy: 'restore_original_for_archive',
        sourceAssetIds: [
          'asset-normal-auto',
          'asset-normal-clear',
          'asset-spoiler-blur',
          'asset-adult-cg',
        ],
      }),
    });
  });
});
