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
import {
  ExportDialog,
  buildEpub3FallbackPackage,
  buildExportVisualBindings,
} from '../src/shared/components/ExportDialog';
import {
  clearCachedWritingRules,
  setCachedWritingRules,
} from '../src/features/writing-rules/writingRulesApi';
import { useAppStore, type ProjectMeta } from '../src/shared/store/appStore';
import { useToastStore } from '../src/shared/store/toastStore';
import { translate } from '../src/shared/i18n/useI18n';

const PROJ_META: ProjectMeta = {
  projectId: '00415',
  name: '分卷封面联调测试书',
  path: 'C:/fixture/round15-export-vol',
  type: 'novel',
};

function makeAsset(overrides: Partial<VisualAssetRecord>): VisualAssetRecord {
  return {
    assetId: 'asset-default',
    projectId: PROJ_META.projectId!,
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
    seed: 1,
    deletedAt: null,
    favorite: false,
    createdAt: '2026-11-26T00:00:00.000Z',
    updatedAt: '2026-11-26T00:00:00.000Z',
    ...overrides,
  };
}

function makeSnapshot(
  projectPath: string,
  registryId: string,
  chapters: ReadonlyArray<{ id: string; title: string; body: string }>,
): ManuscriptExportSnapshot {
  const work = { namespace: 'project' as const, registryId, workId: 'work-r15-vol' };
  const docHash = '2'.repeat(64);
  const snapChapters = chapters.map((ch, idx) => {
    const byteLength = new TextEncoder().encode(ch.body).length;
    const fileHash = String(idx + 1).repeat(64);
    const absPath = `${projectPath}/chapters/${ch.id}.md`;
    return {
      id: ch.id,
      title: ch.title,
      sortOrder: idx,
      body: ch.body,
      sections: [
        {
          id: `${ch.id}-main`,
          sortOrder: 0,
          contentFile: `chapters/${ch.id}.md`,
          content: ch.body,
          proof: {
            relativePath: `chapters/${ch.id}.md`,
            absolutePath: absPath,
            realPath: absPath,
            byteLength,
            sha256: fileHash,
            sourceRef: {
              work,
              domain: 'chapter-file' as const,
              sourceId: ch.id,
              clock: 'chapter-file-sha' as const,
              revision: fileHash,
              contentHash: fileHash,
              locator: { kind: 'chapter-file' as const, key: `chapters/${ch.id}.md` },
            },
          },
        },
      ],
    };
  });
  const totalManuscriptBytes = snapChapters.reduce(
    (sum, c) => sum + new TextEncoder().encode(c.body).length,
    0,
  );
  return manuscriptExportSnapshotSchema.parse({
    kind: 'manuscript-export-snapshot',
    version: 1,
    captureId: '00000000-0000-4000-8000-000000000415',
    capturedAtMs: 100,
    verifiedAtMs: 101,
    projectPath,
    realProjectPath: projectPath,
    work,
    project: { name: PROJ_META.name, type: 'novel', version: 1 },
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
    chapters: snapChapters,
    totalManuscriptBytes,
    limits: MANUSCRIPT_EXPORT_LIMITS,
    snapshotSha256: '3'.repeat(64),
  });
}

function makePreflightReport(covered = 2, total = 2): ExportVisualPreflightReport {
  return {
    checkedAtMs: Date.now(),
    readyToExport: true,
    hasCover: true,
    coverDimensions: { width: 832, height: 1216 },
    volumeCoverCoverage: { covered, total },
    chapterIllustrationCount: 0,
    sceneIllustrationCount: 0,
    characterGalleryCount: 0,
    atlasInsertCount: 0,
    redactedHiddenCount: 0,
    estimatedMediaBytes: 2048,
    issues: [],
  };
}

const anchorClick = vi
  .spyOn(HTMLAnchorElement.prototype, 'click')
  .mockImplementation(() => undefined);
const createUrl = vi.fn((_blob: Blob) => 'blob:round15-export-vol');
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

describe('Round 15 [Micro P1-2] ExportDialog volume cover chapterIds bindings', () => {
  const initialAppState = useAppStore.getState();

  beforeEach(() => {
    vi.clearAllMocks();
    clearCachedWritingRules();
    localStorage.clear();
    document.documentElement.dataset.motion = 'reduced';
    useToastStore.setState({ toasts: [] });
    useAppStore.setState(initialAppState, true);
  });

  afterEach(() => {
    cleanup();
    clearCachedWritingRules();
    useAppStore.setState(initialAppState, true);
  });

  it('populates ordered chapterIds via chapterRange, explicit volumeId/phaseId, and episode mappings while strictly scoping to selectedChapters with zero adult chapter leaks', () => {
    const vol1Cover = makeAsset({
      assetId: 'vol1-cover',
      relativePath: 'assets/images/vol1-cover.png',
    });
    const vol2Cover = makeAsset({
      assetId: 'vol-2-cover',
      relativePath: 'assets/images/vol-2-cover.png',
    });
    const vol10Cover = makeAsset({
      assetId: 'vol-10-cover',
      relativePath: 'assets/images/vol-10-cover.png',
    });

    // 1. chapterRange (object + string) + 0-based order, with ch-1 filtered out of selectedChapters
    const byRange = buildExportVisualBindings({
      projectPath: PROJ_META.path,
      visualAssets: [vol10Cover, vol1Cover, vol2Cover],
      creativeFields: {
        outline: {
          phases: [
            { id: 'phase-1', title: '第一卷 寒江初雪', chapterRange: { from: 1, to: 2 } },
            { id: 'phase-2', title: '第二卷 暗潮涌动', chapterRange: '3-4' },
          ],
        },
      },
      novelChapters: [
        { id: 'ch-1', title: '第一章 隐藏序章', order: 0, distributionMode: 'internal_unlocked' },
        { id: 'ch-2', title: '第二章 渡口逢雪', order: 1 },
        { id: 'ch-3', title: '第三章 孤城入夜', order: 2 },
        { id: 'ch-4', title: '第四章 剑鸣长街', order: 3 },
      ],
      // ch-1 was filtered out by dual-track public_only (or deselected)
      selectedChapters: [
        { id: 'ch-2', title: '第二章 渡口逢雪' },
        { id: 'ch-3', title: '第三章 孤城入夜' },
        { id: 'ch-4', title: '第四章 剑鸣长街' },
      ],
      visualProposals: [],
      formatVolumeNumber: (n) => `第${n}卷`,
      publicOnlyRedaction: true,
    }) as {
      cover: unknown;
      volumes: Array<{
        volumeId: string;
        volumeTitle: string;
        chapterIds?: string[];
        cover?: { assetId: string } | null;
      }>;
    };

    // Book cover heuristic must NOT hijack vol1-cover or vol-10-cover
    expect(byRange.cover).toBeNull();
    // vol-10-cover must NOT falsely match volume 1
    expect(byRange.volumes).toHaveLength(2);
    expect(byRange.volumes[0]).toMatchObject({
      volumeId: 'phase-1',
      volumeTitle: '第一卷 寒江初雪',
      chapterIds: ['ch-2'],
      cover: { assetId: 'vol1-cover' },
    });
    expect(byRange.volumes[1]).toMatchObject({
      volumeId: 'phase-2',
      volumeTitle: '第二卷 暗潮涌动',
      chapterIds: ['ch-3', 'ch-4'],
      cover: { assetId: 'vol-2-cover' },
    });
    // Zero leak of filtered-out adult chapter ch-1
    expect(JSON.stringify(byRange)).not.toContain('ch-1');

    // 2. Explicit chapter volumeId/phaseId + phase.episodeIds + episode_outlines.phase_ref
    const byExplicitAndEpisode = buildExportVisualBindings({
      projectPath: PROJ_META.path,
      visualAssets: [vol1Cover, vol2Cover],
      creativeFields: {
        outline: {
          phases: [
            { id: 'vol-alpha', title: '第一卷 启明', episodeIds: ['ep-1'] },
            { id: 'vol-beta', title: '第二卷 终夜' },
          ],
        },
        episode_outlines: [
          { id: 'ep-1', index: 0, title: '集一', chapterId: 'ch-a' },
          { id: 'ep-2', index: 1, title: '集二', phase_ref: 'vol-beta', chapterId: 'ch-c' },
        ],
      },
      novelChapters: [
        { id: 'ch-a', title: '第一章', sortOrder: 0, episodeRefs: ['ep-1'] },
        { id: 'ch-b', title: '第二章', sortOrder: 1, phaseId: 'vol-alpha' },
        { id: 'ch-c', title: '第三章', sortOrder: 2 },
        { id: 'ch-d', title: '第四章', sortOrder: 3, volumeId: 'vol-beta' },
      ],
      selectedChapters: [
        { id: 'ch-a', title: '第一章' },
        { id: 'ch-b', title: '第二章' },
        { id: 'ch-c', title: '第三章' },
        { id: 'ch-d', title: '第四章' },
      ],
      visualProposals: [],
      formatVolumeNumber: (n) => `第${n}卷`,
      publicOnlyRedaction: true,
    }) as {
      volumes: Array<{
        volumeId: string;
        chapterIds?: string[];
        cover?: { assetId: string } | null;
      }>;
    };

    expect(byExplicitAndEpisode.volumes[0]?.chapterIds).toEqual(['ch-a', 'ch-b']);
    expect(byExplicitAndEpisode.volumes[1]?.chapterIds).toEqual(['ch-c', 'ch-d']);

    // 3. Volume whose ONLY chapter is excluded in selectedChapters is omitted (zero leak)
    const allExcludedVol = buildExportVisualBindings({
      projectPath: PROJ_META.path,
      visualAssets: [
        vol1Cover,
        makeAsset({
          assetId: 'vol-2-cover',
          relativePath: 'assets/images/vol-2-cover.png',
          rail: 'adult_only',
        }),
      ],
      creativeFields: {
        outline: {
          phases: [
            { id: 'vol-1', title: '第一卷 公开卷', estimated_chapters: 1 },
            { id: 'vol-2', title: '第二卷 成人番外卷', estimated_chapters: 1 },
          ],
        },
      },
      novelChapters: [
        { id: 'ch-pub', title: '第一章 公开章', sortOrder: 0 },
        {
          id: 'ch-adult',
          title: '第二章 隐藏章',
          sortOrder: 1,
          distributionMode: 'internal_unlocked',
        },
      ],
      selectedChapters: [{ id: 'ch-pub', title: '第一章 公开章' }],
      visualProposals: [],
      formatVolumeNumber: (n) => `第${n}卷`,
      publicOnlyRedaction: true,
    }) as { volumes: Array<{ volumeId: string; chapterIds?: string[] }> };

    expect(allExcludedVol.volumes.map((v) => v.volumeId)).toEqual(['vol-1']);
    expect(allExcludedVol.volumes[0]?.chapterIds).toEqual(['ch-pub']);

    // 4. [P2-4] Explicit unregistered phase coverImage must NOT be hijacked by filename heuristic pickAsset
    const explicitUnregisteredCover = buildExportVisualBindings({
      projectPath: PROJ_META.path,
      visualAssets: [vol1Cover, vol2Cover],
      creativeFields: {
        outline: {
          phases: [
            {
              id: 'vol-1',
              title: '第一卷 自定义封',
              coverImage: `${PROJ_META.path}/assets/images/custom-unregistered-vol1.png`,
              estimated_chapters: 1,
            },
            {
              id: 'vol-2',
              title: '第二卷 注册封',
              coverImage: `${PROJ_META.path}/assets/images/vol-2-cover.png`,
              estimated_chapters: 1,
            },
          ],
        },
      },
      novelChapters: [
        { id: 'ch-1', title: '第一章', sortOrder: 0 },
        { id: 'ch-2', title: '第二章', sortOrder: 1 },
      ],
      selectedChapters: [
        { id: 'ch-1', title: '第一章' },
        { id: 'ch-2', title: '第二章' },
      ],
      visualProposals: [],
      formatVolumeNumber: (n) => `第${n}卷`,
      publicOnlyRedaction: true,
    }) as {
      volumes: Array<{
        volumeId: string;
        chapterIds?: string[];
        cover?: { assetId: string; relativePath: string } | null;
      }>;
    };

    expect(explicitUnregisteredCover.volumes[0]?.cover).toEqual({
      assetId: 'volume-cover-vol-1',
      relativePath: 'assets/images/custom-unregistered-vol1.png',
      adopted: true,
    });
    expect(explicitUnregisteredCover.volumes[1]?.cover).toMatchObject({
      assetId: 'vol-2-cover',
      relativePath: 'assets/images/vol-2-cover.png',
      adopted: true,
    });
  });

  it('sends accurate per-volume chapterIds from ExportDialog across DOCX, PDF, Markdown, and EPUB 3 without leaking filtered adult chapters', async () => {
    setCachedWritingRules(
      PROJ_META.path,
      createDefaultWritingRulesConfig({ bookDistributionProfile: 'dual_track_hybrid' }),
    );

    const vol1Cover = makeAsset({
      assetId: 'vol-1-cover',
      relativePath: 'assets/images/vol-1-cover.png',
      rail: 'general',
    });
    const vol2AdultCover = makeAsset({
      assetId: 'vol-2-cover-r18',
      relativePath: 'assets/images/vol-2-cover-r18.png',
      rail: 'adult_only',
    });

    const snapshotChapters = [
      {
        id: 'ch-1',
        title: '第一章 内部解锁序幕',
        body: '---\norder: 0\ndistribution_mode: internal_unlocked\n---\n# 第一章 内部解锁序幕\n\n内部成人序章内容。',
      },
      {
        id: 'ch-2',
        title: '第二章 青石渡口',
        body: '---\norder: 1\n---\n# 第二章 青石渡口\n\n第一卷公开正文。',
      },
      {
        id: 'ch-3',
        title: '第三章 暗巷来信',
        body: '---\norder: 2\n---\n# 第三章 暗巷来信\n\n第二卷首章公开正文。',
      },
      {
        id: 'ch-4',
        title: '第四章 长夜未央',
        body: '---\norder: 3\n---\n# 第四章 长夜未央\n\n第二卷次章公开正文。',
      },
    ];

    // Set currentProject first so project-change reset listeners settle before hydrating chapters/outline/visualAssets
    useAppStore.setState({ currentProject: { ...PROJ_META } } as never);
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      animationEffects: false,
      openFiles: [],
      chaptersMetaPending: false,
      projectDocumentHydrated: true,
      novelChapters: [
        {
          id: 'ch-1',
          title: '第一章 内部解锁序幕',
          sortOrder: 0,
          status: 'draft',
          distributionMode: 'internal_unlocked',
          sections: [{ id: 'ch-1-main', sortOrder: 0, contentFile: 'chapters/ch-1.md' }],
        },
        {
          id: 'ch-2',
          title: '第二章 青石渡口',
          sortOrder: 1,
          status: 'draft',
          sections: [{ id: 'ch-2-main', sortOrder: 0, contentFile: 'chapters/ch-2.md' }],
        },
        {
          id: 'ch-3',
          title: '第三章 暗巷来信',
          sortOrder: 2,
          status: 'draft',
          sections: [{ id: 'ch-3-main', sortOrder: 0, contentFile: 'chapters/ch-3.md' }],
        },
        {
          id: 'ch-4',
          title: '第四章 长夜未央',
          sortOrder: 3,
          status: 'draft',
          sections: [{ id: 'ch-4-main', sortOrder: 0, contentFile: 'chapters/ch-4.md' }],
        },
      ],
      creativeFields: {
        outline: {
          phases: [
            { id: 'vol-1', title: '第一卷 寒江初雪', estimated_chapters: 2 },
            { id: 'vol-2', title: '第二卷 暗潮涌动', estimated_chapters: 2 },
          ],
        },
      },
      visualAssets: [vol1Cover, vol2AdultCover],
      visualProposals: [],
    } as never);

    const preflightMock = vi.fn(async () => makePreflightReport(1, 2));
    const bundleCalls: Array<Record<string, unknown>> = [];
    const bundleMock = vi.fn(async (input: Record<string, unknown>) => {
      bundleCalls.push(input);
      if (input.format === 'pdf') {
        return { ok: true, html: '<section class="volume-cover-page"></section>' };
      }
      return {
        ok: true,
        buffer: buildEpub3FallbackPackage({
          title: String(input.title ?? 'test'),
          chapters: (input.chapters as Array<{ id: string; title: string; body: string }>) ?? [],
          exportScope: 'public_only',
        }),
      };
    });
    const exportPdfMock = vi.fn(async () => ({ ok: true, outputPath: 'C:/tmp/out.pdf' }));

    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      fs: {
        captureManuscriptExportSnapshot: vi.fn(async () =>
          makeSnapshot(PROJ_META.path, PROJ_META.projectId!, snapshotChapters),
        ),
        assertManuscriptExportSnapshotCurrent: vi.fn(async () => undefined),
        exportManuscriptPdf: exportPdfMock,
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
      system: {
        showItemInFolder: vi.fn(),
      },
    };

    const formatRadioLabels: Array<{ format: 'md' | 'docx' | 'pdf' | 'epub3'; label: string }> = [
      { format: 'md', label: 'MD' },
      { format: 'docx', label: 'DOCX' },
      { format: 'pdf', label: 'PDF' },
      { format: 'epub3', label: 'EPUB 3' },
    ];

    for (const { format, label } of formatRadioLabels) {
      const onClose = vi.fn();
      render(
        <ClosureFluentProvider>
          <ExportDialog onClose={onClose} />
        </ClosureFluentProvider>,
      );

      fireEvent.click(screen.getByRole('radio', { name: label }));
      if (format !== 'epub3') {
        fireEvent.click(screen.getByTestId('export-include-visuals-switch'));
      }
      await waitFor(() => expect(preflightMock).toHaveBeenCalled());

      const latestPreflight = preflightMock.mock.calls.at(-1)?.[0] as {
        bindings?: {
          volumes?: Array<{
            volumeId: string;
            chapterIds?: string[];
            cover?: { assetId: string; adultOnly?: boolean } | null;
          }>;
        };
      };
      expect(latestPreflight.bindings?.volumes).toEqual([
        expect.objectContaining({
          volumeId: 'vol-1',
          chapterIds: ['ch-2'],
          cover: expect.objectContaining({ assetId: 'vol-1-cover', adultOnly: false }),
        }),
        expect.objectContaining({
          volumeId: 'vol-2',
          chapterIds: ['ch-3', 'ch-4'],
          cover: expect.objectContaining({ assetId: 'vol-2-cover-r18', adultOnly: true }),
        }),
      ]);

      fireEvent.click(screen.getByRole('button', { name: translate('zh-CN', 'export.download') }));
      await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));

      const call = bundleCalls.at(-1) as {
        format: string;
        exportScope: string;
        chapters: Array<{ id: string }>;
        visualOptions: { publicOnlyRedaction: boolean; includeVolumeCovers: boolean };
        bindings?: {
          volumes?: Array<{
            volumeId: string;
            chapterIds?: string[];
            cover?: { assetId: string; adultOnly?: boolean } | null;
          }>;
        };
      };
      expect(call.format).toBe(format);
      expect(call.exportScope).toBe('public_only');
      expect(call.visualOptions.publicOnlyRedaction).toBe(true);
      expect(call.visualOptions.includeVolumeCovers).toBe(true);
      expect(call.chapters.map((c) => c.id)).toEqual(['ch-2', 'ch-3', 'ch-4']);
      expect(call.bindings?.volumes).toEqual([
        expect.objectContaining({
          volumeId: 'vol-1',
          chapterIds: ['ch-2'],
          cover: expect.objectContaining({ assetId: 'vol-1-cover', adultOnly: false }),
        }),
        expect.objectContaining({
          volumeId: 'vol-2',
          chapterIds: ['ch-3', 'ch-4'],
          cover: expect.objectContaining({ assetId: 'vol-2-cover-r18', adultOnly: true }),
        }),
      ]);

      cleanup();
    }
  });
});
