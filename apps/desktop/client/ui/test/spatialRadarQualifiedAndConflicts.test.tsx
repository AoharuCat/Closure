import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_WRITING_RULES_CONFIG,
  type AtlasProjectSnapshot,
  type CustomWorldTableSummary,
  type VisualAssetRecord,
} from '@closure/shared-contracts';
import {
  queryQualifiedAtlasCheck,
  queryQualifiedAtlasRoute,
  selectAtlasWritingContext,
} from '../src/shared/api/atlasQualifiedRead';
import { SpatialMiniRadarCard } from '../src/features/writing/referenceDrawer/SpatialMiniRadarCard';
import { WorldSimTablesQuickCard } from '../src/features/writing/referenceDrawer/WorldSimTablesQuickCard';
import { WritingVisualAnchorCard } from '../src/features/writing/referenceDrawer/WritingVisualAnchorCard';
import type { ChapterAlignedReferenceResult } from '../src/features/writing/referenceDrawer/useChapterAlignedReference';
import { useAppStore } from '../src/shared/store/appStore';
import { useVisualStudioStore } from '../src/shared/store/visualStudioStore';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';

const P = '/sandbox-00000';
const ID = '00000';
const ref = (): ChapterAlignedReferenceResult => ({
  hasActiveChapter: true,
  chapterInfo: {
    chapterId: 'ch-1',
    mainlineOrdinal: 1,
    timelinePosition: 1,
    displayNumber: '1',
    chapterKind: 'mainline',
    distributionMode: 'public_platform',
    canonMemoryPolicy: 'canon_mainline',
  },
  horizonMode: 'pre_chapter_baseline',
  setHorizonMode: vi.fn(),
  maxChapterOrdinal: 1,
  maxTimelinePosition: 1,
  dualTrackSanitizedActive: false,
  fullCanonMergeActive: false,
  inSceneCount: 1,
  alignedCharacters: [],
  alignedRelationships: [],
  activeSuppressions: [],
  alignedPropsAndLocations: [
    {
      id: 'loc-a',
      name: '望雪台',
      cardType: 'location',
      inText: true,
      inOutline: true,
      stateSummary: '',
    },
  ],
  pendingPromises: [],
  activeGuardrails: [],
  writingRules: DEFAULT_WRITING_RULES_CONFIG,
  chapterOverrides: {},
  pinnedCardIds: [],
  pinnedPromiseIds: [],
  effectiveRulesSummary: {
    bookDistributionProfile: 'dual_track_hybrid',
    fiveStageStyle: {},
  } as unknown as ChapterAlignedReferenceResult['effectiveRulesSummary'],
  updateChapterOverrides: vi.fn(async () => undefined),
  togglePinnedCard: vi.fn(async () => undefined),
  togglePinnedPromise: vi.fn(async () => undefined),
  reloadWritingRules: vi.fn(async () => undefined),
});
const snap = (): AtlasProjectSnapshot => ({
  hasAtlas: true,
  revision: 2,
  projectId: ID,
  asOfChapterOrdinal: 1,
  domains: [],
  maps: [
    {
      mapId: 'm1',
      title: '北境',
      domainId: 'd1',
      viewKind: 'region',
      hasBaseImage: false,
      objectCount: 3,
      connectionCount: 2,
    },
  ],
  locationBindings: [
    {
      objectId: 'obj-a',
      locationId: 'loc-a',
      title: '望雪台',
      kind: 'settlement',
      domainId: 'd1',
      mapId: 'm1',
      mapTitle: '北境',
      hierarchyPath: ['望雪台'],
      fogVisibility: 'public',
      sceneIds: [],
      neighborCount: 2,
      neighbors: [
        {
          connectionId: 'c1',
          objectId: 'obj-b',
          locationId: 'loc-b',
          title: '青石渡',
          passageKind: 'road',
          direction: 'bidirectional',
          passableStatus: 'open',
          durationLabel: '半日',
        },
        {
          connectionId: 'c2',
          objectId: 'obj-c',
          locationId: 'loc-c',
          title: '断魂关',
          passageKind: 'bridge',
          direction: 'bidirectional',
          passableStatus: 'blocked',
          durationLabel: '一日',
        },
      ],
    },
  ],
  unmappedLocations: [],
  characterPlacements: [],
  collisionAlerts: [],
  territoryOverlays: [],
  fogBindings: [],
  customTableLocationMetrics: [],
  syncInboxCount: 0,
});
const qMock = (val: Record<string, unknown>) => ({
  open: vi.fn(async () => ({ session: { sessionId: 's1', projectId: ID, projectPath: P } })),
  contextOptions: vi.fn(async () => ({
    projectId: ID,
    sourceRevision: 'r',
    mapRevision: 2,
    optionsRevision: 'o1',
    horizons: [
      { id: 'h1', kind: 'before-episode', episodeId: 'e1', chapterId: 'ch-1', ordinal: 0 },
    ],
    times: [{ id: 't1', kind: 'unknown', reason: 'explicit-unknown-time' }],
    viewpoints: [{ id: 'v1', kind: 'reader' }],
    completeness: 'complete',
    diagnostics: [],
    sourceVersions: [],
  })),
  selectContext: vi.fn(async () => ({
    selectionId: 'sel1',
    contextRevision: 'r1',
    scope: { projectId: ID },
  })),
  queryQualified: vi.fn(async () => ({
    selected: { selectionId: 'sel1', contextRevision: 'r1', scope: { projectId: ID } },
    value: val,
  })),
  close: vi.fn(async () => undefined),
  sceneReadback: vi.fn(),
  executeStoryRedo: vi.fn(),
});

describe('Wave #29-A: qualified radar, conflicts, WorldSim quick card & visual anchor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      activePage: 'writing',
      currentProject: {
        projectId: ID,
        name: 'Demo',
        path: P,
        type: 'novel',
        isSandboxShowcase: true,
      },
      atlasSnapshot: snap(),
      atlasSnapshotProjectPath: P,
    });
  });
  afterEach(() => cleanup());

  it('atlasQualifiedRead queries route/check, closes session, and avoids unsafe IPC', async () => {
    const atlas = qMock({
      status: 'satisfied',
      reachable: 'true',
      completeness: 'complete',
      path: ['obj-a', 'obj-b'],
      diagnostics: [],
    });
    (window as unknown as { closureDesktop: unknown }).closureDesktop = { atlas };
    expect(
      await queryQualifiedAtlasRoute({
        projectPath: P,
        fromObjectId: 'obj-a',
        toObjectId: 'obj-b',
        chapterId: 'ch-1',
      }),
    ).toEqual(expect.objectContaining({ reachable: 'true', hops: 1, completeness: 'complete' }));
    expect(atlas.close).toHaveBeenCalledTimes(1);
    expect(atlas.sceneReadback).not.toHaveBeenCalled();
    expect(atlas.executeStoryRedo).not.toHaveBeenCalled();
    atlas.queryQualified.mockResolvedValueOnce({
      selected: { selectionId: 'sel1', contextRevision: 'r1', scope: { projectId: ID } },
      value: {
        status: 'incomplete',
        completeness: 'incomplete',
        structural: { status: 'satisfied', geometryStatus: 'satisfied', findings: [] },
      },
    });
    expect(
      await queryQualifiedAtlasCheck({
        projectPath: P,
        chapterId: 'ch-1',
        baseRevision: 2,
        changes: [{ objectId: 'obj-a', baseVersion: 1, geometry: null }],
      }),
    ).toEqual(expect.objectContaining({ structuralStatus: 'satisfied', findingsCount: 0 }));
    (window as unknown as { closureDesktop: unknown }).closureDesktop = {};
    expect(
      await queryQualifiedAtlasRoute({
        projectPath: P,
        fromObjectId: 'obj-a',
        toObjectId: 'obj-b',
      }),
    ).toBeNull();
  });

  it('SpatialMiniRadarCard renders triangle SVG, rx="3" edge labels, legend, qualified summary & lazy conflict drawer', async () => {
    const atlas = {
      ...qMock({
        status: 'satisfied',
        reachable: 'true',
        completeness: 'complete',
        path: ['obj-a', 'obj-b'],
        diagnostics: [],
      }),
      getSnapshot: vi.fn(async () => snap()),
      listSyncConflicts: vi.fn(async () => ({
        items: [
          {
            id: 'cf-1',
            projectId: ID,
            createdAt: '2026-12-29T00:00:00Z',
            updatedAt: '2026-12-29T00:00:00Z',
            status: 'open',
            reason: 'spatial-conflict',
            summary: '北境通路存在冲突',
            source: {},
            targetIds: ['obj-c'],
            lockedTargetIds: [],
            findings: [],
            diagnostics: [],
          },
        ],
        openCount: 1,
        totalCount: 1,
        updatedAt: '2026-12-29T00:00:00Z',
      })),
      resolveSyncConflict: vi.fn(),
      clearSyncConflicts: vi.fn(),
    };
    (window as unknown as { closureDesktop: unknown }).closureDesktop = { atlas };
    render(
      <ClosureFluentProvider>
        <SpatialMiniRadarCard chapterId="ch-1" reference={ref()} isDemoSandbox />
      </ClosureFluentProvider>,
    );
    const btn = await screen.findByTestId('spatial-mini-radar-conflicts-btn');
    fireEvent.click(screen.getByTestId('spatial-mini-radar-toggle'));
    const svg = screen.getByTestId('spatial-mini-radar-svg');
    expect(svg.getAttribute('data-layout')).toBe('triangle');
    expect(svg.querySelectorAll('[data-edge-label] rect[rx="3"]')).toHaveLength(2);
    expect(
      svg.compareDocumentPosition(screen.getByTestId('spatial-mini-radar-legend')) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId('spatial-mini-radar-qualified')).toBeTruthy());
    fireEvent.click(btn);
    expect(await screen.findByTestId('atlas-sync-conflicts-drawer')).toBeTruthy();
  });

  it('WorldSimTablesQuickCard enforces Fail-Closed dual-track filtering & world_sandbox navigation', async () => {
    const tables: CustomWorldTableSummary[] = [
      {
        tableId: 'tbl-s',
        def: {
          id: 'tbl-s',
          name: '军粮物资',
          category: 'inventory_ledger',
          mode: 'multi_row',
          promptTier: 'compact',
          columns: [],
          invariants: [],
        } as CustomWorldTableSummary['def'],
        rowCount: 4,
        deltaCount: 1,
        updatedAt: '2026-12-29T00:00:00Z',
        latestStoryTime: 1,
      },
    ];
    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      world: { worldCustomTablesList: vi.fn(async () => ({ tables, radar: null })) },
    };
    const uc = [
      { id: 'u-pub', title: '寒潮逼近北境', status: 'active' },
      { id: 'u-r18', title: '受限暗线条目', ratingScope: 'adult_only' as const },
    ];
    const { rerender } = render(
      <ClosureFluentProvider>
        <WorldSimTablesQuickCard
          projectId={ID}
          effectiveRatingTrack="dual_track_public"
          undercurrents={uc}
          isDemoSandbox
        />
      </ClosureFluentProvider>,
    );
    expect(await screen.findByText('军粮物资')).toBeTruthy();
    expect(screen.queryByText('受限暗线条目')).toBeNull();
    rerender(
      <ClosureFluentProvider>
        <WorldSimTablesQuickCard
          projectId={ID}
          effectiveRatingTrack="dual_track_adult"
          undercurrents={uc}
          isDemoSandbox
        />
      </ClosureFluentProvider>,
    );
    expect(screen.getByText('受限暗线条目')).toBeTruthy();
    fireEvent.click(screen.getByTestId('world-sim-quick-open-sandbox'));
    expect(useAppStore.getState().activePage).toBe('world_sandbox');
  });

  it('WritingVisualAnchorCard remains readonly and excludes force_blur / adult_only assets', () => {
    useVisualStudioStore.setState({
      visualAssets: [
        {
          assetId: 'ch-h-blur',
          relativePath: 'a.png',
          blurOverride: 'force_blur',
          rail: 'general',
        } as VisualAssetRecord,
        { assetId: 'ch-h-adult', relativePath: 'b.png', rail: 'adult_only' } as VisualAssetRecord,
      ],
      visualDirectorPlan: null,
      visualDirectorPolicy: 'manual_only',
    });
    render(
      <ClosureFluentProvider>
        <WritingVisualAnchorCard
          projectPath={P}
          projectId={ID}
          effectiveRatingTrack="all_ages"
          alignedCharacters={[
            {
              id: 'ch-h',
              name: '林澈',
              lockMode: 'unlocked',
              inText: true,
              inOutline: true,
              matchedTerms: [],
              stateAtHorizon: '',
              isSanitizedFromInterlude: false,
              masquerades: [],
            },
          ]}
          alignedPropsAndLocations={[]}
        />
      </ClosureFluentProvider>,
    );
    const card = screen.getByTestId('ref-card-visual-anchors');
    expect(card.getAttribute('data-readonly')).toBe('true');
    expect(within(card).queryByRole('img')).toBeNull();
  });

  it('atlasQualifiedRead fails closed for reader mode when no reader horizon/viewpoint matches', async () => {
    const atlas = {
      ...qMock({
        status: 'satisfied',
        reachable: 'true',
        completeness: 'complete',
        path: ['obj-a', 'obj-b'],
      }),
      contextOptions: vi.fn(async () => ({
        projectId: ID,
        sourceRevision: 'r',
        mapRevision: 2,
        optionsRevision: 'o1',
        horizons: [{ id: 'h-whole', kind: 'whole-book-author-plan' }],
        times: [{ id: 't1', kind: 'unknown', reason: 'explicit-unknown-time' }],
        viewpoints: [{ id: 'vp-author', kind: 'author' }],
        completeness: 'complete',
        diagnostics: [],
        sourceVersions: [],
      })),
    };
    (window as unknown as { closureDesktop: unknown }).closureDesktop = { atlas };

    expect(
      await selectAtlasWritingContext({
        projectPath: P,
        chapterId: 'ch-missing',
        horizonMode: 'reader',
      }),
    ).toBeNull();
    expect(await selectAtlasWritingContext({ projectPath: P, horizonMode: 'reader' })).toBeNull();
    expect(atlas.selectContext).not.toHaveBeenCalled();
    expect(atlas.close).toHaveBeenCalledTimes(2);
  });

  it('atlasQualifiedRead selects author-compatible horizon and author viewpoint (never through-published-episode)', async () => {
    const atlas = {
      ...qMock({
        status: 'satisfied',
        reachable: 'true',
        completeness: 'complete',
        path: ['obj-a', 'obj-b'],
      }),
      contextOptions: vi.fn(async (arg: { horizonId?: string }) => ({
        projectId: ID,
        sourceRevision: 'r',
        mapRevision: 2,
        optionsRevision: 'o1',
        horizons: [
          { id: 'h-whole', kind: 'whole-book-author-plan' },
          {
            id: 'h-pub',
            kind: 'through-published-episode',
            episodeId: 'e1',
            chapterId: 'ch-1',
            ordinal: 0,
          },
        ],
        times: [{ id: 't1', kind: 'unknown', reason: 'explicit-unknown-time' }],
        viewpoints:
          arg.horizonId === 'h-whole'
            ? [{ id: 'vp-author', kind: 'author' }]
            : [{ id: 'vp-reader', kind: 'reader' }],
        completeness: 'complete',
        diagnostics: [],
        sourceVersions: [],
      })),
    };
    (window as unknown as { closureDesktop: unknown }).closureDesktop = { atlas };

    const session = await selectAtlasWritingContext({
      projectPath: P,
      chapterId: 'ch-1',
      horizonMode: 'author',
    });
    expect(session).not.toBeNull();
    expect(atlas.selectContext).toHaveBeenCalledWith(
      expect.objectContaining({
        selection: expect.objectContaining({ horizonId: 'h-whole', viewpointId: 'vp-author' }),
      }),
    );
    await session?.close();
  });

  it('atlasQualifiedRead closes session when selectContext returns empty selectionId or aborts mid-flight', async () => {
    const atlas = qMock({ status: 'satisfied', reachable: 'true', completeness: 'complete' });
    atlas.selectContext.mockResolvedValueOnce({
      selectionId: '',
      contextRevision: 'r1',
      scope: { projectId: ID },
    });
    (window as unknown as { closureDesktop: unknown }).closureDesktop = { atlas };

    expect(
      await queryQualifiedAtlasRoute({
        projectPath: P,
        fromObjectId: 'obj-a',
        toObjectId: 'obj-b',
        chapterId: 'ch-1',
      }),
    ).toBeNull();
    expect(atlas.queryQualified).not.toHaveBeenCalled();
    expect(atlas.close).toHaveBeenCalledTimes(1);

    const ac = new AbortController();
    atlas.selectContext.mockImplementationOnce(async () => {
      ac.abort();
      return { selectionId: 'sel-aborted', contextRevision: 'r1', scope: { projectId: ID } };
    });
    expect(
      await selectAtlasWritingContext({
        projectPath: P,
        chapterId: 'ch-1',
        horizonMode: 'reader',
        signal: ac.signal,
      }),
    ).toBeNull();
    expect(atlas.close).toHaveBeenCalledTimes(2);
  });
});
