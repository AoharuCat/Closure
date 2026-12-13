import { beforeEach, describe, expect, it } from 'vitest';
import { useAppStore } from '../src/shared/store/appStore';
import { runProjectResets } from '../src/shared/store/resetRegistry';
import type { AtlasHostTarget, WorldMapFocusTarget } from '../src/shared/store/panelsSlice';

const PROJECT_A = '/projects/alpha';

describe('panelsSlice cross-page spatial navigation routing', () => {
  beforeEach(() => {
    localStorage.clear();
    runProjectResets();
    useAppStore.setState({
      activePage: 'overview',
      mainView: 'page',
      agentPanelOpen: false,
      projectTreeOpen: false,
      activeSidebarPanel: 'explorer',
    });
  });

  it('keeps legacy 2-arg openWorldMap shape intact and supports optional temporal/return context', () => {
    const state = useAppStore.getState();
    state.openWorldMap(PROJECT_A, { kind: 'location-card', assetCardId: 'loc-1' });
    expect(useAppStore.getState().worldMapTarget).toEqual({
      projectPath: PROJECT_A,
      requestId: expect.any(Number),
      target: { kind: 'location-card', assetCardId: 'loc-1' },
    });
    expect(useAppStore.getState().atlasReturnOrigin).toBeNull();

    const origin = { page: 'writing' as const, label: 'Writing', contextId: 'ch-12' };
    state.openWorldMap(
      PROJECT_A,
      { kind: 'scene', actualsceneId: 'scene-9' },
      {
        asOfStoryTime: 'T-12',
        asOfChapterOrdinal: 12,
        horizonMode: 'reader',
        returnOrigin: origin,
      },
    );
    origin.label = 'Mutated';

    const next = useAppStore.getState();
    expect(next.activePage).toBe('world_map');
    expect(next.worldMapTarget).toEqual({
      projectPath: PROJECT_A,
      requestId: expect.any(Number),
      target: { kind: 'scene', actualsceneId: 'scene-9' },
      asOfStoryTime: 'T-12',
      asOfChapterOrdinal: 12,
      horizonMode: 'reader',
      returnOrigin: { page: 'writing', label: 'Writing', contextId: 'ch-12' },
    });
    expect(next.atlasReturnOrigin).toEqual({
      page: 'writing',
      label: 'Writing',
      contextId: 'ch-12',
    });
  });

  it('routes rich forward spatial focuses (connection, story-unit-route, asOfStoryTime) with cloning and requestId guard', () => {
    const state = useAppStore.getState();
    const routeRefs = ['loc-a', 'loc-b'];
    const unitFocus: WorldMapFocusTarget = {
      kind: 'story-unit-route',
      phaseId: 'phase-1',
      unitId: 'unit-2',
      locationRefs: routeRefs,
    };

    state.focusWorldMap(PROJECT_A, unitFocus, {
      asOfStoryTime: 42,
      asOfChapterOrdinal: 8,
      horizonMode: 'character',
      viewpointId: 'char-lin',
      returnOrigin: { page: 'outline', label: 'Outline' },
    });
    routeRefs.push('mutated-loc');

    const afterUnit = useAppStore.getState();
    expect(afterUnit.activePage).toBe('world_map');
    expect(afterUnit.worldMapTarget).toBeNull();
    expect(afterUnit.worldMapFocusTarget).toEqual({
      projectPath: PROJECT_A,
      requestId: expect.any(Number),
      focus: {
        kind: 'story-unit-route',
        phaseId: 'phase-1',
        unitId: 'unit-2',
        locationRefs: ['loc-a', 'loc-b'],
      },
      asOfStoryTime: 42,
      asOfChapterOrdinal: 8,
      horizonMode: 'character',
      viewpointId: 'char-lin',
      returnOrigin: { page: 'outline', label: 'Outline' },
    });

    const staleId = afterUnit.worldMapFocusTarget!.requestId;
    state.focusWorldMap(PROJECT_A, {
      kind: 'connection',
      connectionId: 'conn-7',
      fromObjectId: 'obj-1',
      toObjectId: 'obj-2',
    });
    const latest = useAppStore.getState().worldMapFocusTarget!;
    expect(latest.requestId).toBeGreaterThan(staleId);

    // Stale clear must not wipe the newer focus request.
    state.clearWorldMapFocusTarget(staleId);
    expect(useAppStore.getState().worldMapFocusTarget).toBe(latest);
    state.clearWorldMapFocusTarget(latest.requestId);
    expect(useAppStore.getState().worldMapFocusTarget).toBeNull();

    // Location-card focus also populates legacy worldMapTarget for existing AtlasEntryPanel consumers.
    state.focusWorldMap(PROJECT_A, {
      kind: 'location-card',
      assetCardId: 'loc-99',
      mapId: 'map-north',
    });
    expect(useAppStore.getState().worldMapTarget?.target).toEqual({
      kind: 'location-card',
      assetCardId: 'loc-99',
    });
    expect(useAppStore.getState().worldMapFocusTarget?.focus).toEqual({
      kind: 'location-card',
      assetCardId: 'loc-99',
      mapId: 'map-north',
    });
  });

  it('routes reverse navigation from Atlas to host pages (writing, outline, structure, setting, imageStudio, deepInquiry, worldState)', () => {
    const state = useAppStore.getState();
    const cases: Array<{ target: AtlasHostTarget; assertState: () => void }> = [
      {
        target: {
          host: 'writing',
          chapterId: 'ch-5',
          chapterOrdinal: 5,
          locationCardId: 'loc-1',
          asOfStoryTime: 'T-5',
        },
        assertState: () => expect(useAppStore.getState().activePage).toBe('writing'),
      },
      {
        target: { host: 'outline', phaseId: 'phase-2', unitId: 'u-3', episodeId: 'ep-7' },
        assertState: () => expect(useAppStore.getState().activePage).toBe('outline'),
      },
      {
        target: { host: 'structure', sceneId: 'sc-4', chapterOrdinal: 7, locationCardId: 'loc-1' },
        assertState: () => expect(useAppStore.getState().activePage).toBe('structure'),
      },
      {
        target: { host: 'setting', assetCardId: 'loc-1', cardType: 'location' },
        assertState: () => expect(useAppStore.getState().activePage).toBe('setting'),
      },
      {
        target: {
          host: 'imageStudio',
          objectId: 'obj-1',
          objectTitle: 'Frost City',
          storyStateSummary: 'Damaged',
          intent: 'generate-landmark',
        },
        assertState: () => expect(useAppStore.getState().activePage).toBe('image_gen'),
      },
      {
        target: {
          host: 'deepInquiry',
          scenarioId: 'spatial-tactics',
          fromObjectId: 'obj-1',
          toObjectId: 'obj-2',
          objectIds: ['obj-1', 'obj-2'],
        },
        assertState: () => expect(useAppStore.getState().agentPanelOpen).toBe(true),
      },
      {
        target: {
          host: 'worldState',
          subjectId: 'subj-1',
          tableId: 'tbl-garrison',
          asOfChapterOrdinal: 12,
        },
        assertState: () => {
          expect(useAppStore.getState().activeSidebarPanel).toBe('world');
          expect(useAppStore.getState().projectTreeOpen).toBe(true);
        },
      },
    ];

    let prevId = 0;
    for (const item of cases) {
      state.focusWorldMap(
        PROJECT_A,
        { kind: 'object', objectId: 'obj-1' },
        { returnOrigin: { page: 'overview' } },
      );
      state.navigateFromAtlas(PROJECT_A, item.target, {
        sourceMapId: 'map-1',
        sourceObjectId: 'obj-1',
      });
      item.assertState();
      const s = useAppStore.getState();
      expect(s.worldMapTarget).toBeNull();
      expect(s.worldMapFocusTarget).toBeNull();
      expect(s.atlasReturnOrigin).toBeNull();
      expect(s.atlasHostTarget).toEqual({
        projectPath: PROJECT_A,
        requestId: expect.any(Number),
        target: item.target,
        sourceMapId: 'map-1',
        sourceObjectId: 'obj-1',
      });
      expect(s.atlasHostTarget!.requestId).toBeGreaterThan(prevId);
      prevId = s.atlasHostTarget!.requestId;
    }

    // RequestId guard on clearAtlasHostTarget.
    state.clearAtlasHostTarget(prevId - 1);
    expect(useAppStore.getState().atlasHostTarget?.requestId).toBe(prevId);
    state.clearAtlasHostTarget(prevId);
    expect(useAppStore.getState().atlasHostTarget).toBeNull();
  });

  it('supports returnFromAtlas and clears all transient spatial routes on reset / page change without persisting them', () => {
    const state = useAppStore.getState();
    expect(state.returnFromAtlas()).toBe(false);

    state.focusWorldMap(
      PROJECT_A,
      { kind: 'time-slice' },
      { asOfStoryTime: 'T-20', returnOrigin: { page: 'structure', label: 'Structure' } },
    );
    expect(useAppStore.getState().activePage).toBe('world_map');
    expect(state.returnFromAtlas()).toBe(true);
    expect(useAppStore.getState().activePage).toBe('structure');
    expect(useAppStore.getState().worldMapFocusTarget).toBeNull();
    expect(useAppStore.getState().atlasReturnOrigin).toBeNull();

    state.navigateFromAtlas(PROJECT_A, { host: 'writing', chapterId: 'ch-1' });
    state.setActivePage('overview');
    expect(useAppStore.getState().atlasHostTarget).toBeNull();

    state.focusWorldMap(
      PROJECT_A,
      { kind: 'object', objectId: 'obj-5' },
      { returnOrigin: { page: 'writing' } },
    );
    runProjectResets();
    expect(useAppStore.getState().worldMapTarget).toBeNull();
    expect(useAppStore.getState().worldMapFocusTarget).toBeNull();
    expect(useAppStore.getState().atlasHostTarget).toBeNull();
    expect(useAppStore.getState().atlasReturnOrigin).toBeNull();
    expect(localStorage.getItem('closure_worldMapFocusTarget')).toBeNull();
    expect(localStorage.getItem('closure_atlasHostTarget')).toBeNull();
    expect(localStorage.getItem('closure_atlasReturnOrigin')).toBeNull();
  });
});
