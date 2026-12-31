/** Story-time promise-plan filter through the real store read, adapter and Structure canvas. */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  episodeOutlinesSchema,
  promiseRegistrySchema,
  readScenePlanDocumentResultSchema,
  sceneGraphSchema,
  type PromiseRegistry,
  type SceneGraph,
  type SourceRef,
} from '@closure/shared-contracts';
import { authorGraph } from '../../../../../packages/shared-contracts/tests/narrative-time/author-fixtures';
import { useAppStore } from '../src/shared/store/appStore';
import { useStructureStore } from '../src/shared/store/structureStore';
import { runProjectResets } from '../src/shared/store/resetRegistry';
import { StructurePage } from '../src/features/structure/StructurePage';
import { resetSceneDetailPaneState } from '../src/features/structure/sceneDetailPaneState';
import { translate } from '../src/shared/i18n/useI18n';

const project = (path = 'C:/fixture/A') => ({ path, name: 'Fixture', type: 'novel' as const });
const source = (version: number): SourceRef => ({
  work: { namespace: 'project', workId: 'novel-a', registryId: '12345' },
  domain: 'project-document',
  sourceId: 'project.yaml',
  clock: 'project-document-version',
  revision: String(version),
  contentHash: String(version % 10).repeat(64),
});
const episodes = episodeOutlinesSchema.parse([
  { id: 'episode', index: 0, title: 'Harbor chapter' },
  { id: 'later', index: 1, title: 'Later chapter' },
]);
function fixture(): SceneGraph {
  const g = authorGraph();
  g.nodes[0].title = 'Unplanned';
  g.nodes[1].title = 'Harbor';
  g.narrativeTime!.anchors.forEach((a) => {
    a.original.precision =
      a.value.kind === 'approximate'
        ? 'approximate'
        : a.value.kind === 'unknown'
          ? 'unknown'
          : 'day';
  });
  g.narrativeTime!.plans[0].original.precision = 'subday';
  g.narrativeTime!.anchors[0].original.precision = 'subday';
  g.narrativeTime!.anchors[0].original.unit = 'hour';
  g.narrativeTime!.anchors[0].value = { kind: 'exact', tick: '0', quantum: '100' };
  g.lines.push({ ...g.lines[0], id: 'side', name: 'Side', is_main_thread: false });
  g.nodes.push({
    ...g.nodes[0],
    id: 'dock',
    title: 'Dock',
    role: 'normal',
    lineTags: ['side'],
    episodeId: 'episode',
    presentationOrder: { chapter: 5, pos: 3 },
  });
  return sceneGraphSchema.parse(g);
}
const plans = (): PromiseRegistry =>
  promiseRegistrySchema.parse({
    promises: [
      { id: 'door', title: 'Locked door', summary: 'Who holds the key' },
      { id: 'letter', title: 'Lost letter', summary: 'The unsent letter' },
    ],
    arrangements: [
      {
        id: 'door-harbor',
        promiseId: 'door',
        episodeId: 'episode',
        sceneRef: 'scene',
        kind: 'plant',
      },
      {
        id: 'door-dock',
        promiseId: 'door',
        episodeId: 'episode',
        sceneRef: 'dock',
        kind: 'advance',
      },
      // Wrong chapter for the dock and a deleted scene: neither is an explicit bound plan.
      {
        id: 'letter-wrong-chapter',
        promiseId: 'letter',
        episodeId: 'later',
        sceneRef: 'dock',
        kind: 'plant',
      },
      {
        id: 'letter-dangling',
        promiseId: 'letter',
        episodeId: 'episode',
        sceneRef: 'deleted',
        kind: 'payoff',
      },
    ],
    beats: [{ id: 'legacy', promiseId: 'letter', sceneRef: 'fork', kind: 'payoff' }],
  });
let disk: SceneGraph;
let registry: PromiseRegistry | undefined;
let version: number;
const wire = {
  setting: {
    readScenePlanDocument: vi.fn(async () =>
      readScenePlanDocumentResultSchema.parse({
        ok: true,
        status: 'read',
        graph: disk,
        source: source(version),
        episodeOutlines: episodes,
        ...(registry ? { promiseRegistry: registry } : {}),
      }),
    ),
    commitScenePlanChange: vi.fn(),
    commitSceneGraphStructure: vi.fn(),
    syncField: vi.fn(),
  },
};
const t = (key: string) => translate('en-US', `structure.time.${key}`);
const canvas = () => document.querySelector<HTMLElement>('[data-story-time-canvas]')!;
const promiseSelect = () => screen.getByLabelText(t('filterPromise')) as HTMLSelectElement;
const shown = () =>
  ['Unplanned', 'Harbor', 'Dock'].filter((title) =>
    within(canvas()).queryByRole('button', { name: title }),
  );
async function reread(next: PromiseRegistry | undefined) {
  registry = next;
  version++;
  await act(async () => {
    await useAppStore.getState().refreshSceneGraph();
  });
}
const openCalendarAxis = () => {
  fireEvent.click(screen.getByRole('tab', { name: translate('en-US', 'structure.v3.tabTime') }));
  const axisSwitch = screen.getByRole('switch', {
    name: translate('en-US', 'structure.v3.toggleCalendarAxis'),
  }) as HTMLInputElement;
  if (!axisSwitch.checked) fireEvent.click(axisSwitch);
};
beforeEach(async () => {
  cleanup();
  useAppStore.setState({ currentProject: null });
  runProjectResets();
  resetSceneDetailPaneState();
  disk = fixture();
  registry = plans();
  version = 1;
  for (const fn of Object.values(wire.setting)) fn.mockClear();
  Object.defineProperty(window, 'closureDesktop', { configurable: true, value: wire });
  useAppStore.setState({
    currentProject: project(),
    resolvedLocale: 'en-US',
    agentSessionId: null,
  });
  useStructureStore.setState({
    activeTab: 'stream',
    selectedNodeId: null,
    structureZonesCollapsed: { causal: false, workbench: false },
    canvasZoom: 1,
  });
  await useAppStore.getState().refreshSceneGraph();
  useAppStore.setState({
    creativeFields: {
      ...useAppStore.getState().creativeFields,
      episode_outlines: episodes,
      asset_cards: [{ id: 'hero', name: 'Captain', type: 'character' }],
    },
  });
  render(<StructurePage />);
  openCalendarAxis();
});
afterEach(cleanup);

describe('story-time promise plan filter', () => {
  it('filters grouped and unlocated scenes by bound plans, intersects line and asset filters, and clears back to them', () => {
    expect([...promiseSelect().options].map((o) => [o.value, o.text])).toEqual([
      ['', t('allPromises')],
      ['door', 'Locked door'],
      ['letter', 'Lost letter'],
    ]);
    expect(shown()).toEqual(['Unplanned', 'Harbor', 'Dock']);
    fireEvent.change(promiseSelect(), { target: { value: 'door' } });
    expect(shown()).toEqual(['Harbor', 'Dock']);
    expect(canvas().querySelector('[data-time-domain]')).toHaveTextContent('Harbor');
    expect(within(canvas()).getByRole('region', { name: t('unlocated') })).toHaveTextContent(
      'Dock',
    );
    fireEvent.change(within(canvas()).getByLabelText(t('filterLine')), {
      target: { value: 'side' },
    });
    expect(shown()).toEqual(['Dock']);
    fireEvent.change(within(canvas()).getByLabelText(t('filterLine')), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText(t('filterAsset')), { target: { value: 'hero' } });
    expect(shown()).toEqual(['Harbor']);
    fireEvent.change(promiseSelect(), { target: { value: '' } });
    expect(shown()).toEqual(['Harbor']);
    fireEvent.change(screen.getByLabelText(t('filterAsset')), { target: { value: '' } });
    expect(shown()).toEqual(['Unplanned', 'Harbor', 'Dock']);
    expect(wire.setting.commitScenePlanChange).not.toHaveBeenCalled();
    expect(wire.setting.commitSceneGraphStructure).not.toHaveBeenCalled();
    expect(wire.setting.syncField).not.toHaveBeenCalled();
  });
  it('shows no scenes for wrong-chapter, dangling or legacy-only links and keeps the selected inspector', () => {
    fireEvent.click(screen.getByRole('button', { name: 'Select time plan for Harbor' }));
    expect(useStructureStore.getState().selectedNodeId).toBe('scene');
    fireEvent.change(promiseSelect(), { target: { value: 'letter' } });
    expect(shown()).toEqual([]);
    expect(canvas()).toHaveTextContent(t('noMatches'));
    expect(
      within(canvas()).getByText(t('selectionFiltered')).closest('[role="status"]'),
    ).not.toBeNull();
    expect(useStructureStore.getState().selectedNodeId).toBe('scene');
    expect(document.querySelector('[data-time-plan-editor]')).not.toBeNull();
    fireEvent.change(promiseSelect(), { target: { value: 'door' } });
    fireEvent.click(within(canvas()).getByRole('button', { name: 'Dock' }));
    expect(useStructureStore.getState().selectedNodeId).toBe('dock');
  });
  it('keeps a stale or unavailable selection visible and empty until cleared, and starts clean in a reopened project', async () => {
    fireEvent.change(promiseSelect(), { target: { value: 'door' } });
    const next = plans();
    next.promises = next.promises.filter((p) => p.id !== 'door');
    next.arrangements = (next.arrangements ?? []).filter((a) => a.promiseId !== 'door');
    await reread(next);
    expect(promiseSelect()).toHaveValue('door');
    expect(promiseSelect().selectedOptions[0]).toHaveTextContent(t('promiseMissing'));
    expect(
      within(canvas()).getByText(t('promiseFiltered')).closest('[role="status"]'),
    ).not.toBeNull();
    expect(shown()).toEqual([]);
    await reread(undefined);
    expect(promiseSelect()).toHaveValue('door');
    expect(shown()).toEqual([]);
    fireEvent.change(promiseSelect(), { target: { value: '' } });
    expect(shown()).toEqual(['Unplanned', 'Harbor', 'Dock']);
    expect(promiseSelect()).toBeDisabled();
    await reread(plans());
    fireEvent.change(promiseSelect(), { target: { value: 'door' } });
    await act(async () => {
      useAppStore.setState({ currentProject: project('C:/fixture/B') });
      runProjectResets();
      useAppStore.setState({ currentProject: project() });
      await useAppStore.getState().refreshSceneGraph();
    });
    openCalendarAxis();
    expect(promiseSelect()).toHaveValue('');
    expect(shown()).toEqual(['Unplanned', 'Harbor', 'Dock']);
  });
  it('localizes the promise filter copy in Chinese', () => {
    for (const key of ['filterPromise', 'allPromises', 'promiseMissing', 'promiseFiltered']) {
      expect(translate('zh-CN', `structure.time.${key}`)).not.toBe(t(key));
    }
  });
});
