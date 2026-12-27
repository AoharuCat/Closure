// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorldChangedEvent, WorldOverview } from '@closure/shared-contracts';
import {
  useWorldStateStore,
  WORLD_EVENT_DEBOUNCE_MS,
  type WorldStateStoreState as WorldStateSlice,
} from '../src/shared/store/worldStateStore';
import { runProjectResets } from '../src/shared/store/resetRegistry';
import type { ActivePage, SidebarPanel } from '../src/shared/store/types';
import { createDomainStoreProxy } from './helpers/domainStoreProxy';

type TestState = WorldStateSlice & {
  currentProject: { projectId?: string; path: string } | null;
  activePage: ActivePage;
  activeSidebarPanel: SidebarPanel;
};

const useTestStore = createDomainStoreProxy<TestState>(
  useWorldStateStore,
  ['currentProject', 'activePage', 'activeSidebarPanel'],
  { currentProject: null, activePage: 'world_sandbox', activeSidebarPanel: 'explorer' },
);

function overviewFixture(): WorldOverview {
  return {
    subjects: [
      {
        id: 'character:hero',
        type: 'character',
        name: 'character:hero',
        firstSeenStoryTime: 1,
        patchCount: 2,
        lastStoryTime: 3,
        axes: ['physical'],
      },
    ],
    anchors: [
      {
        t: 3,
        label: '时点3',
        epRange: 'ep1-01..05',
        subjectCount: 1,
        patchCount: 2,
        axisCounts: { physical: 2, cognitive: 0, emotional: 0, relational: 0, factional: 0 },
      },
    ],
    patchTotal: 2,
    latestT: 3,
  };
}

const worldOverviewSpy = vi.fn(async (): Promise<WorldOverview> => overviewFixture());
const PROJECT_A = { projectId: 'p-a', path: 'C:\\proj\\alpha' };

async function sleepPastDebounce() {
  await new Promise((resolve) => setTimeout(resolve, WORLD_EVENT_DEBOUNCE_MS + 80));
}

beforeEach(async () => {
  (window as any).closureDesktop = {
    world: {
      worldOverview: worldOverviewSpy,
      worldSliceDetail: vi.fn(),
      worldSubjectDetail: vi.fn(),
      onWorldChanged: (_cb: (event: WorldChangedEvent) => void) => () => {},
    },
  };
  await sleepPastDebounce();
  runProjectResets();
  useTestStore.setState({
    worldEventsSubscribed: false,
    worldPanelVisible: false,
    currentProject: null,
    activePage: 'world_sandbox',
  });
  worldOverviewSpy.mockClear();
  worldOverviewSpy.mockImplementation(async () => overviewFixture());
  localStorage.clear();
});

describe('worldState keep-alive 可见性切换', () => {
  it('keep-alive 可见性切换：隐藏期间 world:changed 标脏后重返会刷新 overview、失效 custom tables 并递增 worldDataRevision', async () => {
    useTestStore.setState({ currentProject: PROJECT_A, activePage: 'world_sandbox' });
    await useTestStore.getState().loadWorldOverview();
    useTestStore.setState({
      worldCustomTablesProjectId: 'p-a',
      worldActiveTab: 'undercurrent',
    });
    const revBefore = useTestStore.getState().worldDataRevision;
    worldOverviewSpy.mockClear();

    useTestStore.getState().onWorldPanelVisibility(true);
    await sleepPastDebounce();
    expect(worldOverviewSpy).not.toHaveBeenCalled();

    // Simulate navigating away from kept-alive WorldSandboxPage
    useTestStore.getState().onWorldPanelVisibility(false);
    useTestStore.setState({ activePage: 'overview' });
    useTestStore.getState().handleWorldChanged({
      projectId: 'p-a',
      kind: 'slice-written',
      sliceT: 3,
      subjectIds: ['character:hero'],
    });
    await sleepPastDebounce();
    expect(worldOverviewSpy).not.toHaveBeenCalled();
    expect(useTestStore.getState().worldCustomTablesProjectId).toBeNull();
    expect(useTestStore.getState().worldDataRevision).toBe(revBefore + 1);

    // Return to WorldSandboxPage: visibility false -> true triggers staleness recovery
    useTestStore.setState({ activePage: 'world_sandbox' });
    useTestStore.getState().onWorldPanelVisibility(true);
    await vi.waitFor(() => expect(worldOverviewSpy).toHaveBeenCalledTimes(1));
  });
});
