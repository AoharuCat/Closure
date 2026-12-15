import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  episodeOutlinesSchema,
  promiseRegistrySchema,
  readScenePlanDocumentResultSchema,
  sceneGraphSchema,
  commitSceneGraphStructureResultSchema,
  scenePlanChangeResultSchema,
  type ReadScenePlanDocumentResult,
  type CommitSceneGraphStructureResult,
  type ScenePlanChangeResult,
  type SourceRef,
} from '@closure/shared-contracts';
import { useAppStore } from '../src/shared/store/appStore';
import { runProjectResets } from '../src/shared/store/resetRegistry';
import { buildPromiseSceneFilter } from '../src/features/structure/promiseSceneFilter';

const graph = sceneGraphSchema.parse({
  nodes: [
    {
      id: 'scene',
      episodeId: 'episode',
      title: 'Scene',
      storyTime: 0,
      presentationOrder: { chapter: 1, pos: 0 },
    },
  ],
});
const episodes = episodeOutlinesSchema.parse([{ id: 'episode', index: 1, title: 'Chapter' }]);
const registry = promiseRegistrySchema.parse({
  promises: [{ id: 'p', title: 'Promise', summary: 'A promise' }],
  arrangements: [
    { id: 'plan', promiseId: 'p', episodeId: 'episode', sceneRef: 'scene', kind: 'plant' },
  ],
});
const source = (revision: string): SourceRef => ({
  work: { namespace: 'project', workId: 'work', registryId: '12345' },
  domain: 'project-document',
  sourceId: 'project.yaml',
  clock: 'project-document-version',
  revision,
  contentHash: revision.repeat(64),
});
const read = (revision = '1', includeRegistry = true) =>
  readScenePlanDocumentResultSchema.parse({
    ok: true,
    status: 'read',
    source: source(revision),
    graph,
    episodeOutlines: episodes,
    ...(includeRegistry ? { promiseRegistry: registry } : {}),
  });
const wire = {
  setting: {
    readScenePlanDocument: vi.fn<() => Promise<ReadScenePlanDocumentResult>>(),
    commitSceneGraphStructure: vi.fn<() => Promise<CommitSceneGraphStructureResult>>(),
    commitScenePlanChange: vi.fn<() => Promise<ScenePlanChangeResult>>(),
  },
};
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}
beforeEach(() => {
  useAppStore.setState({ currentProject: null });
  runProjectResets();
  for (const fn of Object.values(wire.setting)) fn.mockReset();
  Object.defineProperty(window, 'closureDesktop', { configurable: true, value: wire });
  useAppStore.setState({
    currentProject: { path: 'C:/fixture/A', name: 'A', type: 'novel' },
    agentSessionId: null,
  });
  wire.setting.readScenePlanDocument.mockResolvedValue(read());
});
afterEach(() => {
  useAppStore.setState({ currentProject: null });
  runProjectResets();
});
describe('same-result author promise companions through the renderer store', () => {
  it('adopts read companions and drops absent registry on refresh rather than borrowing generic fields', async () => {
    expect(await useAppStore.getState().refreshSceneGraph()).toBe(true);
    expect(
      buildPromiseSceneFilter(useAppStore.getState().sceneGraphCommitted, 'p').sceneIds,
    ).toEqual(new Set(['scene']));
    useAppStore.setState({ creativeFields: { promise_registry: registry } });
    wire.setting.readScenePlanDocument.mockResolvedValue(read('2', false));
    expect(await useAppStore.getState().refreshSceneGraph()).toBe(true);
    expect(useAppStore.getState().sceneGraphCommitted).not.toHaveProperty('promiseRegistry');
    expect(buildPromiseSceneFilter(useAppStore.getState().sceneGraphCommitted, 'p')).toMatchObject({
      status: 'absent',
      sceneIds: new Set(),
    });
  });
  it.each(['committed', 'unchanged'] as const)(
    'adopts %s structure companions from the acknowledgment only',
    async (status) => {
      await useAppStore.getState().refreshSceneGraph();
      const next = sceneGraphSchema.parse({
        ...graph,
        nodes: [{ ...graph.nodes[0], title: 'Saved' }],
      });
      const nextRegistry = promiseRegistrySchema.parse({ ...registry, arrangements: [] });
      wire.setting.commitSceneGraphStructure.mockResolvedValue(
        commitSceneGraphStructureResultSchema.parse({
          ok: true,
          status,
          source: source('2'),
          graph: next,
          episodeOutlines: [],
          promiseRegistry: nextRegistry,
        }),
      );
      expect(await useAppStore.getState().saveSceneGraph(next)).toBe(true);
      expect(useAppStore.getState().sceneGraphCommitted).toMatchObject({
        source: source('2'),
        episodeOutlines: [],
        promiseRegistry: nextRegistry,
      });
      expect(
        buildPromiseSceneFilter(useAppStore.getState().sceneGraphCommitted, 'p').sceneIds,
      ).toEqual(new Set());
    },
  );
  it.each(['committed', 'unchanged'] as const)(
    'does not carry old companions to a %s plan response with absent fields',
    async (status) => {
      await useAppStore.getState().refreshSceneGraph();
      wire.setting.commitScenePlanChange.mockResolvedValue(
        scenePlanChangeResultSchema.parse({ ok: true, status, source: source('2'), graph }),
      );
      expect(
        await useAppStore.getState().commitAuthorScenePlan({
          expectedSource: source('1'),
          operation: {
            kind: 'replace',
            next: { workId: 'work', revision: 'new', calendars: [], anchors: [], plans: [] },
            bindings: [],
          },
        }),
      ).toBe(true);
      expect(useAppStore.getState().sceneGraphCommitted).toEqual({ source: source('2'), graph });
    },
  );
  it('adopts plan acknowledgment companions instead of the old registry or generic creative fields', async () => {
    await useAppStore.getState().refreshSceneGraph();
    const nextRegistry = promiseRegistrySchema.parse({
      promises: [{ id: 'next', title: 'New promise', summary: 'A new plan' }],
      arrangements: [
        {
          id: 'next-plan',
          promiseId: 'next',
          episodeId: 'episode',
          sceneRef: 'scene',
          kind: 'plant',
        },
      ],
    });
    useAppStore.setState({ creativeFields: { promise_registry: registry, episode_outlines: [] } });
    wire.setting.commitScenePlanChange.mockResolvedValue(
      scenePlanChangeResultSchema.parse({
        ok: true,
        status: 'committed',
        source: source('2'),
        graph,
        episodeOutlines: episodes,
        promiseRegistry: nextRegistry,
      }),
    );
    expect(
      await useAppStore.getState().commitAuthorScenePlan({
        expectedSource: source('1'),
        operation: {
          kind: 'replace',
          next: { workId: 'work', revision: 'new', calendars: [], anchors: [], plans: [] },
          bindings: [],
        },
      }),
    ).toBe(true);
    expect(useAppStore.getState().sceneGraphCommitted).toMatchObject({
      source: source('2'),
      promiseRegistry: nextRegistry,
      episodeOutlines: episodes,
    });
    expect(
      buildPromiseSceneFilter(useAppStore.getState().sceneGraphCommitted, 'next').sceneIds,
    ).toEqual(new Set(['scene']));
    expect(
      buildPromiseSceneFilter(useAppStore.getState().sceneGraphCommitted, 'p').sceneIds,
    ).toEqual(new Set());
  });
  it('keeps same-source readback while a draft is pending and adopts all companions together on discard', async () => {
    await useAppStore.getState().refreshSceneGraph();
    useAppStore.getState().stageSceneGraphText('scene', 'Draft', 'Draft summary');
    wire.setting.readScenePlanDocument.mockResolvedValue(read('2', false));
    expect(await useAppStore.getState().refreshSceneGraph()).toBe(true);
    expect(useAppStore.getState().sceneGraphCommitted?.source).toEqual(source('1'));
    expect(useAppStore.getState().sceneGraphReadback).not.toHaveProperty('promiseRegistry');
    expect(useAppStore.getState().discardSceneGraphDraft()).toBe(true);
    expect(useAppStore.getState().sceneGraphCommitted?.source).toEqual(source('2'));
    expect(useAppStore.getState().sceneGraphCommitted).not.toHaveProperty('promiseRegistry');
  });
  it('refuses a late foreign-project read and a late pre-renewal read without adopting its registry', async () => {
    const a = deferred<ReadScenePlanDocumentResult>();
    wire.setting.readScenePlanDocument.mockReturnValueOnce(a.promise);
    const readingA = useAppStore.getState().refreshSceneGraph();
    useAppStore.setState({ currentProject: { path: 'C:/fixture/B', name: 'B', type: 'novel' } });
    runProjectResets();
    a.resolve(read());
    expect(await readingA).toBe(false);
    expect(useAppStore.getState().sceneGraphCommitted).toBeNull();
    const b = deferred<ReadScenePlanDocumentResult>();
    wire.setting.readScenePlanDocument.mockReturnValueOnce(b.promise);
    const readingB = useAppStore.getState().refreshSceneGraph();
    useAppStore.getState().renewSceneGraphScope();
    b.resolve(read());
    expect(await readingB).toBe(false);
    expect(useAppStore.getState().sceneGraphCommitted).toBeNull();
  });
});
