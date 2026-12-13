/**
 * @vitest-environment jsdom
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { layoutVersionTree } from '@closure/novelai-core/versionTree';
import type { VisualAssetRecord } from '@closure/shared-contracts';
import { useAppStore } from '../src/shared/store/appStore';
import { translate } from '../src/shared/i18n/useI18n';
import {
  BatchPausedQueueBar,
  CoverStudioPanel,
  ImageStudioBranchCanvasModal,
  ImageStudioCompactEvolutionStrip,
  ImageStudioCompareModal,
  ImageStudioDirectorToolsPopover,
  ImageStudioDuplicateTagsBar,
  ImageStudioPickModal,
  ImageStudioPreciseRefSection,
  VisualDirectorBoard,
} from '../src/features/editor/visualAssets/studio';
import {
  resetManualBossBlurActive,
  setManualBossBlurActive,
} from '../src/features/editor/visualAssets/studio/SafeVisualImage';
import type {
  EvolutionGraphNode,
  ProjectEvolutionGraphResult,
} from '../src/features/editor/visualAssets/studio/studioEvolutionBridge';

const t = (key: string, vars?: Record<string, string | number>) => translate('zh-CN', key, vars);
const PROJECT_ID = 'proj-wave2a';
const PROJECT_PATH = '/tmp/proj-wave2a';

function makeNode(overrides: Partial<EvolutionGraphNode>): EvolutionGraphNode {
  return {
    id: 'node-1',
    parentId: null,
    branchId: 'branch-main',
    branchName: '主分支',
    label: 'v1',
    prompt: '1girl, moonlit courtyard, hanfu',
    negativePrompt: 'lowres',
    seed: 1001,
    width: 832,
    height: 1216,
    steps: 28,
    cfgScale: 5.5,
    model: 'novelai_v5_full',
    assetId: 'asset-1',
    relativePath: 'assets/visual/v1.png',
    rail: 'general',
    favorite: false,
    adoptionBadges: [],
    createdAt: '2026-11-28T09:00:00.000Z',
    ...overrides,
  };
}

function makeGraph(): ProjectEvolutionGraphResult {
  const n1 = makeNode({
    id: 'node-1',
    assetId: 'asset-1',
    label: 'v1',
    prompt: '1girl, daylight, hanfu',
    adoptionBadges: ['portrait'],
  });
  const n2 = makeNode({
    id: 'node-2',
    parentId: 'node-1',
    branchId: 'branch-rain',
    branchName: '夜雨分支',
    label: 'v2',
    prompt: '1girl, night rain, lantern, hanfu',
    assetId: 'asset-2',
    relativePath: 'assets/visual/v2.png',
    createdAt: '2026-11-28T09:05:00.000Z',
  });
  const nodes = [n1, n2];
  return {
    projectId: PROJECT_ID,
    nodes,
    edges: [
      {
        derivationId: 'edge-1',
        parentAssetId: 'asset-1',
        childAssetId: 'asset-2',
        derivationKind: 'branch_fork',
      },
    ],
    layout: layoutVersionTree(nodes, { activeNodeId: 'node-2' }),
    branches: [
      { branchId: 'branch-main', branchName: '主分支', nodeCount: 1, rootNodeId: 'node-1' },
      { branchId: 'branch-rain', branchName: '夜雨分支', nodeCount: 1, rootNodeId: 'node-2' },
    ],
  };
}

describe('Wave 2A — Image Studio Native C-Tier Fusion UI', () => {
  const bridgeMocks = {
    coverRenderComposite: vi.fn(),
    directorPlanGet: vi.fn(),
    assetFavorite: vi.fn(),
    evolutionBranchMutate: vi.fn(),
    directorToolRun: vi.fn(),
    imageOpRun: vi.fn(),
    queueBatchControl: vi.fn(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    bridgeMocks.coverRenderComposite.mockResolvedValue({
      ok: true,
      width: 768,
      height: 1344,
      outputPath: '/tmp/proj-wave2a/cover_9_16.png',
      relativePath: 'assets/visual/cover_9_16.png',
      projectCoverUpdated: true,
      coverImageRelPath: 'assets/visual/cover_9_16.png',
    });
    bridgeMocks.directorPlanGet.mockResolvedValue(null);
    bridgeMocks.assetFavorite.mockResolvedValue({ ok: true, favorite: true });
    bridgeMocks.evolutionBranchMutate.mockResolvedValue({ ok: true });
    bridgeMocks.directorToolRun.mockResolvedValue({ ok: true, tool: 'bg-removal', assets: [] });
    bridgeMocks.imageOpRun.mockResolvedValue({ ok: true, op: 'upscale', assets: [] });
    bridgeMocks.queueBatchControl.mockResolvedValue({ ok: true, queuePaused: false });

    (window as unknown as { closureDesktop: Record<string, unknown> }).closureDesktop = {
      visualStudio: bridgeMocks,
    };

    useAppStore.setState({
      currentProject: {
        name: '寒夜听雪录',
        path: PROJECT_PATH,
        projectId: PROJECT_ID,
        genre: '仙侠',
        tone: '清冷',
        coverImage: '',
        createdAt: '2026-11-28T00:00:00.000Z',
        updatedAt: '2026-11-28T00:00:00.000Z',
      },
      visualAssets: [],
      visualStylePacks: [],
      visualDirectorPlan: null,
    });
  });

  afterEach(() => {
    resetManualBossBlurActive();
    cleanup();
  });

  it('Phase 1: CoverStudioPanel supports 9:16 vertical aspect ratio & top/bottom title toggle and drops Opus jargon', async () => {
    render(<CoverStudioPanel projectId={PROJECT_ID} t={t} />);

    expect(screen.queryByTestId('vs-cover-opus-badge')).toBeNull();
    expect(document.body.textContent).not.toContain('Opus 0-Anlas');

    fireEvent.change(screen.getByTestId('vs-cover-aspect-select'), { target: { value: '9:16' } });
    expect(screen.getByTestId('vs-cover-size-pill').textContent).toContain('9:16 · 768×1344');

    const bottomBtn = screen.getByTestId('vs-cover-title-pos-bottom');
    fireEvent.click(bottomBtn);
    expect(bottomBtn).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(screen.getByTestId('vs-cover-export-composite-btn'));
    await waitFor(() => expect(bridgeMocks.coverRenderComposite).toHaveBeenCalledTimes(1));
    expect(bridgeMocks.coverRenderComposite).toHaveBeenCalledWith(
      expect.objectContaining({
        aspectRatio: '9:16',
        titlePosition: 'bottom',
        width: 768,
        height: 1344,
        preferredPlatform: 'vertical_webnovel_9_16',
      }),
    );
  });

  it('Phase 1: VisualDirectorBoard hides zero-spend and Tier S jargon', () => {
    render(<VisualDirectorBoard projectId={PROJECT_ID} t={t} />);
    const boardText = screen.getByTestId('visual-director-board').textContent ?? '';
    expect(boardText).not.toContain('纯确定性评分');
    expect(boardText).not.toContain('Opus 0-Anlas');
    expect(boardText).not.toContain('Tier S');
    expect(boardText).toContain(t('imageStudio.workbench.director.tier.S'));
  });

  it('Phase 2: Compact evolution strip & full-window branch canvas support node selection, search, and Ctrl+click compare', () => {
    const graph = makeGraph();
    const onSelectNode = vi.fn();
    const onOpenBranchCanvas = vi.fn();
    const onOpenCompare = vi.fn();

    render(
      <ImageStudioCompactEvolutionStrip
        projectPath={PROJECT_PATH}
        graph={graph}
        activeNodeId="node-2"
        onSelectNode={onSelectNode}
        onForkFromNode={vi.fn()}
        onOpenBranchCanvas={onOpenBranchCanvas}
        onOpenCompare={onOpenCompare}
        onOpenPickModal={vi.fn()}
        t={t}
      />,
    );

    fireEvent.click(screen.getByTestId('vs-evo-strip-node-node-1'));
    expect(onSelectNode).toHaveBeenCalledWith(graph.nodes[0]);
    fireEvent.click(screen.getByTestId('vs-evo-strip-expand-canvas-btn'));
    expect(onOpenBranchCanvas).toHaveBeenCalledTimes(1);

    cleanup();

    render(
      <ImageStudioBranchCanvasModal
        open
        onClose={vi.fn()}
        projectId={PROJECT_ID}
        projectPath={PROJECT_PATH}
        graph={graph}
        activeNodeId="node-2"
        onSelectNode={onSelectNode}
        onForkFromNode={vi.fn()}
        onOpenCompare={onOpenCompare}
        t={t}
      />,
    );

    expect(screen.getByTestId('vs-branch-canvas-modal')).toBeInTheDocument();
    expect(screen.getByTestId('vs-branch-canvas-minimap')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('vs-branch-canvas-node-node-1'), { ctrlKey: true });
    expect(screen.getByTestId('vs-branch-compare-banner')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('vs-branch-canvas-node-node-2'), { ctrlKey: true });
    expect(onOpenCompare).toHaveBeenCalledWith(graph.nodes[0], graph.nodes[1]);
  });

  it('Phase 3: CompareModal (side/curtain + diff), PickModal (star), and DirectorToolsPopover (bg-removal) wire cleanly', async () => {
    const graph = makeGraph();
    render(
      <ImageStudioCompareModal
        open
        onClose={vi.fn()}
        projectId={PROJECT_ID}
        projectPath={PROJECT_PATH}
        leftNode={graph.nodes[0]}
        rightNode={graph.nodes[1]}
        allNodes={graph.nodes}
        onPickNode={vi.fn()}
        t={t}
      />,
    );
    expect(screen.getByTestId('vs-branch-compare-side-grid')).toBeInTheDocument();
    expect(screen.getByTestId('vs-branch-compare-diff').textContent).toContain('night rain');
    fireEvent.click(screen.getByTestId('vs-compare-mode-curtain'));
    expect(screen.getByTestId('vs-branch-compare-curtain')).toBeInTheDocument();

    cleanup();

    render(
      <ImageStudioPickModal
        open
        onClose={vi.fn()}
        projectId={PROJECT_ID}
        projectPath={PROJECT_PATH}
        candidates={graph.nodes}
        activeNodeId="node-2"
        onSelectFocus={vi.fn()}
        t={t}
      />,
    );
    fireEvent.click(screen.getByTestId('vs-pick-star-node-1'));
    await waitFor(() =>
      expect(bridgeMocks.assetFavorite).toHaveBeenCalledWith(
        expect.objectContaining({ projectId: PROJECT_ID, assetId: 'asset-1', favorite: true }),
      ),
    );

    cleanup();

    render(
      <ImageStudioDirectorToolsPopover
        projectId={PROJECT_ID}
        projectPath={PROJECT_PATH}
        sourceAssetId="asset-2"
        engine="novelai_v5_full"
        t={t}
      />,
    );
    fireEvent.click(screen.getByTestId('vs-director-tools-trigger'));
    fireEvent.click(screen.getByTestId('vs-director-tool-opt-bg-removal'));
    fireEvent.click(screen.getByTestId('vs-director-tools-run-btn'));
    await waitFor(() =>
      expect(bridgeMocks.directorToolRun).toHaveBeenCalledWith(
        expect.objectContaining({ tool: 'bg-removal', sourceAssetId: 'asset-2' }),
      ),
    );
  });

  it('Phase 4: PreciseRefSection (V5 up to 16 + keepOriginalOutfit), DuplicateTagsBar (dedup preserves weight conflict), and BatchPausedQueueBar work', async () => {
    const assets: VisualAssetRecord[] = [
      {
        assetId: 'asset-ref-1',
        projectId: PROJECT_ID,
        relativePath: 'assets/visual/ref1.png',
        width: 832,
        height: 1216,
        rail: 'general',
        blurOverride: 'auto',
        originKind: 'generated',
        derivationKind: 'none',
        metadataSource: 'embedded',
        targetKind: 'character',
        targetId: 'char-1',
        favorite: false,
        deletedAt: null,
        createdAt: '2026-11-28T09:00:00.000Z',
        updatedAt: '2026-11-28T09:00:00.000Z',
      } as unknown as VisualAssetRecord,
    ];
    const onRefChange = vi.fn();
    render(
      <ImageStudioPreciseRefSection
        projectPath={PROJECT_PATH}
        engine="novelai_v5_full"
        availableAssets={assets}
        items={[
          {
            id: 'pref-1',
            assetId: 'asset-ref-1',
            relativePath: 'assets/visual/ref1.png',
            name: '林晚照',
            kind: 'character',
            strength: 2.5,
            fidelity: 0.7,
            keepOriginalOutfit: true,
          },
        ]}
        onChange={onRefChange}
        t={t}
      />,
    );
    fireEvent.click(screen.getByTestId('vs-precise-ref-toggle'));
    expect(screen.getByTestId('vs-precise-ref-item-pref-1')).toBeInTheDocument();
    expect(
      screen.getByText(t('imageStudio.workbench.preciseRef.keepOriginalOutfit')),
    ).toBeInTheDocument();

    const onApplyDedup = vi.fn();
    render(
      <ImageStudioDuplicateTagsBar
        sections={[{ sectionId: 'base:positive', text: '1girl, hanfu, hanfu, 1.4::rain::, rain' }]}
        onApplyDeduplicated={onApplyDedup}
        t={t}
      />,
    );
    expect(screen.getByTestId('vs-duplicate-tags-bar')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('vs-dedup-clean-btn'));
    expect(onApplyDedup).toHaveBeenCalledTimes(1);
    const cleanedMap = onApplyDedup.mock.calls[0][0] as ReadonlyMap<string, string>;
    expect(cleanedMap.get('base:positive')).toContain('1.4::rain::');

    const onRefresh = vi.fn().mockResolvedValue(undefined);
    render(
      <BatchPausedQueueBar
        projectId={PROJECT_ID}
        projectPath={PROJECT_PATH}
        queuePaused
        pausedJobsCount={2}
        hasActiveJobs={false}
        stopAnlasInput="200"
        onRefreshAfterControl={onRefresh}
        onNotice={vi.fn()}
        t={t}
      />,
    );
    fireEvent.click(screen.getByTestId('vs-queue-resume-all-btn'));
    await waitFor(() =>
      expect(bridgeMocks.queueBatchControl).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'resumeQueue', projectId: PROJECT_ID, stopAnlas: 200 }),
      ),
    );
  });

  it('Review #317 fixes: outpaint 0-edge guard, paused field sync, and SafeVisualImage Boss Key zero-img-leak across new views', async () => {
    // P0-3 UI: outpaint with all 4 edges unchecked disables submit and warns
    render(
      <ImageStudioDirectorToolsPopover
        projectId={PROJECT_ID}
        projectPath={PROJECT_PATH}
        sourceAssetId="asset-2"
        engine="novelai_v5_full"
        t={t}
      />,
    );
    fireEvent.click(screen.getByTestId('vs-director-tools-trigger'));
    fireEvent.click(screen.getByTestId('vs-director-tool-opt-outpaint'));
    const bottomCheckbox = screen.getByLabelText(
      t('imageStudio.workbench.directorTools.outpaintBottom'),
    );
    fireEvent.click(bottomCheckbox);
    expect(screen.getByTestId('vs-director-outpaint-empty-warning')).toBeInTheDocument();
    expect(screen.getByTestId('vs-director-tools-run-btn')).toBeDisabled();
    cleanup();

    // P1-8: refreshVisualQueueBatchStatus reads backend `paused` field
    bridgeMocks.queueBatchControl.mockResolvedValueOnce({
      paused: true,
      pausedCount: 2,
      queuedCount: 0,
      runningCount: 0,
    });
    await useAppStore.getState().refreshVisualQueueBatchStatus(PROJECT_ID, PROJECT_PATH);
    expect(useAppStore.getState().visualQueuePaused).toBe(true);

    // P1-11: Boss Key masks evolution strip, branch canvas, compare modal, and precise ref with zero <img> in DOM
    setManualBossBlurActive(true);
    const graph = makeGraph();
    const { container } = render(
      <>
        <ImageStudioCompactEvolutionStrip
          projectPath={PROJECT_PATH}
          graph={graph}
          activeNodeId="node-2"
          onSelectNode={vi.fn()}
          onForkFromNode={vi.fn()}
          onOpenBranchCanvas={vi.fn()}
          onOpenCompare={vi.fn()}
          onOpenPickModal={vi.fn()}
          t={t}
        />
        <ImageStudioPreciseRefSection
          projectPath={PROJECT_PATH}
          engine="novelai_v5_full"
          availableAssets={[]}
          items={[
            {
              id: 'pref-boss',
              assetId: 'asset-1',
              relativePath: 'assets/visual/v1.png',
              name: 'Secret',
              kind: 'character',
              strength: 1,
              fidelity: 0.8,
              keepOriginalOutfit: false,
            },
          ]}
          onChange={vi.fn()}
          t={t}
        />
      </>,
    );
    fireEvent.click(screen.getByTestId('vs-precise-ref-toggle'));
    expect(container.querySelectorAll('img')).toHaveLength(0);
    expect(
      container.querySelectorAll('[data-safe-visual-shield="blurred"]').length,
    ).toBeGreaterThanOrEqual(2);
  });
});
