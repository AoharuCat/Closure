// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MANUSCRIPT_EXPORT_LIMITS,
  createDefaultWritingRulesConfig,
  manuscriptExportSnapshotSchema,
  type ExportVisualPreflightReport,
  type ManuscriptExportSnapshot,
  type VisualAssetRecord,
} from '@closure/shared-contracts';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { ExportDialog, buildEpub3FallbackPackage } from '../src/shared/components/ExportDialog';
import {
  clearCachedWritingRules,
  setCachedWritingRules,
} from '../src/features/writing-rules/writingRulesApi';
import { useAppStore, type ProjectMeta } from '../src/shared/store/appStore';
import { useVisualStudioStore } from '../src/shared/store/visualStudioStore';
import { useToastStore } from '../src/shared/store/toastStore';
import { translate } from '../src/shared/i18n/useI18n';

const PROJ_BASE: ProjectMeta = {
  projectId: '00401',
  name: '封面与双轨预检测试书',
  path: 'C:/fixture/export-cover-preflight',
  type: 'novel',
};

function makeVisualAsset(overrides: Partial<VisualAssetRecord>): VisualAssetRecord {
  return {
    assetId: 'asset-default',
    projectId: PROJ_BASE.projectId!,
    sha256: 'a'.repeat(64),
    relativePath: 'media/visual/default.png',
    mimeType: 'image/png',
    byteLength: 4096,
    width: 512,
    height: 768,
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
    seed: 1,
    deletedAt: null,
    favorite: false,
    createdAt: '2026-11-26T00:00:00.000Z',
    updatedAt: '2026-11-26T00:00:00.000Z',
    ...overrides,
  };
}

function makeSnapshot(projectPath: string, registryId: string): ManuscriptExportSnapshot {
  const work = { namespace: 'project' as const, registryId, workId: 'work-cover-test' };
  const body = '---\norder: 0\n---\n# 第一章 启程\n\n测试正文内容。';
  const byteLength = new TextEncoder().encode(body).length;
  const fileHash = '1'.repeat(64);
  const docHash = '2'.repeat(64);
  const absPath = `${projectPath}/chapters/ch-1.md`;
  return manuscriptExportSnapshotSchema.parse({
    kind: 'manuscript-export-snapshot',
    version: 1,
    captureId: '00000000-0000-4000-8000-000000000401',
    capturedAtMs: 100,
    verifiedAtMs: 101,
    projectPath,
    realProjectPath: projectPath,
    work,
    project: { name: PROJ_BASE.name, type: 'novel', version: 1 },
    document: {
      relativePath: 'project.yaml',
      absolutePath: `${projectPath}/project.yaml`,
      realPath: `${projectPath}/project.yaml`,
      byteLength: 100,
      sha256: docHash,
      sourceRef: {
        work,
        domain: 'project-document',
        sourceId: 'project.yaml',
        clock: 'project-document-version',
        revision: '1',
        contentHash: docHash,
        locator: { kind: 'project-document', key: 'project.yaml' },
      },
    },
    chapters: [
      {
        id: 'ch-1',
        title: '第一章 启程',
        sortOrder: 0,
        body,
        sections: [
          {
            id: 'ch-1-main',
            sortOrder: 0,
            contentFile: 'chapters/ch-1.md',
            content: body,
            proof: {
              relativePath: 'chapters/ch-1.md',
              absolutePath: absPath,
              realPath: absPath,
              byteLength,
              sha256: fileHash,
              sourceRef: {
                work,
                domain: 'chapter-file',
                sourceId: 'ch-1',
                clock: 'chapter-file-sha',
                revision: fileHash,
                contentHash: fileHash,
                locator: { kind: 'chapter-file', key: 'chapters/ch-1.md' },
              },
            },
          },
        ],
      },
    ],
    totalManuscriptBytes: byteLength,
    limits: MANUSCRIPT_EXPORT_LIMITS,
    snapshotSha256: '3'.repeat(64),
  });
}

function makePreflightReport(): ExportVisualPreflightReport {
  return {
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
    estimatedMediaBytes: 1024,
    issues: [],
  };
}

const anchorClick = vi
  .spyOn(HTMLAnchorElement.prototype, 'click')
  .mockImplementation(() => undefined);
const createUrl = vi.fn((_blob: Blob) => 'blob:export-cover-preflight');
const revokeUrl = vi.fn();
const origCreateUrl = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
const origRevokeUrl = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');
Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createUrl });
Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeUrl });

afterAll(() => {
  anchorClick.mockRestore();
  if (origCreateUrl) Object.defineProperty(URL, 'createObjectURL', origCreateUrl);
  if (origRevokeUrl) Object.defineProperty(URL, 'revokeObjectURL', origRevokeUrl);
});

describe('ExportDialog — unregistered project-cover binding & live preflight exportScope parity', () => {
  const initialAppState = useAppStore.getState();

  beforeEach(() => {
    vi.clearAllMocks();
    clearCachedWritingRules();
    localStorage.clear();
    document.documentElement.dataset.motion = 'reduced';
    useToastStore.setState({ toasts: [] });
    useAppStore.setState(initialAppState, true);
    useAppStore.setState({
      currentProject: { ...PROJ_BASE },
      resolvedLocale: 'zh-CN',
      animationEffects: false,
      openFiles: [],
      chaptersMetaPending: false,
      projectDocumentHydrated: true,
      novelChapters: [
        {
          id: 'ch-1',
          title: '第一章 启程',
          sortOrder: 0,
          status: 'draft',
          sections: [{ id: 'ch-1-main', sortOrder: 0, contentFile: 'chapters/ch-1.md' }],
        },
      ],
      creativeFields: {},
    } as never);
    useVisualStudioStore.setState({
      visualAssets: [],
      visualProposals: [],
    });
  });

  afterEach(() => {
    cleanup();
    clearCachedWritingRules();
    useAppStore.setState(initialAppState, true);
  });

  it('uses fixed assetId "project-cover" without borrowing unrelated matchedCoverByName.assetId or dimensions when project.coverImage is unregistered', async () => {
    const preflightMock = vi.fn(async () => makePreflightReport());
    const bundleMock = vi.fn(async (input: Record<string, unknown>) => ({
      ok: true,
      buffer: buildEpub3FallbackPackage({
        title: String(input.title ?? 'test'),
        chapters: (input.chapters as Array<{ id: string; title: string; body: string }>) ?? [],
        exportScope: 'public_only',
      }),
    }));

    const unrelatedCoverAsset = makeVisualAsset({
      assetId: 'asset-unrelated-book-cover-draft',
      relativePath: 'media/visual/old-book-cover-draft.webp',
      mimeType: 'image/webp',
      width: 640,
      height: 960,
    });

    useAppStore.setState({
      currentProject: {
        ...PROJ_BASE,
        coverImage: `${PROJ_BASE.path}/assets/images/unregistered-cover.png`,
      },
    } as never);
    useVisualStudioStore.setState({
      visualAssets: [unrelatedCoverAsset],
    });

    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      fs: {
        captureManuscriptExportSnapshot: vi.fn(async () =>
          makeSnapshot(PROJ_BASE.path, PROJ_BASE.projectId!),
        ),
        assertManuscriptExportSnapshotCurrent: vi.fn(async () => undefined),
        writeFile: vi.fn(async () => true),
      },
      project: {
        syncChaptersMeta: vi.fn(async () => ({ ok: true })),
        saveProjectMeta: vi.fn(async () => ({ ok: true })),
      },
      visualStudio: {
        exportVisualPreflight: preflightMock,
        exportVisualBundle: bundleMock,
      },
    };

    const onClose = vi.fn();
    render(
      <ClosureFluentProvider>
        <ExportDialog onClose={onClose} />
      </ClosureFluentProvider>,
    );

    fireEvent.click(screen.getByRole('radio', { name: 'EPUB 3' }));
    await waitFor(() => expect(preflightMock).toHaveBeenCalled());

    const preflightPayload = preflightMock.mock.calls.at(-1)?.[0] as {
      bindings?: { cover?: Record<string, unknown> };
    };
    expect(preflightPayload?.bindings?.cover).toEqual({
      assetId: 'project-cover',
      relativePath: 'assets/images/unregistered-cover.png',
      adopted: true,
    });
    expect(preflightPayload?.bindings?.cover?.assetId).not.toBe('asset-unrelated-book-cover-draft');
    expect(preflightPayload?.bindings?.cover?.width).toBeUndefined();
    expect(preflightPayload?.bindings?.cover?.height).toBeUndefined();
    expect(preflightPayload?.bindings?.cover?.mimeType).toBeUndefined();

    // Verify actual visual bundle export sends the exact same clean cover binding
    fireEvent.click(screen.getByRole('button', { name: translate('zh-CN', 'export.download') }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));

    const bundlePayload = bundleMock.mock.calls[0]?.[0] as {
      bindings?: { cover?: Record<string, unknown> };
    };
    expect(bundlePayload?.bindings?.cover).toEqual({
      assetId: 'project-cover',
      relativePath: 'assets/images/unregistered-cover.png',
      adopted: true,
    });
  });

  it('still uses matchedCoverByPath metadata when project.coverImage IS registered in visualAssets', async () => {
    const preflightMock = vi.fn(async () => makePreflightReport());
    const registeredCover = makeVisualAsset({
      assetId: 'asset-real-book-cover',
      relativePath: 'assets/images/cover.png',
      mimeType: 'image/png',
      width: 832,
      height: 1216,
    });

    useAppStore.setState({
      currentProject: {
        ...PROJ_BASE,
        coverImage: `${PROJ_BASE.path}/assets/images/cover.png`,
      },
    } as never);
    useVisualStudioStore.setState({
      visualAssets: [registeredCover],
    });

    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      visualStudio: { exportVisualPreflight: preflightMock },
    };

    render(
      <ClosureFluentProvider>
        <ExportDialog onClose={vi.fn()} />
      </ClosureFluentProvider>,
    );

    fireEvent.click(screen.getByTestId('export-include-visuals-switch'));
    await waitFor(() => expect(preflightMock).toHaveBeenCalled());

    const preflightPayload = preflightMock.mock.calls.at(-1)?.[0] as {
      bindings?: { cover?: Record<string, unknown> };
    };
    expect(preflightPayload?.bindings?.cover).toEqual({
      assetId: 'asset-real-book-cover',
      relativePath: 'assets/images/cover.png',
      mimeType: 'image/png',
      width: 832,
      height: 1216,
      adopted: true,
      adultOnly: false,
    });
  });

  it('forwards exportScope and bookDistributionProfile on live visual preflight and keeps dual_track_hybrid full_archive consistent with export', async () => {
    setCachedWritingRules(
      PROJ_BASE.path,
      createDefaultWritingRulesConfig({ bookDistributionProfile: 'dual_track_hybrid' }),
    );
    const preflightMock = vi.fn(async () => makePreflightReport());
    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      visualStudio: { exportVisualPreflight: preflightMock },
    };

    render(
      <ClosureFluentProvider>
        <ExportDialog onClose={vi.fn()} />
      </ClosureFluentProvider>,
    );

    // Enable visuals -> default dual_track_hybrid starts on public_only
    fireEvent.click(screen.getByTestId('export-include-visuals-switch'));
    await waitFor(() => expect(preflightMock).toHaveBeenCalledTimes(1));
    expect(preflightMock.mock.calls.at(-1)?.[0]).toMatchObject({
      projectPath: PROJ_BASE.path,
      exportScope: 'public_only',
      bookDistributionProfile: 'dual_track_hybrid',
      visualOptions: {
        publicOnlyRedaction: true,
        wipePrivatePromptMetadata: true,
      },
    });

    // Switch to full_archive and uncheck publicSafeVisuals -> live preflight updates to full_archive & non-redacted options
    fireEvent.click(screen.getByTestId('export-scope-full-archive'));
    await waitFor(() =>
      expect(preflightMock.mock.calls.at(-1)?.[0]).toMatchObject({
        exportScope: 'full_archive',
        bookDistributionProfile: 'dual_track_hybrid',
      }),
    );

    const publicSafeCheckbox = screen.getByLabelText(
      translate('zh-CN', 'export.visual.publicSafeVisuals'),
    );
    fireEvent.click(publicSafeCheckbox);
    await waitFor(() =>
      expect(preflightMock.mock.calls.at(-1)?.[0]).toMatchObject({
        exportScope: 'full_archive',
        bookDistributionProfile: 'dual_track_hybrid',
        visualOptions: {
          publicOnlyRedaction: false,
          wipePrivatePromptMetadata: false,
        },
      }),
    );

    // Switch back to public_only while checkbox stays unchecked -> preflight enforces Fail-Closed redaction just like handleExport
    fireEvent.click(screen.getByTestId('export-scope-public-only'));
    await waitFor(() =>
      expect(preflightMock.mock.calls.at(-1)?.[0]).toMatchObject({
        exportScope: 'public_only',
        bookDistributionProfile: 'dual_track_hybrid',
        visualOptions: {
          publicOnlyRedaction: true,
          wipePrivatePromptMetadata: true,
        },
      }),
    );
  });
});
