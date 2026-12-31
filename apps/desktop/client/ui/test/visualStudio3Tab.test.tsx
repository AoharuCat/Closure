import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { VisualAssetRecord } from '@closure/shared-contracts';
import { ImageStudioEditor } from '../src/features/editor/visualAssets/studio/ImageStudioEditor';
import { useAppStore } from '../src/shared/store/appStore';
import { useVisualStudioStore } from '../src/shared/store/visualStudioStore';
import { translate } from '../src/shared/i18n/useI18n';
import { discardCloseSaveParticipants } from '../src/shared/hooks/closeSaveParticipants';

const t = (key: string, vars?: Record<string, string | number>) => translate('zh-CN', key, vars);
const PROJECT_ID = 'proj-w4a-3tab';
const PROJECT_PATH = 'C:/Synthetic-W4A/VisualStudio3Tab';

function makeAsset(id: string, rel: string): VisualAssetRecord {
  return {
    assetId: id,
    projectId: PROJECT_ID,
    sha256: 'c'.repeat(64),
    relativePath: rel,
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
    seed: 7,
    deletedAt: null,
    favorite: false,
    createdAt: '2026-11-24T01:00:00.000Z',
    updatedAt: '2026-11-24T01:00:00.000Z',
  };
}

beforeEach(() => {
  const sampleAssets = [
    makeAsset('asset-before', 'media/visual/before.png'),
    makeAsset('asset-after', 'media/visual/after.png'),
  ];
  const bridge = {
    assetsList: vi.fn(async () => ({ assets: sampleAssets })),
    assetDetail: vi.fn(async () => ({ asset: null, derivationTree: null, backlinks: [] })),
    operationQueue: vi.fn(async () => ({ proposals: [], jobs: [] })),
    stylePackList: vi.fn(async () => ({ projectPacks: [], globalPacks: [], allPacks: [] })),
    directorGetPlan: vi.fn(async () => ({
      projectId: PROJECT_ID,
      policy: 'auto_propose',
      cadencePreset: 'balanced_webnovel',
      plan: null,
    })),
    onJobProgress: vi.fn(() => () => undefined),
  };
  Object.defineProperty(window, 'closureDesktop', {
    configurable: true,
    writable: true,
    value: {
      visualStudio: bridge,
      fs: { readFile: vi.fn(async () => null) },
    },
  });

  useAppStore.setState({
    currentProject: {
      projectId: PROJECT_ID,
      path: PROJECT_PATH,
      name: '三页签测试书',
      type: 'novel',
    } as never,
  });
  useAppStore.setState({
    resolvedLocale: 'zh-CN',
    modelConfig: undefined as never,
    creativeFields: {
      asset_cards: [],
      outline: { phases: [] },
      scene_graph: { nodes: [] },
    } as never,
  });
  useVisualStudioStore.setState({
    visualActiveStudioTab: 'composer',
    visualAssets: sampleAssets,
    visualProposals: [],
    visualJobs: [],
    visualStylePacks: [],
    visualDirectorPlan: null,
    visualCompiledResult: null,
  });
});

afterEach(() => {
  cleanup();
  discardCloseSaveParticipants();
  vi.restoreAllMocks();
});

describe('W4A Visual Studio 5-to-3 Tab convergence', () => {
  it('renders exactly 3 top-level workspace tabs (create, batch, publish) and nests director/cover/evolution inside Tab 1', () => {
    render(<ImageStudioEditor />);

    const primaryBar = screen.getByTestId('vs-primary-tabs');
    const primaryTabs = within(primaryBar).getAllByRole('tab');
    expect(primaryTabs).toHaveLength(3);
    expect(primaryTabs.map((el) => el.getAttribute('data-workspace-tab'))).toEqual([
      'create',
      'batch',
      'publish',
    ]);

    // Tab 1 nests Compose / Director+Cover / Style Evolution subviews
    const createSubTabs = within(screen.getByTestId('vs-create-subview-tabs')).getAllByRole('tab');
    expect(createSubTabs.map((el) => el.getAttribute('data-submode-tab'))).toEqual([
      'compose',
      'director',
      'evolution',
    ]);

    // Switch to Director + Cover subview inside Tab 1
    fireEvent.click(createSubTabs[1]!);
    expect(screen.getByTestId('visual-director-board')).toBeVisible();
    expect(screen.getByTestId('cover-studio-panel')).toBeVisible();

    // Switch to Evolution Lab subview inside Tab 1
    fireEvent.click(createSubTabs[2]!);
    expect(screen.getByTestId('vs-style-evolution-lab')).toBeVisible();

    // Switch to Tab 2 (Batch Queue)
    fireEvent.click(primaryTabs[1]!);
    expect(screen.getByTestId('vs-batch-queue-workspace')).toBeVisible();

    // Switch to Tab 3 (Publish & Delivery + VisualCompareSlider)
    fireEvent.click(primaryTabs[2]!);
    expect(screen.getByTestId('vs-publish-bundle-workspace')).toBeVisible();
    expect(screen.getByTestId('vs-publish-compare-section')).toBeVisible();

    // Returning to Tab 1 remembers last active create subview (evolution)
    fireEvent.click(primaryTabs[0]!);
    expect(screen.getByTestId('vs-style-evolution-lab')).toBeVisible();
  });
});
