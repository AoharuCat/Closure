import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sceneGraphSchema, type AssetCard } from '@closure/shared-contracts';
import { AtlasSceneEntry } from '../src/features/atlas/AtlasCardEntry';
import { CommandPalette } from '../src/features/command-palette/CommandPalette';
import { CardForm } from '../src/features/setting/CardForm';
import { SideNav } from '../src/features/side-nav/SideNav';
import { SceneDetailPane } from '../src/features/structure/SceneDetailPane';
import {
  resetSceneDetailPaneState,
  setSceneDetailPaneTab,
} from '../src/features/structure/sceneDetailPaneState';
import { translate } from '../src/shared/i18n/useI18n';
import { useAppStore } from '../src/shared/store/appStore';
import { useStructureStore } from '../src/shared/store/structureStore';
import { runProjectResets } from '../src/shared/store/resetRegistry';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';

// Exercise actual entry components, the composed store and its installed project
// reset subscription. Scene data is a UI fixture, not native qualification proof.
const project = {
  projectId: 'atlas-entry-a',
  name: 'A',
  path: '/private/atlas-entry-a',
  type: 'novel' as const,
};
const other = { ...project, projectId: 'atlas-entry-b', name: 'B', path: '/private/atlas-entry-b' };
const card: AssetCard = {
  id: 'location-id-17',
  name: 'Same name',
  type: 'location',
  status: 'draft',
  tags: [],
  relationships: [],
  sourceRefs: [],
};
const locationTarget = { kind: 'location-card' as const, assetCardId: card.id };
function mount(element: React.ReactNode) {
  return render(<ClosureFluentProvider>{element}</ClosureFluentProvider>);
}

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  useAppStore.setState({ currentProject: null });
  runProjectResets();
  useAppStore.setState({ currentProject: project });
  useAppStore.setState({
    resolvedLocale: 'en-US',
    activePage: 'setting',
    mainView: 'page',
    paletteOpen: false,
    worldMapTarget: null,
    characterGraphTarget: null,
  });
  resetSceneDetailPaneState();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('world map entry', () => {
  it('activates the actual library navigation next to the relationship graph', () => {
    useAppStore.getState().openWorldMap(project.path, locationTarget);
    const selected = vi.fn();
    mount(<SideNav onSelectPage={selected} />);
    const entry = screen.getByRole('button', { name: 'World atlas' });
    const graph = screen.getByRole('button', { name: 'Character relationships' });
    expect(graph.closest('.icon-rail-slot')?.parentElement?.nextElementSibling).toBe(
      entry.closest('.icon-rail-slot')?.parentElement,
    );
    fireEvent.click(entry);
    expect(entry).toHaveAttribute('aria-current', 'page');
    expect(useAppStore.getState()).toMatchObject({
      activePage: 'world_map',
      mainView: 'page',
      worldMapTarget: null,
    });
    expect(selected).toHaveBeenCalledTimes(1);
  });

  it('activates the actual command palette map search result', async () => {
    useAppStore.setState({ paletteOpen: true, paletteMode: 'commands', mainView: 'files' });
    mount(<CommandPalette />);
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'atlas' } });
    fireEvent.click(await screen.findByRole('option', { name: 'World atlas' }));
    expect(useAppStore.getState()).toMatchObject({
      activePage: 'world_map',
      mainView: 'page',
      paletteOpen: false,
      worldMapTarget: null,
    });
  });

  it('opens the exact location card ID with no map or relationship prerequisite', () => {
    const save = vi.fn();
    mount(<CardForm card={card} onSave={save} />);
    fireEvent.click(screen.getByRole('button', { name: 'Open in map' }));
    const state = useAppStore.getState();
    expect(state).toMatchObject({ activePage: 'world_map', mainView: 'page' });
    expect(state.worldMapTarget).toEqual({
      projectPath: project.path,
      requestId: expect.any(Number),
      target: locationTarget,
    });
    expect(save).not.toHaveBeenCalled();
    expect(card.relationships).toEqual([]);
  });

  it('keeps location navigation available on a read-only card', () => {
    mount(<CardForm card={card} onSave={vi.fn()} readOnly />);
    expect(screen.getByRole('button', { name: 'Open in map' })).toBeEnabled();
  });

  it('does not expose the location action on a character card', () => {
    mount(<CardForm card={{ ...card, type: 'character' }} onSave={vi.fn()} />);
    expect(screen.queryByRole('button', { name: 'Open in map' })).toBeNull();
  });

  it('disables both entry actions without a selected project', () => {
    useAppStore.setState({ currentProject: null });
    mount(
      <>
        <CardForm card={card} onSave={vi.fn()} />
        <AtlasSceneEntry actualsceneId="scene-id-23" />
      </>,
    );
    expect(screen.getByRole('button', { name: 'Open in map' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'View scene in map' })).toBeDisabled();
    expect(useAppStore.getState().worldMapTarget).toBeNull();
  });

  it('routes the actual typed scene from the existing detail reference tab', () => {
    const sceneId = 'native-scene-id-23';
    const graph = sceneGraphSchema.parse({
      lines: [{ id: 'main', name: 'Main', topology_role: 'converging', is_main_thread: true }],
      nodes: [
        {
          id: sceneId,
          title: 'Different title',
          lineTags: ['main'],
          storyTime: 41,
          role: 'normal',
          presentationOrder: { chapter: 7, pos: 3 },
        },
      ],
      edges: [],
    });
    useAppStore.setState({ creativeFields: { scene_graph: graph } });
    useStructureStore.setState({ selectedNodeId: sceneId });
    setSceneDetailPaneTab('reference');
    mount(<SceneDetailPane />);
    fireEvent.click(screen.getByRole('button', { name: 'View scene in map' }));
    expect(useAppStore.getState().worldMapTarget).toEqual({
      projectPath: project.path,
      requestId: expect.any(Number),
      target: { kind: 'scene', actualsceneId: sceneId },
    });
  });

  it('issues fresh requests for repeated location entry', () => {
    const state = useAppStore.getState();
    state.openWorldMap(project.path, locationTarget);
    const first = useAppStore.getState().worldMapTarget!.requestId;
    state.openWorldMap(project.path, locationTarget);
    expect(useAppStore.getState().worldMapTarget!.requestId).toBeGreaterThan(first);
  });

  it('clears a target on ordinary page and file-view navigation', () => {
    const state = useAppStore.getState();
    for (const navigate of [
      () => state.setActivePage('overview'),
      () => state.setActivePage('world_map'),
      () => state.setMainView('files'),
    ]) {
      state.openWorldMap(project.path, locationTarget);
      navigate();
      expect(useAppStore.getState().worldMapTarget).toBeNull();
    }
  });

  it('resets through the actual project subscription across A-B-A', () => {
    useAppStore.getState().openWorldMap(project.path, locationTarget);
    const first = useAppStore.getState().worldMapTarget!.requestId;
    act(() => useAppStore.setState({ currentProject: other }));
    expect(useAppStore.getState().worldMapTarget).toBeNull();
    act(() => useAppStore.setState({ currentProject: project }));
    expect(useAppStore.getState().worldMapTarget).toBeNull();
    useAppStore.getState().openWorldMap(project.path, locationTarget);
    expect(useAppStore.getState().worldMapTarget!.requestId).toBeGreaterThan(first);
  });

  it('does not let an older consumer clear a newer entry request', () => {
    const state = useAppStore.getState();
    state.openWorldMap(project.path, locationTarget);
    const old = useAppStore.getState().worldMapTarget!.requestId;
    act(() => useAppStore.setState({ currentProject: other }));
    act(() => useAppStore.setState({ currentProject: project }));
    state.openWorldMap(project.path, { kind: 'scene', actualsceneId: 'scene-id-23' });
    const current = useAppStore.getState().worldMapTarget!;
    state.clearWorldMapTarget(old);
    expect(useAppStore.getState().worldMapTarget).toBe(current);
    state.clearWorldMapTarget(current.requestId);
    expect(useAppStore.getState().worldMapTarget).toBeNull();
  });

  it('stores only a transient cloned locator and persists no route authority', () => {
    const target = { ...locationTarget };
    useAppStore.getState().openWorldMap(project.path, target);
    target.assetCardId = 'mutated-name-or-id';
    expect(useAppStore.getState().worldMapTarget).toEqual({
      projectPath: project.path,
      requestId: expect.any(Number),
      target: locationTarget,
    });
    expect(localStorage.getItem('closure_worldMapTarget')).toBeNull();
    expect(localStorage.getItem('closure_activePage')).toBe('world_map');
    runProjectResets();
    expect(useAppStore.getState().worldMapTarget).toBeNull();
  });

  it('preserves an entry when project metadata changes on the same path', () => {
    useAppStore.getState().openWorldMap(project.path, locationTarget);
    const target = useAppStore.getState().worldMapTarget;
    act(() => useAppStore.setState({ currentProject: { ...project, name: 'Renamed' } }));
    expect(useAppStore.getState().worldMapTarget).toBe(target);
  });

  it('clears the opposite entry target when switching graph and map', () => {
    const state = useAppStore.getState();
    state.openCharacterGraph(project.path, 'character-id');
    state.openWorldMap(project.path, locationTarget);
    expect(useAppStore.getState().characterGraphTarget).toBeNull();
    state.openCharacterGraph(project.path, 'character-id');
    expect(useAppStore.getState().worldMapTarget).toBeNull();
  });

  it('resolves the two entry labels in both actual locale catalogues', () => {
    for (const locale of ['en-US', 'zh-CN']) {
      for (const key of ['atlas.openFromCard', 'atlas.openFromScene']) {
        expect(translate(locale, key)).not.toBe(key);
      }
    }
    act(() => useAppStore.setState({ resolvedLocale: 'zh-CN' }));
    mount(<CardForm card={card} onSave={vi.fn()} />);
    expect(screen.getByRole('button', { name: '在地图中查看' })).toBeEnabled();
  });
});
