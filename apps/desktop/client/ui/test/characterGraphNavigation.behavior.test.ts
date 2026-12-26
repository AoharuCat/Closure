import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { canonicalSourceRefJson, type SourceRef } from '@closure/shared-contracts';
import type { GraphEvidence } from '@closure/shared-contracts/contracts/character-graph';
import type { GraphNavigationResult } from '@closure/shared-contracts/contracts/character-graph-bridge';
import { characterGraphNavigationRoute } from '../src/features/characterGraph/characterGraphNavigation';
import { useAppStore } from '../src/shared/store/appStore';
import { useSettingStore } from '../src/shared/store/settingStore';

const project = {
  projectId: 'registered-a',
  path: '/private/graph-navigation-a',
  name: 'A',
  type: 'novel' as const,
};
const source: SourceRef = {
  work: { namespace: 'project', registryId: project.projectId, workId: 'work-a' },
  domain: 'chapter-file',
  sourceId: 'chapter-a',
  clock: 'chapter-file-sha',
  revision: 'checked-raw-sha',
};
const evidence: GraphEvidence = {
  id: 'native-evidence',
  role: 'support',
  status: 'current',
  sourceRef: canonicalSourceRefJson(source),
  sourceRevision: 'native-ref-sha',
  qualificationKey: 'native-context',
  navigationRef: 'issued-native-handle',
};
const chapter: GraphNavigationResult = {
  status: 'ready',
  target: {
    kind: 'chapter',
    projectId: project.projectId,
    chapterId: source.sourceId,
    source,
    filePath: `${project.path}/chapters/chapter-a.md`,
    content: 'Actual checked text\n',
  },
};
const card: GraphNavigationResult = {
  status: 'ready',
  target: { kind: 'character', projectId: project.projectId, assetCardId: 'card-a' },
};
const signal = () => new AbortController().signal;
const request = { kind: 'chapter' as const, evidence };
beforeEach(() => {
  useAppStore.setState({ currentProject: null });
  useAppStore.setState({ currentProject: project });
  useAppStore.setState({
    creativeFields: { asset_cards: [{ id: 'card-a', type: 'character', name: 'Ada' }] },
    activePage: 'character_graph',
    mainView: 'page',
    openFiles: [],
    activeFilePath: null,
  });
  useSettingStore.setState({
    settingView: { selectedCardId: null, tab: 'docs', typeFilter: 'other' },
    settingViewHydratedPath: project.path,
    settingDetailOpenPending: false,
  });
});
afterEach(() => vi.restoreAllMocks());

it('opens the existing character card detail route and clears filters that would hide it', () => {
  const route = characterGraphNavigationRoute(project.projectId, project.path);
  expect(route(card, { kind: 'character', assetCardId: 'card-a' }, signal())).toBe('opened');
  expect(useAppStore.getState()).toMatchObject({
    activePage: 'setting',
    mainView: 'page',
  });
  expect(useSettingStore.getState()).toMatchObject({
    settingDetailOpenPending: true,
    settingView: { selectedCardId: 'card-a', tab: 'cards', typeFilter: 'character' },
  });
});
it('refuses missing, non-character and mismatching card targets', () => {
  const route = characterGraphNavigationRoute(project.projectId, project.path);
  expect(route(card, { kind: 'character', assetCardId: 'other' }, signal())).toBe('unavailable');
  useAppStore.setState({
    creativeFields: { asset_cards: [{ id: 'card-a', type: 'location', name: 'Place' }] },
  });
  expect(route(card, { kind: 'character', assetCardId: 'card-a' }, signal())).toBe('unavailable');
  useAppStore.setState({ creativeFields: {} });
  expect(route(card, { kind: 'character', assetCardId: 'card-a' }, signal())).toBe('unavailable');
  expect(useAppStore.getState().activePage).toBe('character_graph');
});
it('refuses a reply after project reset even if the same project is reopened', () => {
  const route = characterGraphNavigationRoute(project.projectId, project.path);
  useAppStore.setState({ currentProject: null });
  useAppStore.setState({ currentProject: { ...project } });
  expect(route(chapter, request, signal())).toBe('unavailable');
  expect(useAppStore.getState().openFiles).toEqual([]);
});
it('keeps unavailable, stale and cancelled deliveries from routing', () => {
  const route = characterGraphNavigationRoute(project.projectId, project.path);
  expect(route({ status: 'stale' }, request, signal())).toBe('stale');
  expect(route({ status: 'unavailable' }, request, signal())).toBe('unavailable');
  const cancelled = new AbortController();
  cancelled.abort();
  expect(route(chapter, request, cancelled.signal)).toBe('unavailable');
  expect(useAppStore.getState().openFiles).toEqual([]);
});
it('opens checked chapter content through the existing file-tab action', () => {
  const route = characterGraphNavigationRoute(project.projectId, project.path);
  expect(route(chapter, request, signal())).toBe('opened');
  expect(useAppStore.getState()).toMatchObject({
    mainView: 'files',
    activeFilePath: `${project.path}/chapters/chapter-a.md`,
    openFiles: [
      { content: 'Actual checked text\n', savedContent: 'Actual checked text\n', kind: 'text' },
    ],
  });
});
it('refuses a mismatching existing editor draft without overwriting it', () => {
  const state = useAppStore.getState();
  state.openFile(`${project.path}/chapters/chapter-a.md`, 'chapter-a.md', 'Unsaved author draft');
  state.setMainView('page');
  const route = characterGraphNavigationRoute(project.projectId, project.path);
  expect(route(chapter, request, signal())).toBe('stale');
  expect(useAppStore.getState().openFiles[0].content).toBe('Unsaved author draft');
  expect(useAppStore.getState().mainView).toBe('page');
});
it('activates an existing matching chapter tab without duplicating it', () => {
  useAppStore
    .getState()
    .openFile(`${project.path}/chapters/chapter-a.md`, 'chapter-a.md', 'Actual checked text\n', {
      activate: false,
    });
  expect(
    characterGraphNavigationRoute(project.projectId, project.path)(chapter, request, signal()),
  ).toBe('opened');
  expect(useAppStore.getState().openFiles).toHaveLength(1);
});
it('refuses uncorrelated sources, missing handles and foreign projects', () => {
  const route = characterGraphNavigationRoute(project.projectId, project.path);
  expect(
    route(
      chapter,
      { kind: 'chapter', evidence: { ...evidence, sourceRef: 'other-source' } },
      signal(),
    ),
  ).toBe('stale');
  expect(
    route(
      chapter,
      { kind: 'chapter', evidence: { ...evidence, navigationRef: undefined } },
      signal(),
    ),
  ).toBe('stale');
  expect(
    route(
      {
        status: 'ready',
        target: { kind: 'character', projectId: 'foreign', assetCardId: 'card-a' },
      },
      { kind: 'character', assetCardId: 'card-a' },
      signal(),
    ),
  ).toBe('unavailable');
  expect(useAppStore.getState().openFiles).toEqual([]);
});
it('does not report opened when the existing route action fails to apply', () => {
  const original = useAppStore.getState().openFile;
  useAppStore.setState({ openFile: vi.fn() });
  try {
    expect(
      characterGraphNavigationRoute(project.projectId, project.path)(chapter, request, signal()),
    ).toBe('unavailable');
  } finally {
    useAppStore.setState({ openFile: original });
  }
});
