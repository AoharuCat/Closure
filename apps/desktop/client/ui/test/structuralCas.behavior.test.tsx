/** Regression: renderer graph drafts must never overwrite a newer author plan or another project epoch. */
import { act, cleanup, fireEvent, render, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  sceneGraphSchema,
  episodeOutlinesSchema,
  scenePlanChangeResultSchema,
  readScenePlanDocumentResultSchema,
  commitSceneGraphStructureResultSchema,
  structureOnlyProjection,
  retainScenePlanState,
  applySceneGraphActions,
  type SceneGraph,
  type SourceRef,
  type CommitSceneGraphStructureResult,
} from '@closure/shared-contracts';
import { useAppStore } from '../src/shared/store/appStore';
import { useStructureStore } from '../src/shared/store/structureStore';
import { runProjectResets } from '../src/shared/store/resetRegistry';
import { useSceneGraphEdit } from '../src/features/structure/useSceneGraphEdit';
import { useTimelineEdit, SCENE_DRAG_MIME } from '../src/features/structure/useTimelineEdit';
import { useWeavingEdit } from '../src/features/structure/useWeavingEdit';
import { SceneDetailPane } from '../src/features/structure/SceneDetailPane';
import { ChapterWorkbench, SceneGraphSaveStatus } from '../src/features/structure/ChapterWorkbench';
import { StructurePage } from '../src/features/structure/StructurePage';
import { NarrativeTimelinePanel } from '../src/features/structure/NarrativeTimelinePanel';
import { readScenePlanDocument } from '../src/shared/api/scenePlans';
import { translate } from '../src/shared/i18n/useI18n';
import { authorGraph, deferred } from './helpers/authorGraphFixture';
import { SCENE_GRAPH_WRITE_FEEDBACK_MS } from '../src/shared/store/creativeFieldsSlice';
import { PENDING_CHAPTER_SENTINEL } from '../src/features/structure/workbenchLayout';

const project = (path = 'C:/fixture/A') => ({ path, name: 'Fixture', type: 'novel' as const });
const source = (version = 1): SourceRef => ({
  work: { namespace: 'project', workId: 'work-A', registryId: '12345' },
  domain: 'project-document',
  sourceId: 'project.yaml',
  clock: 'project-document-version',
  revision: String(version),
  contentHash: String(version % 10).repeat(64),
});
const graph = (title = 'Before'): SceneGraph =>
  sceneGraphSchema.parse({
    nodes: [
      {
        id: 's1',
        title,
        summary: 'Summary',
        lineTags: ['main'],
        storyTime: 1,
        presentationOrder: { chapter: 0, pos: 0 },
      },
    ],
    lines: [{ id: 'main', name: 'Main', topology_role: 'converging', is_main_thread: true }],
  });
const episodes = episodeOutlinesSchema.parse([
  { id: 'e0', index: 0, title: 'Chapter one' },
  { id: 'e1', index: 1, title: 'Chapter two' },
]);
const read = (g: SceneGraph | undefined = graph(), version = 1, ep = episodes) =>
  readScenePlanDocumentResultSchema.parse({
    ok: true,
    status: 'read',
    source: source(version),
    ...(g ? { graph: g } : {}),
    episodeOutlines: ep,
  });
const committed = (g: SceneGraph, version = 2): CommitSceneGraphStructureResult =>
  commitSceneGraphStructureResultSchema.parse({
    ok: true,
    status: 'committed',
    source: source(version),
    graph: g,
  });
const conflict = {
  ok: false,
  status: 'conflict',
  code: 'conflict',
  message: 'Source changed',
  effect: 'none',
} as const;
const wire = {
  setting: {
    readScenePlanDocument: vi.fn(async () => read()),
    commitSceneGraphStructure: vi.fn<(...args: any[]) => Promise<CommitSceneGraphStructureResult>>(
      async () => conflict,
    ),
    commitScenePlanChange: vi.fn(async () => scenePlanChangeResultSchema.parse(conflict)),
    syncField: vi.fn(async () => {}),
  },
};
async function hydrate(g = graph()) {
  wire.setting.readScenePlanDocument.mockResolvedValueOnce(read(g));
  expect(await useAppStore.getState().refreshSceneGraph()).toBe(true);
  useAppStore.setState({
    creativeFields: { ...useAppStore.getState().creativeFields, episode_outlines: episodes },
  });
}
beforeEach(async () => {
  cleanup();
  useAppStore.setState({ currentProject: null });
  runProjectResets();
  for (const fn of Object.values(wire.setting)) fn.mockReset();
  wire.setting.readScenePlanDocument.mockResolvedValue(read());
  wire.setting.commitSceneGraphStructure.mockResolvedValue(conflict);
  wire.setting.commitScenePlanChange.mockResolvedValue(scenePlanChangeResultSchema.parse(conflict));
  wire.setting.syncField.mockResolvedValue(undefined);
  Object.defineProperty(window, 'closureDesktop', { configurable: true, value: wire });
  useStructureStore.setState({ selectedNodeId: null });
  useAppStore.setState({
    currentProject: project(),
    resolvedLocale: 'en-US',
    agentSessionId: null,
    hasDirtyFiles: () => false,
    chaptersMetaPending: false,
    saveAllOpenFiles: async () => ({ failed: [] }),
  });
  await hydrate();
});
afterEach(cleanup);
describe('qualified committed pair and retained drafts', () => {
  it('does not manufacture an absent graph, and ignores the unrelated document graph', async () => {
    useAppStore
      .getState()
      .loadCreativeFields({ scene_graph: graph('Unqualified'), field_metadata: {} } as any);
    expect(useAppStore.getState().creativeFields.scene_graph).toEqual(graph());
    wire.setting.readScenePlanDocument.mockResolvedValueOnce(
      readScenePlanDocumentResultSchema.parse({ ok: true, status: 'read', source: source(2) }),
    );
    await useAppStore.getState().refreshSceneGraph();
    expect(useAppStore.getState().sceneGraphCommitted?.graph).toBeUndefined();
    expect(useAppStore.getState().creativeFields).not.toHaveProperty('scene_graph');
  });
  it('validates the actual frozen03 read DTO, preserving absent versus explicit empty episodes', async () => {
    wire.setting.readScenePlanDocument.mockResolvedValueOnce({
      ok: true,
      status: 'read',
      source: source(),
    } as any);
    expect(await readScenePlanDocument({ projectDir: project().path })).not.toHaveProperty(
      'episodeOutlines',
    );
    wire.setting.readScenePlanDocument.mockResolvedValueOnce(read(graph(), 2, []));
    expect(await readScenePlanDocument({ projectDir: project().path })).toHaveProperty(
      'episodeOutlines',
      [],
    );
  });
  it('acknowledges only the sent generation while newer real text stays dirty', async () => {
    const pending = deferred<CommitSceneGraphStructureResult>();
    wire.setting.commitSceneGraphStructure.mockReturnValueOnce(pending.promise);
    useAppStore.getState().stageSceneGraphText('s1', 'Sent', 'Summary');
    const saving = useAppStore.getState().flushSceneGraph();
    useAppStore.getState().stageSceneGraphText('s1', 'Typed while saving', 'Later summary');
    pending.resolve(committed(graph('Sent')));
    expect(await saving).toBe(true);
    expect(useAppStore.getState().sceneGraphCommitted?.graph?.nodes[0].title).toBe('Sent');
    expect(useAppStore.getState().sceneGraphDraft?.graph.nodes[0].title).toBe('Typed while saving');
    expect(useAppStore.getState().hasUnsavedProjectChanges()).toBe(true);
    expect(wire.setting.commitSceneGraphStructure).toHaveBeenCalledTimes(1);
  });
  it('joins in-flight flush, but does not claim that a later gesture was acknowledged', async () => {
    const pending = deferred<CommitSceneGraphStructureResult>();
    wire.setting.commitSceneGraphStructure.mockReturnValueOnce(pending.promise);
    const first = useAppStore.getState().saveSceneGraph(graph('First'));
    expect(await useAppStore.getState().saveSceneGraph(graph('Second'))).toBe(false);
    pending.resolve(committed(graph('First')));
    await first;
    expect(useAppStore.getState().sceneGraphDraft?.graph.nodes[0].title).toBe('Second');
    expect(wire.setting.commitSceneGraphStructure).toHaveBeenCalledTimes(1);
  });
  it.each(['unqualified', 'protected'] as const)(
    'does not let an earlier successful acknowledgment erase a newer blocked %s proposal',
    async (kind) => {
      const pending = deferred<CommitSceneGraphStructureResult>();
      wire.setting.commitSceneGraphStructure.mockReturnValueOnce(pending.promise);
      const first = useAppStore.getState().saveSceneGraph(graph('First'));
      if (kind === 'protected') {
        const forbidden = sceneGraphSchema.parse({
          ...graph('Forbidden'),
          narrativeTime: {
            workId: 'work-A',
            revision: 'r1',
            calendars: [],
            anchors: [],
            plans: [],
          },
        });
        expect(useAppStore.getState().stageSceneGraph(forbidden)).toBe(false);
      } else {
        useAppStore.setState({ agentSessionId: 'patch-session' });
        useAppStore.getState().setPendingPatch('patch-session', {
          runId: 'run',
          createdAt: new Date().toISOString(),
          patches: [
            {
              field: 'scene_graph',
              action: 'set',
              data: graph('Unqualified'),
              fieldVersion: 1,
              generatedBy: 'fixture',
            },
          ],
        });
        useAppStore.getState().applySelectedPatches();
      }
      const error = useAppStore.getState().sceneGraphSaveError;
      expect(error).toBeTruthy();
      pending.resolve(committed(graph('First')));
      expect(await first).toBe(true);
      expect(useAppStore.getState().sceneGraphSaveError).toBe(error);
      expect(await useAppStore.getState().flushSceneGraph()).toBe(false);
      expect(wire.setting.commitSceneGraphStructure).toHaveBeenCalledTimes(1);
    },
  );
  it('refuses a shape-valid success whose returned structure does not acknowledge the sent proposal', async () => {
    wire.setting.commitSceneGraphStructure.mockResolvedValueOnce(committed(graph('Different')));
    expect(await useAppStore.getState().saveSceneGraph(graph('Mine'))).toBe(false);
    expect(useAppStore.getState().sceneGraphCommitted?.source).toEqual(source());
    expect(useAppStore.getState().sceneGraphSaveError).toBe('scene-graph-acknowledgment-mismatch');
    expect(useAppStore.getState().sceneGraphDraft?.graph.nodes[0].title).toBe('Mine');
    expect(useAppStore.getState().fieldUndoStack).toEqual([]);
  });
  it('keeps draft, selection, original basis and history on conflict, without grafting readback', async () => {
    useStructureStore.setState({ selectedNodeId: 's1' });
    wire.setting.readScenePlanDocument.mockResolvedValueOnce(read(graph('External'), 4));
    expect(await useAppStore.getState().saveSceneGraph(graph('Mine'))).toBe(false);
    const state = useAppStore.getState();
    expect(state.sceneGraphCommitted?.source).toEqual(source(1));
    expect(state.sceneGraphReadback?.source).toEqual(source(4));
    expect(state.sceneGraphDraft?.graph.nodes[0].title).toBe('Mine');
    expect(useStructureStore.getState().selectedNodeId).toBe('s1');
    expect(state.fieldUndoStack).toEqual([]);
    expect(await state.flushSceneGraph()).toBe(false);
    expect(wire.setting.commitSceneGraphStructure).toHaveBeenCalledTimes(1);
  });
  it('reads back a rejected/unknown effect, and matching visible content is not a receipt', async () => {
    wire.setting.commitSceneGraphStructure.mockRejectedValueOnce(
      new Error('transport lost after possible write'),
    );
    wire.setting.readScenePlanDocument.mockResolvedValueOnce(read(graph('Mine'), 2));
    expect(await useAppStore.getState().saveSceneGraph(graph('Mine'))).toBe(false);
    expect(useAppStore.getState().sceneGraphCommitted?.source).toEqual(source(1));
    expect(useAppStore.getState().sceneGraphReadback?.graph).toEqual(graph('Mine'));
    expect(useAppStore.getState().sceneGraphDraft).not.toBeNull();
    expect(await useAppStore.getState().flushSceneGraph()).toBe(false);
    expect(wire.setting.commitSceneGraphStructure).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().discardSceneGraphDraft()).toBe(true);
    expect(useAppStore.getState().sceneGraphCommitted?.source).toEqual(source(2));
  });
  it('does not overwrite drafts during a normal reload, or invalidate unrelated metadata reads', async () => {
    const metadata = useAppStore.getState().beginProjectMetaRead(project().path)!;
    useAppStore.getState().stageSceneGraphText('s1', 'Retained', 'Retained summary');
    wire.setting.readScenePlanDocument.mockResolvedValueOnce(read(graph('External'), 3));
    await useAppStore.getState().refreshSceneGraph();
    expect(metadata.isCurrent()).toBe(true);
    expect(useAppStore.getState().sceneGraphDraft?.graph.nodes[0].title).toBe('Retained');
    expect(useAppStore.getState().sceneGraphCommitted?.source).toEqual(source(1));
  });
  it('suppresses stale A to B to A writes and a reset invalidates same-project late replies', async () => {
    const pending = deferred<CommitSceneGraphStructureResult>();
    wire.setting.commitSceneGraphStructure.mockReturnValueOnce(pending.promise);
    const saving = useAppStore.getState().saveSceneGraph(graph('Old flight'));
    useAppStore.setState({ currentProject: project('C:/fixture/B') });
    useAppStore.setState({ currentProject: project() });
    await hydrate(graph('New session'));
    pending.resolve(committed(graph('Old flight')));
    expect(await saving).toBe(false);
    expect(useAppStore.getState().sceneGraphCommitted?.graph?.nodes[0].title).toBe('New session');
    expect(useAppStore.getState().fieldUndoStack).toEqual([]);
    const late = deferred<ReturnType<typeof read>>();
    wire.setting.readScenePlanDocument.mockReturnValueOnce(late.promise);
    const reading = useAppStore.getState().refreshSceneGraph();
    runProjectResets();
    late.resolve(read(graph('Before reset')));
    expect(await reading).toBe(false);
    expect(useAppStore.getState().sceneGraphCommitted).toBeNull();
  });
  it('suppresses older same-project reads after a later qualified read', async () => {
    const pending = deferred<ReturnType<typeof read>>();
    wire.setting.readScenePlanDocument.mockReturnValueOnce(pending.promise);
    const old = useAppStore.getState().refreshSceneGraph();
    wire.setting.readScenePlanDocument.mockResolvedValueOnce(read(graph('Latest'), 8));
    await useAppStore.getState().refreshSceneGraph();
    pending.resolve(read(graph('Old'), 1));
    expect(await old).toBe(false);
    expect(useAppStore.getState().sceneGraphCommitted?.source).toEqual(source(8));
  });
});
describe('project save, plan and history boundaries', () => {
  it('does not mark an unsuccessful clean read as an unsaved author edit', async () => {
    wire.setting.readScenePlanDocument.mockRejectedValueOnce(new Error('read unavailable'));
    expect(await useAppStore.getState().refreshSceneGraph()).toBe(false);
    expect(useAppStore.getState().hasUnsavedProjectChanges()).toBe(false);
    expect((await useAppStore.getState().openProject(project('C:/fixture/B'))).opened).toBe(true);
  });
  it('invalidates late same-work replies when explicitly reopening the project', async () => {
    const pending = deferred<ReturnType<typeof read>>();
    wire.setting.readScenePlanDocument.mockReturnValueOnce(pending.promise);
    const older = useAppStore.getState().refreshSceneGraph();
    const epoch = useAppStore.getState().sceneGraphEpoch;
    wire.setting.readScenePlanDocument.mockResolvedValueOnce(read(graph('Reopened'), 5));
    expect((await useAppStore.getState().openProject(project())).opened).toBe(true);
    pending.resolve(read(graph('Before reopen')));
    expect(await older).toBe(false);
    await vi.waitFor(() =>
      expect(useAppStore.getState().sceneGraphCommitted?.source).toEqual(source(5)),
    );
    expect(useAppStore.getState().sceneGraphEpoch).toBeGreaterThan(epoch);
  });
  it('blocks normal project switching and closing when a retained graph save fails', async () => {
    useAppStore.getState().stageSceneGraphText('s1', 'Unsaved', 'Summary');
    expect(useAppStore.getState().hasUnsavedProjectChanges()).toBe(true);
    const opening = await useAppStore.getState().openProject(project('C:/fixture/B'));
    expect(opening.opened).toBe(false);
    expect(opening.failed).toContain('scene_graph');
    expect((await useAppStore.getState().closeProject()).closed).toBe(false);
    expect(useAppStore.getState().currentProject?.path).toBe(project().path);
    expect(useAppStore.getState().sceneGraphDraft?.graph.nodes[0].title).toBe('Unsaved');
  });
  it('flushes newer input in the existing bounded project flush before publishing saved', async () => {
    const pending = deferred<CommitSceneGraphStructureResult>();
    wire.setting.commitSceneGraphStructure
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(committed(graph('Later'), 3));
    useAppStore.getState().stageSceneGraphText('s1', 'First', 'Summary');
    const flushing = useAppStore.getState().flushDirty();
    useAppStore.getState().stageSceneGraphText('s1', 'Later', 'Summary');
    pending.resolve(committed(graph('First')));
    expect(await flushing).toEqual({ failed: [] });
    expect(wire.setting.commitSceneGraphStructure).toHaveBeenCalledTimes(2);
    expect(wire.setting.commitSceneGraphStructure.mock.calls[1][0].expectedSource).toEqual(
      source(2),
    );
    expect(useAppStore.getState().hasPendingSceneGraph()).toBe(false);
  });
  it('moves undo and redo only after acknowledgments and never uses unversioned graph sync', async () => {
    wire.setting.commitSceneGraphStructure.mockResolvedValueOnce(committed(graph('Changed')));
    expect(await useAppStore.getState().saveSceneGraph(graph('Changed'))).toBe(true);
    const pending = deferred<CommitSceneGraphStructureResult>();
    wire.setting.commitSceneGraphStructure.mockReturnValueOnce(pending.promise);
    useAppStore.getState().undoField(['scene_graph']);
    expect(useAppStore.getState().fieldUndoStack).toHaveLength(1);
    expect(useAppStore.getState().fieldRedoStack).toHaveLength(0);
    pending.resolve(committed(graph(), 3));
    await vi.waitFor(() => expect(useAppStore.getState().fieldRedoStack).toHaveLength(1));
    wire.setting.commitSceneGraphStructure.mockResolvedValueOnce(committed(graph('Changed'), 4));
    useAppStore.getState().redoField(['scene_graph']);
    await vi.waitFor(() => expect(useAppStore.getState().fieldRedoStack).toHaveLength(0));
    expect(wire.setting.syncField).not.toHaveBeenCalled();
    expect(useAppStore.getState().sceneGraphCommitted?.source).toEqual(source(4));
  });
  it('shares one in-flight plan/structure boundary, and a plan change invalidates undo', async () => {
    wire.setting.commitSceneGraphStructure.mockResolvedValueOnce(committed(graph('Changed')));
    await useAppStore.getState().saveSceneGraph(graph('Changed'));
    const planGraph = sceneGraphSchema.parse({
      ...graph('Changed'),
      narrativeTime: { workId: 'work-A', revision: 'r1', calendars: [], anchors: [], plans: [] },
    });
    const pending = deferred<ReturnType<typeof scenePlanChangeResultSchema.parse>>();
    wire.setting.commitScenePlanChange.mockReturnValueOnce(pending.promise);
    const change = {
      expectedSource: source(2),
      operation: { kind: 'replace' as const, next: planGraph.narrativeTime!, bindings: [] },
    };
    const saving = useAppStore.getState().commitAuthorScenePlan(change);
    useAppStore.getState().undoField(['scene_graph']);
    expect(wire.setting.commitSceneGraphStructure).toHaveBeenCalledTimes(1);
    pending.resolve(
      scenePlanChangeResultSchema.parse({
        ok: true,
        status: 'committed',
        source: source(3),
        graph: planGraph,
      }),
    );
    expect(await saving).toBe(true);
    useAppStore.getState().undoField(['scene_graph']);
    await vi.waitFor(() =>
      expect(useAppStore.getState().sceneGraphSaveError).toBe(
        'scene-graph-history-source-conflict',
      ),
    );
    expect(useAppStore.getState().fieldUndoStack).toHaveLength(1);
    expect(wire.setting.commitSceneGraphStructure).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().sceneGraphCommitted?.graph?.narrativeTime).toEqual(
      planGraph.narrativeTime,
    );
  });
  it('keeps a failed author-plan operation as a project-owned draft and blocks switching', async () => {
    const change = {
      expectedSource: source(),
      operation: {
        kind: 'replace' as const,
        next: { workId: 'work-A', revision: 'r1', calendars: [], anchors: [], plans: [] },
        bindings: [],
      },
    };
    expect(await useAppStore.getState().commitAuthorScenePlan(change)).toBe(false);
    expect(useAppStore.getState().scenePlanDraft).toEqual(change);
    expect(useAppStore.getState().hasUnsavedProjectChanges()).toBe(true);
    expect((await useAppStore.getState().openProject(project('C:/fixture/B'))).opened).toBe(false);
    expect(wire.setting.commitScenePlanChange).toHaveBeenCalledTimes(1);
    expect(wire.setting.commitSceneGraphStructure).not.toHaveBeenCalled();
  });
  it('retains bound deletion with an actionable refusal; explicit unbind then deletion use two acknowledged sources', async () => {
    const bound = authorGraph('work-A');
    await hydrate(bound);
    const { result } = renderHook(useSceneGraphEdit);
    const removal = [
      { op: 'remove_edge' as const, id: 'edge' },
      { op: 'remove_scene' as const, id: 'scene' },
    ];
    await act(async () => {
      expect(await result.current.applyActions(removal)).toBe(false);
    });
    expect(wire.setting.commitSceneGraphStructure).not.toHaveBeenCalled();
    expect(useAppStore.getState().sceneGraphDraft?.graph.nodes.map((n) => n.id)).toEqual(['fork']);
    expect(
      (useAppStore.getState().creativeFields.scene_graph as SceneGraph).nodes.map((n) => n.id),
    ).toEqual(['fork', 'scene']);
    await vi.waitFor(() => expect(useAppStore.getState().sceneGraphReadback).not.toBeNull());
    // A qualified read still has the bound graph. The author explicitly abandons the refused deletion.
    wire.setting.readScenePlanDocument.mockResolvedValueOnce(read(bound));
    await useAppStore.getState().refreshSceneGraph();
    expect(useAppStore.getState().discardSceneGraphDraft()).toBe(true);
    const unbound = structuredClone(bound);
    delete unbound.nodes[1].timePlanRef;
    wire.setting.commitScenePlanChange.mockResolvedValueOnce(
      scenePlanChangeResultSchema.parse({
        ok: true,
        status: 'committed',
        source: source(2),
        graph: unbound,
      }),
    );
    expect(
      await useAppStore.getState().commitAuthorScenePlan({
        expectedSource: source(),
        operation: {
          kind: 'replace',
          next: bound.narrativeTime!,
          bindings: [{ sceneId: 'scene', planId: null }],
        },
      }),
    ).toBe(true);
    const deleted = structuredClone(unbound);
    deleted.nodes = deleted.nodes.filter((n) => n.id !== 'scene');
    deleted.edges = [];
    wire.setting.commitSceneGraphStructure.mockResolvedValueOnce(committed(deleted, 3));
    await act(async () => {
      expect(await result.current.applyActions(removal)).toBe(true);
    });
    const request = wire.setting.commitSceneGraphStructure.mock.calls[0][0];
    expect(request.expectedSource).toEqual(source(2));
    expect(request.next).not.toHaveProperty('narrativeTime');
    expect(request.next.nodes.every((n: object) => !Object.hasOwn(n, 'timePlanRef'))).toBe(true);
    expect(useAppStore.getState().sceneGraphCommitted?.graph?.narrativeTime).toEqual(
      bound.narrativeTime,
    );
    expect(wire.setting.commitScenePlanChange).toHaveBeenCalledTimes(1);
    expect(wire.setting.commitSceneGraphStructure).toHaveBeenCalledTimes(1);
  });
  it('never acknowledges a preview response as an author-plan commit', async () => {
    const next = { workId: 'work-A', revision: 'r1', calendars: [], anchors: [], plans: [] };
    wire.setting.commitScenePlanChange.mockResolvedValueOnce(
      scenePlanChangeResultSchema.parse({
        ok: true,
        status: 'preview',
        graph: graph(),
        source: source(),
      }),
    );
    expect(
      await useAppStore.getState().commitAuthorScenePlan({
        expectedSource: source(),
        operation: { kind: 'replace', next, bindings: [] },
      }),
    ).toBe(false);
    expect(useAppStore.getState().sceneGraphSaveError).toBe('scene-plan-preview-is-not-a-commit');
    expect(useAppStore.getState().scenePlanDraft).not.toBeNull();
  });
  it.each(['set', 'merge', 'delete'] as const)(
    'refuses an unqualified legacy graph %s without grafting the current source or silently flushing it',
    async (action) => {
      useAppStore.setState({ agentSessionId: 'patch-session' });
      useAppStore.getState().setPendingPatch('patch-session', {
        runId: 'run',
        createdAt: new Date().toISOString(),
        patches: [
          {
            field: 'scene_graph',
            action,
            data: graph('Patch'),
            fieldVersion: 1,
            generatedBy: 'fixture',
          },
        ],
      });
      expect(useAppStore.getState().applySelectedPatches()).toBeNull();
      expect(useAppStore.getState().pendingPatchBySession['patch-session']).toBeDefined();
      await vi.waitFor(() => expect(useAppStore.getState().sceneGraphReadback).not.toBeNull());
      expect(useAppStore.getState().sceneGraphSaveError).toBe('scene-graph-unqualified-proposal');
      expect(useAppStore.getState().sceneGraphUnqualifiedProposal).toMatchObject({
        action,
        data: graph('Patch'),
        fieldVersion: 1,
      });
      expect(useAppStore.getState().pendingPatchBySession['patch-session']).toBeDefined();
      expect(useAppStore.getState().sceneGraphCommitted?.source).toEqual(source());
      expect(await useAppStore.getState().flushSceneGraph()).toBe(false);
      expect((await useAppStore.getState().closeProject()).closed).toBe(false);
      expect(wire.setting.commitSceneGraphStructure).not.toHaveBeenCalled();
      expect(wire.setting.syncField).not.toHaveBeenCalled();
      expect(useAppStore.getState().discardSceneGraphDraft()).toBe(true);
      expect(useAppStore.getState().hasPendingSceneGraph()).toBe(false);
      expect(useAppStore.getState().pendingPatchBySession['patch-session']).toBeDefined();
    },
  );
});
describe('actual gesture and inspector consumers', () => {
  const drag = () =>
    ({
      preventDefault: vi.fn(),
      target: document.createElement('div'),
      dataTransfer: {
        getData: (mime: string) =>
          mime === SCENE_DRAG_MIME ? JSON.stringify({ nodeId: 's1' }) : '',
        types: [SCENE_DRAG_MIME],
        dropEffect: 'none',
      },
    }) as any;
  it('routes action batches exactly once with a structural projection', async () => {
    const { result } = renderHook(useSceneGraphEdit);
    wire.setting.commitSceneGraphStructure.mockResolvedValueOnce(committed(graph('Action')));
    await act(async () => {
      expect(
        await result.current.applyActions([
          { op: 'update_scene', scene: { id: 's1', title: 'Action' } },
        ]),
      ).toBe(true);
    });
    expect(wire.setting.commitSceneGraphStructure).toHaveBeenCalledTimes(1);
    expect(wire.setting.commitSceneGraphStructure.mock.calls[0][0].next.nodes[0].title).toBe(
      'Action',
    );
    expect(wire.setting.syncField).not.toHaveBeenCalled();
  });
  it('writes once per timeline completed drop, never during dragover', async () => {
    const { result } = renderHook(useTimelineEdit);
    act(() => {
      result.current.onDragOver(drag());
      result.current.onDragOver(drag());
    });
    expect(wire.setting.commitSceneGraphStructure).not.toHaveBeenCalled();
    act(() => result.current.onDrop(1)(drag()));
    await vi.waitFor(() => expect(wire.setting.commitSceneGraphStructure).toHaveBeenCalledTimes(1));
    expect(
      wire.setting.commitSceneGraphStructure.mock.calls[0][0].next.nodes[0].presentationOrder
        .chapter,
    ).toBe(1);
  });
  it('routes the timeline pending drop through exactly one typed structural commit', async () => {
    const { result } = renderHook(useTimelineEdit);
    act(() => result.current.onPendingDrop(drag()));
    await vi.waitFor(() => expect(wire.setting.commitSceneGraphStructure).toHaveBeenCalledTimes(1));
    expect(
      wire.setting.commitSceneGraphStructure.mock.calls[0][0].next.nodes[0].presentationOrder
        .chapter,
    ).toBe(PENDING_CHAPTER_SENTINEL);
    expect(wire.setting.syncField).not.toHaveBeenCalled();
  });
  it('routes weaving span resize through exactly one typed commit with existing episode IDs', async () => {
    const { result } = renderHook(useWeavingEdit);
    act(() => result.current.onResizeSpanRange('s1', 0, 1));
    await vi.waitFor(() => expect(wire.setting.commitSceneGraphStructure).toHaveBeenCalledTimes(1));
    expect(
      wire.setting.commitSceneGraphStructure.mock.calls[0][0].next.nodes[0].presentationSpans.map(
        (s: { episodeId: string }) => s.episodeId,
      ),
    ).toEqual(['e0', 'e1']);
    expect(wire.setting.syncField).not.toHaveBeenCalled();
  });
  it('routes weaving resize, slot and pending gestures through the same save facade', async () => {
    const { result } = renderHook(useWeavingEdit);
    act(() => result.current.onCellDragOver(drag()));
    expect(wire.setting.commitSceneGraphStructure).not.toHaveBeenCalled();
    act(() => result.current.onSlotDrop(1)(drag()));
    await vi.waitFor(() => expect(wire.setting.commitSceneGraphStructure).toHaveBeenCalledTimes(1));
    expect(
      wire.setting.commitSceneGraphStructure.mock.calls[0][0].next.nodes[0].presentationOrder
        .chapter,
    ).toBe(1);
    // Conflict retains the proposal; another completed gesture must not replay a write.
    act(() => result.current.onPendingCellDrop(drag()));
    expect(wire.setting.commitSceneGraphStructure).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().sceneGraphDraft).not.toBeNull();
  });
  it('retains pending title text in project state when inspector unmount flush fails', async () => {
    useStructureStore.setState({ selectedNodeId: 's1' });
    const pane = render(<SceneDetailPane />);
    const input =
      pane.container.querySelector('input.scene-detail-pane__title') ??
      pane.container.querySelector('input');
    expect(input).toBeTruthy();
    fireEvent.change(input!, { target: { value: 'Text retained across unmount' } });
    expect(useAppStore.getState().sceneGraphDraft?.graph.nodes[0].title).toBe(
      'Text retained across unmount',
    );
    pane.unmount();
    await vi.waitFor(() => expect(wire.setting.commitSceneGraphStructure).toHaveBeenCalledTimes(1));
    expect(useAppStore.getState().sceneGraphDraft?.graph.nodes[0].title).toBe(
      'Text retained across unmount',
    );
    expect(useAppStore.getState().hasUnsavedProjectChanges()).toBe(true);
  });
  it('keeps the selected inspector and scene mounted while a deletion waits and then conflicts', async () => {
    const pending = deferred<CommitSceneGraphStructureResult>();
    wire.setting.commitSceneGraphStructure.mockReturnValueOnce(pending.promise);
    useStructureStore.setState({ selectedNodeId: 's1' });
    const pane = render(<SceneDetailPane />);
    const { result } = renderHook(useSceneGraphEdit);
    let deleting!: Promise<boolean>;
    act(() => {
      deleting = result.current.applyActions([{ op: 'remove_scene', id: 's1' }]);
    });
    expect(pane.container.querySelector('aside[data-scene-detail]')).toBeTruthy();
    expect(useStructureStore.getState().selectedNodeId).toBe('s1');
    pending.resolve(conflict);
    await act(async () => {
      expect(await deleting).toBe(false);
    });
    expect(useStructureStore.getState().selectedNodeId).toBe('s1');
    expect(pane.container.querySelector('aside[data-scene-detail]')).toBeTruthy();
    expect(useAppStore.getState().sceneGraphDraft?.graph.nodes).toEqual([]);
  });
  it('offers translated existing-Fluent recovery without replaying the proposal', async () => {
    for (const locale of ['en-US', 'zh-CN'])
      for (const name of [
        'retained',
        'unbind',
        'readCurrent',
        'discard',
        'current',
        'currentTitle',
        'unqualified',
        'chapterPartial',
      ]) {
        expect(translate(locale, 'structure.save.' + name)).not.toBe('structure.save.' + name);
      }
    await useAppStore.getState().saveSceneGraph(graph('Retained'));
    const view = render(<StructurePage />);
    expect(view.getByRole('alert')).toHaveTextContent(
      translate('en-US', 'structure.save.retained'),
    );
    expect(view.getByRole('alert')).toHaveTextContent(
      translate('en-US', 'structure.save.current', { count: 1 }),
    );
    fireEvent.click(
      view.getByRole('button', { name: translate('en-US', 'structure.save.discard') }),
    );
    expect(useAppStore.getState().sceneGraphDraft).toBeNull();
    expect(wire.setting.commitSceneGraphStructure).toHaveBeenCalledTimes(1);
  });
  it.each([
    ['chapter workspace', ChapterWorkbench],
    ['causal timeline', NarrativeTimelinePanel],
  ] as const)('does not create ghost add selection on conflict (%s)', async (_name, Component) => {
    const view = render(<Component />);
    const button = view.container.querySelector('.narrative-timeline-col-add') as HTMLElement;
    expect(button).toBeTruthy();
    fireEvent.click(button);
    await vi.waitFor(() => expect(wire.setting.commitSceneGraphStructure).toHaveBeenCalledTimes(1));
    expect(useStructureStore.getState().selectedNodeId).toBeNull();
    expect(useAppStore.getState().sceneGraphDraft?.graph.nodes.length).toBe(2);
    expect(useAppStore.getState().sceneGraphCommitted?.graph?.nodes.length).toBe(1);
  });
  it.each([
    ['chapter workspace', ChapterWorkbench],
    ['causal timeline', NarrativeTimelinePanel],
  ] as const)(
    'selects the actually acknowledged added node in the current scope (%s)',
    async (_name, Component) => {
      const pending = deferred<CommitSceneGraphStructureResult>();
      wire.setting.commitSceneGraphStructure.mockReturnValueOnce(pending.promise);
      const view = render(<Component />);
      fireEvent.click(view.container.querySelector('.narrative-timeline-col-add')!);
      const request = wire.setting.commitSceneGraphStructure.mock.calls[0][0];
      // Controlled wire response for this actual outgoing proposal; no replacement save coordinator.
      const actual = sceneGraphSchema.parse(request.next);
      const added = actual.nodes.find((node) => node.id !== 's1')!;
      expect(useStructureStore.getState().selectedNodeId).toBeNull();
      pending.resolve(committed(actual));
      await vi.waitFor(() => expect(useStructureStore.getState().selectedNodeId).toBe(added.id));
      expect(useAppStore.getState().sceneGraphCommitted?.graph).toEqual(actual);
    },
  );
  it.each([
    ['chapter workspace', ChapterWorkbench],
    ['causal timeline', NarrativeTimelinePanel],
  ] as const)(
    'does not replace a newer user selection after add acknowledgment (%s)',
    async (_name, Component) => {
      const pending = deferred<CommitSceneGraphStructureResult>();
      wire.setting.commitSceneGraphStructure.mockReturnValueOnce(pending.promise);
      const view = render(<Component />);
      fireEvent.click(view.container.querySelector('.narrative-timeline-col-add')!);
      const actual = sceneGraphSchema.parse(
        wire.setting.commitSceneGraphStructure.mock.calls[0][0].next,
      );
      act(() => useStructureStore.getState().setSelectedNodeId('s1'));
      pending.resolve(committed(actual));
      await vi.waitFor(() =>
        expect(useAppStore.getState().sceneGraphCommitted?.source).toEqual(source(2)),
      );
      expect(useStructureStore.getState().selectedNodeId).toBe('s1');
    },
  );
  it.each([
    ['chapter workspace', ChapterWorkbench],
    ['causal timeline', NarrativeTimelinePanel],
  ] as const)(
    'ignores an add completion when acknowledgment itself triggers a new project scope (%s)',
    async (_name, Component) => {
      const pending = deferred<CommitSceneGraphStructureResult>();
      wire.setting.commitSceneGraphStructure.mockReturnValueOnce(pending.promise);
      const view = render(<Component />);
      fireEvent.click(view.container.querySelector('.narrative-timeline-col-add')!);
      const actual = sceneGraphSchema.parse(
        wire.setting.commitSceneGraphStructure.mock.calls[0][0].next,
      );
      let rewatched = false;
      const stop = useAppStore.subscribe((state) => {
        if (rewatched || state.sceneGraphCommitted?.source.revision !== '2') return;
        rewatched = true;
        runProjectResets();
        wire.setting.readScenePlanDocument.mockResolvedValueOnce(read(actual, 3));
        void useAppStore.getState().refreshSceneGraph();
      });
      try {
        pending.resolve(committed(actual));
        await vi.waitFor(() =>
          expect(useAppStore.getState().sceneGraphCommitted?.source).toEqual(source(3)),
        );
        expect(useStructureStore.getState().selectedNodeId).toBeNull();
        expect(useAppStore.getState().fieldUndoStack).toEqual([]);
      } finally {
        stop();
      }
    },
  );
});

describe('honest two-effect chapter insertion', () => {
  const shifted = () => {
    const next = graph();
    next.nodes[0].presentationOrder.chapter = 1;
    return next;
  };
  const intended = () =>
    episodeOutlinesSchema.parse([
      { id: 'new', index: 0, title: 'Inserted' },
      ...episodes.map((e) => ({ ...e, index: e.index + 1 })),
    ]);
  it('awaits actual episode persistence before a qualified same-capture dependency read', async () => {
    const first = deferred<void>();
    wire.setting.syncField.mockReturnValueOnce(first.promise);
    wire.setting.readScenePlanDocument.mockResolvedValueOnce(read(graph(), 2, intended()));
    wire.setting.commitSceneGraphStructure.mockResolvedValueOnce(committed(shifted(), 3));
    const reads = wire.setting.readScenePlanDocument.mock.calls.length;
    const saving = useAppStore.getState().saveSceneGraphChapterInsertion(intended(), shifted());
    expect(wire.setting.readScenePlanDocument).toHaveBeenCalledTimes(reads);
    expect(wire.setting.commitSceneGraphStructure).not.toHaveBeenCalled();
    first.resolve();
    expect(await saving).toBe(true);
    expect(wire.setting.syncField).toHaveBeenCalledTimes(1);
    expect(wire.setting.commitSceneGraphStructure.mock.calls[0][0].expectedSource).toEqual(
      source(2),
    );
    expect(wire.setting.commitSceneGraphStructure.mock.calls[0][0].next).toEqual(shifted());
    expect(useAppStore.getState().sceneGraphChapterDraft).toBeNull();
  });
  it.each([false, true])(
    'retains the first-step episode intent on failure with scene shift=%s, blocking ordinary close and replay',
    async (shifts) => {
      wire.setting.syncField.mockRejectedValueOnce(
        new Error('episode save could not be confirmed'),
      );
      expect(
        await useAppStore
          .getState()
          .saveSceneGraphChapterInsertion(intended(), shifts ? shifted() : graph()),
      ).toBe(false);
      expect(useAppStore.getState().sceneGraphChapterDraft).toMatchObject({
        episodeOutlines: intended(),
        phase: 'episodes-pending',
      });
      expect(useAppStore.getState().hasUnsavedProjectChanges()).toBe(true);
      expect(await useAppStore.getState().flushSceneGraph()).toBe(false);
      expect((await useAppStore.getState().closeProject()).closed).toBe(false);
      expect(wire.setting.syncField).toHaveBeenCalledTimes(1);
      expect(wire.setting.commitSceneGraphStructure).not.toHaveBeenCalled();
      expect(useAppStore.getState().discardSceneGraphDraft()).toBe(true);
      expect(useAppStore.getState().sceneGraphChapterDraft).toBeNull();
      expect(useAppStore.getState().creativeFields.episode_outlines).toEqual(episodes);
      expect(useAppStore.getState().hasPendingSceneGraph()).toBe(false);
    },
  );
  it('retains known first-step success when a newer read invalidates the dependent capture', async () => {
    const captured = deferred<ReturnType<typeof read>>();
    wire.setting.readScenePlanDocument.mockReturnValueOnce(captured.promise);
    const saving = useAppStore.getState().saveSceneGraphChapterInsertion(intended(), shifted());
    await vi.waitFor(() =>
      expect(useAppStore.getState().sceneGraphChapterDraft?.phase).toBe('structure-pending'),
    );
    wire.setting.readScenePlanDocument.mockResolvedValueOnce(read(graph(), 3, intended()));
    await useAppStore.getState().refreshSceneGraph();
    captured.resolve(read(graph(), 2, intended()));
    expect(await saving).toBe(false);
    expect(useAppStore.getState().sceneGraphSaveError).toBe('scene-graph-chapter-read-invalidated');
    expect(useAppStore.getState().sceneGraphChapterDraft?.phase).toBe('structure-pending');
    expect(await useAppStore.getState().flushSceneGraph()).toBe(false);
    expect(wire.setting.syncField).toHaveBeenCalledTimes(1);
    expect(wire.setting.commitSceneGraphStructure).not.toHaveBeenCalled();
  });
  it('succeeds honestly when the first episode write needs no dependent scene shift', async () => {
    wire.setting.readScenePlanDocument.mockResolvedValueOnce(read(graph(), 2, intended()));
    expect(await useAppStore.getState().saveSceneGraphChapterInsertion(intended(), graph())).toBe(
      true,
    );
    expect(wire.setting.syncField).toHaveBeenCalledTimes(1);
    expect(wire.setting.commitSceneGraphStructure).not.toHaveBeenCalled();
    expect(useAppStore.getState().sceneGraphCommitted?.source).toEqual(source(2));
    expect(useAppStore.getState().hasPendingSceneGraph()).toBe(false);
    expect(useAppStore.getState().sceneGraphChapterDraft).toBeNull();
  });
  it.each(['graph', 'episodes'])(
    'retains step two after first-step success and %s dependency conflict without another shift',
    async (mismatch) => {
      wire.setting.readScenePlanDocument.mockResolvedValueOnce(
        read(
          mismatch === 'graph' ? graph('External') : graph(),
          2,
          mismatch === 'episodes' ? episodes : intended(),
        ),
      );
      expect(
        await useAppStore.getState().saveSceneGraphChapterInsertion(intended(), shifted()),
      ).toBe(false);
      expect(wire.setting.syncField).toHaveBeenCalledTimes(1);
      expect(wire.setting.commitSceneGraphStructure).not.toHaveBeenCalled();
      expect(useAppStore.getState().sceneGraphDraft?.graph).toEqual(shifted());
      expect(useAppStore.getState().sceneGraphChapterDraft?.phase).toBe('structure-pending');
      expect(useAppStore.getState().creativeFields.episode_outlines).toEqual(intended());
      expect(await useAppStore.getState().flushSceneGraph()).toBe(false);
      expect(
        await useAppStore.getState().saveSceneGraphChapterInsertion(intended(), shifted()),
      ).toBe(false);
      expect(wire.setting.syncField).toHaveBeenCalledTimes(1);
    },
  );
  it('retains partial success when the second actual commit conflicts', async () => {
    wire.setting.readScenePlanDocument
      .mockResolvedValueOnce(read(graph(), 2, intended()))
      .mockResolvedValueOnce(read(graph('Other writer'), 3, intended()));
    expect(await useAppStore.getState().saveSceneGraphChapterInsertion(intended(), shifted())).toBe(
      false,
    );
    expect(useAppStore.getState().sceneGraphCommitted?.source).toEqual(source(2));
    expect(useAppStore.getState().sceneGraphDraft?.graph).toEqual(shifted());
    expect(wire.setting.syncField).toHaveBeenCalledTimes(1);
    expect(wire.setting.commitSceneGraphStructure).toHaveBeenCalledTimes(1);
    expect(await useAppStore.getState().flushSceneGraph()).toBe(false);
    expect(wire.setting.syncField).toHaveBeenCalledTimes(1);
  });
});

describe('successor: qualified reads across actual write settlement', () => {
  it.each(['structure-before', 'structure-during', 'plan-before', 'plan-during'] as const)(
    'rejects an old capture delivered after %s acknowledgment, then admits a fresh read',
    async (mode) => {
      const captured = deferred<ReturnType<typeof read>>();
      const pending = deferred<any>();
      wire.setting.readScenePlanDocument.mockReturnValueOnce(captured.promise);
      const isPlan = mode.startsWith('plan');
      const next = isPlan
        ? sceneGraphSchema.parse({
            ...graph(),
            narrativeTime: {
              workId: 'work-A',
              revision: 'r1',
              calendars: [],
              anchors: [],
              plans: [],
            },
          })
        : graph('Acknowledged');
      if (isPlan) wire.setting.commitScenePlanChange.mockReturnValueOnce(pending.promise);
      else wire.setting.commitSceneGraphStructure.mockReturnValueOnce(pending.promise);
      if (!isPlan) useAppStore.getState().stageSceneGraph(next);
      const save = () =>
        isPlan
          ? useAppStore.getState().commitAuthorScenePlan({
              expectedSource: source(),
              operation: { kind: 'replace', next: next.narrativeTime!, bindings: [] },
            })
          : useAppStore.getState().flushSceneGraph();
      let refresh!: Promise<boolean>;
      if (mode.endsWith('before')) refresh = useAppStore.getState().refreshSceneGraph();
      const saving = save();
      if (mode.endsWith('during')) refresh = useAppStore.getState().refreshSceneGraph();
      pending.resolve(
        isPlan
          ? scenePlanChangeResultSchema.parse({
              ok: true,
              status: 'committed',
              graph: next,
              source: source(2),
            })
          : committed(next),
      );
      expect(await saving).toBe(true);
      captured.resolve(read(graph(), 1));
      expect(await refresh).toBe(false);
      expect(useAppStore.getState().sceneGraphCommitted).toEqual({
        graph: next,
        source: source(2),
      });
      expect(useAppStore.getState().creativeFields.scene_graph).toEqual(next);
      expect(useAppStore.getState().sceneGraphReadback).toBeNull();
      expect(useAppStore.getState().fieldUndoStack).toHaveLength(isPlan ? 0 : 1);
      if (!isPlan)
        expect(useAppStore.getState().fieldUndoStack[0].expectedSource).toEqual(source(2));
      wire.setting.readScenePlanDocument.mockResolvedValueOnce(read(next, 3));
      expect(await useAppStore.getState().refreshSceneGraph()).toBe(true);
      expect(useAppStore.getState().sceneGraphCommitted?.source).toEqual(source(3));
    },
  );
  it('does not let a stale read rejection replace a later acknowledged state or error', async () => {
    const captured = deferred<ReturnType<typeof read>>();
    wire.setting.readScenePlanDocument.mockReturnValueOnce(captured.promise);
    const refresh = useAppStore.getState().refreshSceneGraph();
    wire.setting.commitSceneGraphStructure.mockResolvedValueOnce(committed(graph('Saved')));
    expect(await useAppStore.getState().saveSceneGraph(graph('Saved'))).toBe(true);
    useAppStore.getState().stageSceneGraph(graph('Newer draft'));
    const forbidden = sceneGraphSchema.parse({
      ...graph('Blocked'),
      narrativeTime: { workId: 'work-A', revision: 'r1', calendars: [], anchors: [], plans: [] },
    });
    expect(useAppStore.getState().stageSceneGraph(forbidden)).toBe(false);
    const error = useAppStore.getState().sceneGraphSaveError;
    captured.reject(new Error('obsolete read failure'));
    expect(await refresh).toBe(false);
    expect(useAppStore.getState().sceneGraphSaveError).toBe(error);
    expect(useAppStore.getState().sceneGraphDraft?.graph).toEqual(forbidden);
    expect(useAppStore.getState().sceneGraphCommitted?.source).toEqual(source(2));
  });
  it('does not let an obsolete compound-era refresh replace the qualified dependency and second acknowledgment', async () => {
    const first = deferred<void>();
    const oldRead = deferred<ReturnType<typeof read>>();
    const intended = episodeOutlinesSchema.parse([
      { id: 'new', index: 0, title: 'Inserted' },
      ...episodes.map((e) => ({ ...e, index: e.index + 1 })),
    ]);
    const shifted = graph();
    shifted.nodes[0].presentationOrder.chapter = 1;
    wire.setting.syncField.mockReturnValueOnce(first.promise);
    const saving = useAppStore.getState().saveSceneGraphChapterInsertion(intended, shifted);
    wire.setting.readScenePlanDocument.mockReturnValueOnce(oldRead.promise);
    const refresh = useAppStore.getState().refreshSceneGraph();
    wire.setting.readScenePlanDocument.mockResolvedValueOnce(read(graph(), 2, intended));
    wire.setting.commitSceneGraphStructure.mockResolvedValueOnce(committed(shifted, 3));
    first.resolve();
    expect(await saving).toBe(true);
    oldRead.resolve(read(graph(), 1));
    expect(await refresh).toBe(false);
    expect(useAppStore.getState().sceneGraphCommitted).toEqual({
      graph: shifted,
      source: source(3),
    });
    expect(useAppStore.getState().creativeFields.episode_outlines).toEqual(intended);
    expect(wire.setting.syncField).toHaveBeenCalledTimes(1);
    expect(wire.setting.commitSceneGraphStructure.mock.calls[0][0].expectedSource).toEqual(
      source(2),
    );
  });
  it('does not let a retired project write terminal invalidate a new scope qualified read', async () => {
    const pending = deferred<CommitSceneGraphStructureResult>();
    wire.setting.commitSceneGraphStructure.mockReturnValueOnce(pending.promise);
    const saving = useAppStore.getState().saveSceneGraph(graph('Old project'));
    runProjectResets();
    const captured = deferred<ReturnType<typeof read>>();
    wire.setting.readScenePlanDocument.mockReturnValueOnce(captured.promise);
    const refresh = useAppStore.getState().refreshSceneGraph();
    pending.resolve(committed(graph('Old project')));
    expect(await saving).toBe(false);
    captured.resolve(read(graph('New scope'), 4));
    expect(await refresh).toBe(true);
    expect(useAppStore.getState().sceneGraphCommitted?.source).toEqual(source(4));
  });
});

describe('successor: real inline line-name input and settlement', () => {
  const renamed = (name: string) => {
    const next = graph();
    next.lines[0].name = name;
    return next;
  };
  function openRename() {
    act(() => useStructureStore.getState().setEditingLineId('main'));
    const view = render(<NarrativeTimelinePanel />);
    const input = () => view.container.querySelector<HTMLInputElement>('[data-lane-edit="main"]')!;
    expect(input()).toBeTruthy();
    return { view, input };
  }
  it('deduplicates Enter plus blur while pending and closes only the acknowledged input', async () => {
    const pending = deferred<CommitSceneGraphStructureResult>();
    wire.setting.commitSceneGraphStructure.mockReturnValueOnce(pending.promise);
    const { input } = openRename();
    fireEvent.change(input(), { target: { value: 'First rename' } });
    fireEvent.keyDown(input(), { key: 'Enter' });
    expect(useAppStore.getState().sceneGraphDraft?.graph.lines[0].name).toBe('First rename');
    fireEvent.blur(input());
    expect(wire.setting.commitSceneGraphStructure).toHaveBeenCalledTimes(1);
    pending.resolve(committed(renamed('First rename')));
    await vi.waitFor(() => expect(useStructureStore.getState().editingLineId).toBeNull());
    expect(useAppStore.getState().sceneGraphCommitted?.graph?.lines[0].name).toBe('First rename');
  });
  it('retains newer actual typing through the earlier acknowledgment and lets a later Enter save it', async () => {
    const pending = deferred<CommitSceneGraphStructureResult>();
    wire.setting.commitSceneGraphStructure.mockReturnValueOnce(pending.promise);
    const { input } = openRename();
    fireEvent.change(input(), { target: { value: 'Sent rename' } });
    fireEvent.keyDown(input(), { key: 'Enter' });
    fireEvent.change(input(), { target: { value: 'Typed later' } });
    pending.resolve(committed(renamed('Sent rename')));
    await vi.waitFor(() => expect(useAppStore.getState().sceneGraphWritePending).toBe(false));
    expect(useStructureStore.getState().editingLineId).toBe('main');
    expect(input()).toHaveValue('Typed later');
    expect(useAppStore.getState().sceneGraphDraft?.graph.lines[0].name).toBe('Typed later');
    wire.setting.commitSceneGraphStructure.mockResolvedValueOnce(
      committed(renamed('Typed later'), 3),
    );
    fireEvent.keyDown(input(), { key: 'Enter' });
    await vi.waitFor(() => expect(useStructureStore.getState().editingLineId).toBeNull());
    expect(wire.setting.commitSceneGraphStructure).toHaveBeenCalledTimes(2);
    expect(wire.setting.commitSceneGraphStructure.mock.calls[1][0].expectedSource).toEqual(
      source(2),
    );
  });
  it('releases failed submission ownership for an explicit qualified recovery and a new rename intent', async () => {
    const { view, input } = openRename();
    const recovery = render(<SceneGraphSaveStatus />);
    fireEvent.change(input(), { target: { value: 'Failed rename' } });
    fireEvent.keyDown(input(), { key: 'Enter' });
    await vi.waitFor(() => expect(useAppStore.getState().sceneGraphWritePending).toBe(false));
    expect(input()).toHaveValue('Failed rename');
    expect(useAppStore.getState().sceneGraphSaveError).toBe('Source changed');
    fireEvent.click(
      recovery.getByRole('button', { name: translate('en-US', 'structure.save.discard') }),
    );
    expect(input()).toHaveValue('Main');
    wire.setting.commitSceneGraphStructure.mockResolvedValueOnce(
      committed(renamed('Explicit retry')),
    );
    fireEvent.change(input(), { target: { value: 'Explicit retry' } });
    fireEvent.keyDown(input(), { key: 'Enter' });
    await vi.waitFor(() => expect(useStructureStore.getState().editingLineId).toBeNull());
    expect(view.container.querySelector('[data-lane-edit]')).toBeNull();
    expect(wire.setting.commitSceneGraphStructure).toHaveBeenCalledTimes(2);
  });
  it('allows Escape after failure and suppresses the removal blur without replaying the retained proposal', async () => {
    const { input } = openRename();
    fireEvent.change(input(), { target: { value: 'Failed rename' } });
    fireEvent.keyDown(input(), { key: 'Enter' });
    await vi.waitFor(() => expect(useAppStore.getState().sceneGraphWritePending).toBe(false));
    const old = input();
    fireEvent.keyDown(old, { key: 'Escape' });
    fireEvent.blur(old);
    expect(useStructureStore.getState().editingLineId).toBeNull();
    expect(wire.setting.commitSceneGraphStructure).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().sceneGraphDraft?.graph.lines[0].name).toBe('Failed rename');
  });
  it('does not close a newer same-line editing session when an earlier request settles', async () => {
    const pending = deferred<CommitSceneGraphStructureResult>();
    wire.setting.commitSceneGraphStructure.mockReturnValueOnce(pending.promise);
    const { input } = openRename();
    fireEvent.change(input(), { target: { value: 'Sent rename' } });
    fireEvent.keyDown(input(), { key: 'Enter' });
    fireEvent.keyDown(input(), { key: 'Escape' });
    act(() => useStructureStore.getState().setEditingLineId('main'));
    fireEvent.change(input(), { target: { value: 'Reopened newer input' } });
    pending.resolve(committed(renamed('Sent rename')));
    await vi.waitFor(() => expect(useAppStore.getState().sceneGraphWritePending).toBe(false));
    expect(input()).toHaveValue('Reopened newer input');
    expect(useStructureStore.getState().editingLineId).toBe('main');
    expect(useAppStore.getState().sceneGraphDraft?.graph.lines[0].name).toBe(
      'Reopened newer input',
    );
    fireEvent.change(input(), { target: { value: 'Kept typing after acknowledgment' } });
    expect(useAppStore.getState().sceneGraphDraft?.graph.lines[0].name).toBe(
      'Kept typing after acknowledgment',
    );
  });
});

describe('successor: mounted inspector canonical adoption', () => {
  it('discards failed visible text through existing recovery, cancels debounce, and never resurrects it on a summary-only edit', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    useStructureStore.setState({ selectedNodeId: 's1' });
    const pane = render(<SceneDetailPane />);
    const recovery = render(<SceneGraphSaveStatus />);
    const title = pane.getByRole('textbox', { name: translate('en-US', 'sceneDetail.titleField') });
    const summary = pane.getByRole('textbox', {
      name: translate('en-US', 'sceneDetail.summaryField'),
    });
    expect(title).toHaveValue('Before');
    expect(summary).toHaveValue('Summary');
    fireEvent.change(title, { target: { value: 'Discard this title' } });
    await act(async () => {
      expect(await useAppStore.getState().flushSceneGraph()).toBe(false);
    });
    expect(title).toHaveValue('Discard this title');
    fireEvent.click(
      recovery.getByRole('button', { name: translate('en-US', 'structure.save.discard') }),
    );
    expect(title).toHaveValue('Before');
    expect(summary).toHaveValue('Summary');
    expect(useAppStore.getState().hasPendingSceneGraph()).toBe(false);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(550);
    });
    vi.useRealTimers();
    expect(wire.setting.commitSceneGraphStructure).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().hasPendingSceneGraph()).toBe(false);
    fireEvent.change(summary, { target: { value: 'Only new summary' } });
    expect(useAppStore.getState().sceneGraphDraft?.graph.nodes[0]).toMatchObject({
      title: 'Before',
      summary: 'Only new summary',
    });
    const next = graph();
    next.nodes[0].summary = 'Only new summary';
    wire.setting.commitSceneGraphStructure.mockResolvedValueOnce(committed(next));
    await act(async () => {
      expect(await useAppStore.getState().flushSceneGraph()).toBe(true);
    });
    expect(wire.setting.commitSceneGraphStructure.mock.calls[1][0].next.nodes[0]).toMatchObject({
      title: 'Before',
      summary: 'Only new summary',
    });
  });
  it('retains real newer inspector input while the earlier text commit settles', async () => {
    useStructureStore.setState({ selectedNodeId: 's1' });
    const pane = render(<SceneDetailPane />);
    const title = pane.getByRole('textbox', { name: translate('en-US', 'sceneDetail.titleField') });
    const summary = pane.getByRole('textbox', {
      name: translate('en-US', 'sceneDetail.summaryField'),
    });
    const pending = deferred<CommitSceneGraphStructureResult>();
    wire.setting.commitSceneGraphStructure.mockReturnValueOnce(pending.promise);
    fireEvent.change(title, { target: { value: 'Sent title' } });
    const saving = useAppStore.getState().flushSceneGraph();
    fireEvent.change(summary, { target: { value: 'Newer summary' } });
    pending.resolve(committed(graph('Sent title')));
    await act(async () => {
      expect(await saving).toBe(true);
    });
    expect(title).toHaveValue('Sent title');
    expect(summary).toHaveValue('Newer summary');
    expect(useAppStore.getState().sceneGraphDraft?.graph.nodes[0].summary).toBe('Newer summary');
    expect(useAppStore.getState().hasPendingSceneGraph()).toBe(true);
  });
});

describe('successor: terminal editor and request scope guards', () => {
  it('invalidates a pending refresh when explicit qualified discard adopts canonical state', async () => {
    await useAppStore.getState().saveSceneGraph(graph('Failed draft'));
    const old = deferred<ReturnType<typeof read>>();
    wire.setting.readScenePlanDocument.mockReturnValueOnce(old.promise);
    const refresh = useAppStore.getState().refreshSceneGraph();
    expect(useAppStore.getState().discardSceneGraphDraft()).toBe(true);
    useAppStore.getState().stageSceneGraphText('s1', 'Real post-discard input', 'Summary');
    old.resolve(read(graph('Discarded-era capture'), 5));
    expect(await refresh).toBe(false);
    expect(useAppStore.getState().sceneGraphCommitted?.graph).toEqual(graph());
    expect(useAppStore.getState().sceneGraphDraft?.graph.nodes[0].title).toBe(
      'Real post-discard input',
    );
    expect(useAppStore.getState().sceneGraphReadback).toBeNull();
    expect(useAppStore.getState().sceneGraphSaveError).toBeNull();
  });
  it('does not let a reset inspector debounce re-stage or submit text into a new same-project scope', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    useStructureStore.setState({ selectedNodeId: 's1' });
    const pane = render(<SceneDetailPane />);
    fireEvent.change(
      pane.getByRole('textbox', { name: translate('en-US', 'sceneDetail.titleField') }),
      { target: { value: 'Old epoch text' } },
    );
    act(() => runProjectResets());
    await act(async () => {
      await hydrate(graph('Canonical after reset'));
    });
    act(() => useStructureStore.getState().setSelectedNodeId('s1'));
    expect(
      pane.getByRole('textbox', { name: translate('en-US', 'sceneDetail.titleField') }),
    ).toHaveValue('Canonical after reset');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(550);
    });
    vi.useRealTimers();
    expect(useAppStore.getState().hasPendingSceneGraph()).toBe(false);
    expect(wire.setting.commitSceneGraphStructure).not.toHaveBeenCalled();
  });
});

describe('successor: existing unsubmitted rename cancellation', () => {
  it('cancels pre-submit local text with Escape, without a blur write or a phantom dirty project', async () => {
    useStructureStore.setState({ editingLineId: 'main' });
    const view = render(<NarrativeTimelinePanel />);
    const input = view.container.querySelector<HTMLInputElement>('[data-lane-edit="main"]')!;
    fireEvent.change(input, { target: { value: 'Cancel before submit' } });
    fireEvent.keyDown(input, { key: 'Escape' });
    fireEvent.blur(input);
    expect(useStructureStore.getState().editingLineId).toBeNull();
    expect(useAppStore.getState().hasPendingSceneGraph()).toBe(false);
    expect(useAppStore.getState().creativeFields.scene_graph).toEqual(graph());
    expect(await useAppStore.getState().flushSceneGraph()).toBe(true);
    expect(wire.setting.commitSceneGraphStructure).not.toHaveBeenCalled();
  });
});

/** CR67-76: recovery stays reachable and honest across read failures and outstanding writes. */
describe('review repair: common recovery and action failures', () => {
  afterEach(() => vi.useRealTimers());
  it.each(['protected-state', 'bound-scene-removal'])(
    'maps the real %s guard to explicit unbind guidance',
    async (guard) => {
      let message = '';
      try {
        const bound = authorGraph('work-A');
        if (guard === 'bound-scene-removal') {
          const next = structureOnlyProjection(bound);
          next.nodes = next.nodes.filter((node) => node.id !== 'scene');
          retainScenePlanState(bound, next);
        } else {
          const next = structuredClone(bound);
          delete next.nodes[1].timePlanRef;
          // The actual staging boundary emits the shared protected-state error.
          await hydrate(bound);
          useAppStore.getState().stageSceneGraph(next);
          message = useAppStore.getState().sceneGraphSaveError ?? '';
        }
      } catch (error) {
        message = String(error);
      }
      expect(message).toContain(guard);
      useAppStore.setState({ sceneGraphSaveError: message });
      const view = render(<SceneGraphSaveStatus />);
      expect(view.getByRole('alert')).toHaveTextContent(
        translate('en-US', 'structure.save.unbind'),
      );
    },
  );
  it('keeps qualified read/discard recovery outside both collapsed inert zones', async () => {
    useStructureStore.setState({ structureZonesCollapsed: { causal: true, workbench: true } });
    await useAppStore.getState().saveSceneGraph(graph('Retained'));
    const view = render(<StructurePage />);
    const alert = view.getByRole('alert');
    expect(alert.closest('[inert], [data-zone-body]')).toBeNull();
    expect(view.container.querySelectorAll('[data-zone-body][inert]')).toHaveLength(2);
    expect(
      view.getByRole('button', { name: translate('en-US', 'structure.save.readCurrent') }),
    ).toBeEnabled();
    fireEvent.click(
      view.getByRole('button', { name: translate('en-US', 'structure.save.discard') }),
    );
    expect(useAppStore.getState().hasPendingSceneGraph()).toBe(false);
    expect(wire.setting.commitSceneGraphStructure).toHaveBeenCalledTimes(1);
    expect((await useAppStore.getState().closeProject()).closed).toBe(true);
  });
  it.each([false, true])(
    'shows retryable no-draft read failure with graph present=%s and permits switching',
    async (present) => {
      if (!present)
        useAppStore.setState({
          sceneGraphCommitted: null,
          creativeFields: { episode_outlines: episodes },
        });
      const previous = useAppStore.getState().sceneGraphCommitted;
      wire.setting.readScenePlanDocument.mockRejectedValueOnce(new Error('Read offline'));
      expect(await useAppStore.getState().refreshSceneGraph()).toBe(false);
      expect(useAppStore.getState().sceneGraphSaveError).toBeNull();
      expect(useAppStore.getState().sceneGraphReadError).toBe('Read offline');
      expect(useAppStore.getState().sceneGraphCommitted).toBe(previous);
      const view = render(<StructurePage />);
      expect(view.getByRole('alert')).toHaveTextContent(
        translate('en-US', 'structure.save.readFailed'),
      );
      expect(
        view.queryByRole('button', { name: translate('en-US', 'structure.save.discard') }),
      ).toBeNull();
      expect(useAppStore.getState().hasUnsavedProjectChanges()).toBe(false);
      expect((await useAppStore.getState().openProject(project('C:/fixture/B'))).opened).toBe(true);
      expect(wire.setting.commitSceneGraphStructure).not.toHaveBeenCalled();
    },
  );
  it('clears an ephemeral read error only after a successful qualified retry', async () => {
    wire.setting.readScenePlanDocument.mockRejectedValueOnce(new Error('Read offline'));
    await useAppStore.getState().refreshSceneGraph();
    const view = render(<SceneGraphSaveStatus />);
    wire.setting.readScenePlanDocument.mockResolvedValueOnce(read(graph('Read after retry'), 8));
    fireEvent.click(
      view.getByRole('button', { name: translate('en-US', 'structure.save.readCurrent') }),
    );
    await vi.waitFor(() => expect(useAppStore.getState().sceneGraphReadError).toBeNull());
    expect(useAppStore.getState().sceneGraphCommitted?.source).toEqual(source(8));
    expect(view.queryByRole('alert')).toBeNull();
  });
  it('keeps a retained-write latch when recovery read fails, while keeping retry visible', async () => {
    await useAppStore.getState().saveSceneGraph(graph('Retained'));
    wire.setting.readScenePlanDocument.mockRejectedValueOnce(new Error('Recovery read offline'));
    await useAppStore.getState().refreshSceneGraph();
    expect(useAppStore.getState().sceneGraphSaveError).toBe('Source changed');
    expect(useAppStore.getState().sceneGraphReadError).toBe('Recovery read offline');
    const view = render(<SceneGraphSaveStatus />);
    expect(view.getByRole('alert')).toHaveTextContent(
      translate('en-US', 'structure.save.retained'),
    );
    expect(view.getByRole('alert')).toHaveTextContent(
      translate('en-US', 'structure.save.readFailed'),
    );
    expect((await useAppStore.getState().openProject(project('C:/fixture/B'))).opened).toBe(false);
  });
  it('returns a visible episode validation failure without throwing or beginning either write', async () => {
    const view = render(<SceneGraphSaveStatus />);
    let outcome: boolean | undefined;
    await act(async () => {
      outcome = await useAppStore
        .getState()
        .saveSceneGraphChapterInsertion([{ id: '', index: -1 }] as any, graph());
    });
    expect(outcome).toBe(false);
    expect(useAppStore.getState().sceneGraphSaveError).toBe('scene-graph-episodes-invalid');
    expect(view.getByRole('alert')).toHaveTextContent(
      translate('en-US', 'structure.save.invalidEpisodes'),
    );
    expect(wire.setting.syncField).not.toHaveBeenCalled();
    expect(wire.setting.commitSceneGraphStructure).not.toHaveBeenCalled();
  });
  it('handles a rejected line rename, leaves failure visible, and allows Escape to close the editor', async () => {
    useStructureStore.setState({ editingLineId: 'main' });
    const view = render(<NarrativeTimelinePanel />);
    const input = view.container.querySelector('[data-lane-edit="main"]')!;
    // Exercise the real action projection throwing before saveSceneGraph can parse it.
    const displayed = useAppStore.getState().creativeFields.scene_graph as SceneGraph;
    const validLines = displayed.lines;
    fireEvent.change(input, { target: { value: 'Rename that failed' } });
    // The existing shape guard validates arrays, not each line. Restore the fixture
    // before React renders the async failure; the real projector still receives it.
    displayed.lines = [null as any];
    try {
      fireEvent.keyDown(input, { key: 'Enter' });
    } finally {
      displayed.lines = validLines;
    }
    await vi.waitFor(() => expect(useAppStore.getState().sceneGraphSaveError).toBeTruthy());
    expect(useStructureStore.getState().editingLineId).toBe('main');
    expect(input).toHaveValue('Rename that failed');
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(useStructureStore.getState().editingLineId).toBeNull();
    expect(wire.setting.commitSceneGraphStructure).not.toHaveBeenCalled();
  });
  it('restores only incident displayed edges with valid endpoints, keeping newer draft edges and unrelated deletions', async () => {
    const linked = graph();
    linked.nodes.push(
      ...['s2', 's3', 's4'].map((id, pos) => ({
        ...structuredClone(linked.nodes[0]),
        id,
        storyTime: pos + 2,
      })),
    );
    linked.edges = [
      { id: 'restore', from: 's1', to: 's2', type: 'CAUSAL' },
      { id: 'newer', from: 's1', to: 's3', type: 'CAUSAL' },
      { id: 'missing-endpoint', from: 's1', to: 's4', type: 'CAUSAL' },
      { id: 'unrelated', from: 's2', to: 's3', type: 'CAUSAL' },
    ];
    await hydrate(linked);
    const proposed = applySceneGraphActions(linked, [
      { op: 'remove_scene', id: 's1' },
      { op: 'remove_scene', id: 's4' },
      { op: 'remove_edge', id: 'restore' },
      { op: 'remove_edge', id: 'missing-endpoint' },
      { op: 'remove_edge', id: 'unrelated' },
      { op: 'add_edge', edge: { id: 'newer', from: 's2', to: 's3', type: 'SUSPENSE' } },
      { op: 'update_line', line: { id: 'main', name: 'Newer line edit' } },
    ]);
    useAppStore.getState().stageSceneGraph(proposed);
    useAppStore.getState().stageSceneGraphText('s1', 'Restored text', 'New summary');
    const restored = useAppStore.getState().sceneGraphDraft!.graph;
    expect(restored.nodes.map((node) => node.id)).toEqual(['s2', 's3', 's1']);
    expect(restored.edges).toEqual([proposed.edges[0], linked.edges[0]]);
    expect(restored.edges[0]).toMatchObject({
      id: 'newer',
      from: 's2',
      to: 's3',
      type: 'SUSPENSE',
    });
    expect(restored.lines[0].name).toBe('Newer line edit');
    expect(restored.nodes[2]).toMatchObject({ title: 'Restored text', summary: 'New summary' });
    wire.setting.commitSceneGraphStructure.mockResolvedValueOnce(committed(restored));
    expect(await useAppStore.getState().flushSceneGraph()).toBe(true);
    expect(wire.setting.commitSceneGraphStructure.mock.calls[0][0].next.edges).toEqual(
      restored.edges,
    );
  });
  it('does not resurrect an incident edge deleted and displayed as absent before a later scene deletion', async () => {
    const linked = graph();
    linked.nodes.push({ ...structuredClone(linked.nodes[0]), id: 's2', storyTime: 2 });
    linked.edges = [{ id: 'removed-before', from: 's1', to: 's2', type: 'CAUSAL' }];
    await hydrate(linked);
    const withoutEdge = applySceneGraphActions(linked, [
      { op: 'remove_edge', id: 'removed-before' },
    ]);
    useAppStore.getState().stageSceneGraph(withoutEdge);
    useAppStore
      .getState()
      .stageSceneGraph(applySceneGraphActions(withoutEdge, [{ op: 'remove_scene', id: 's1' }]));
    useAppStore.getState().stageSceneGraphText('s1', 'Restore only the scene', 'Summary');
    expect(useAppStore.getState().sceneGraphDraft!.graph.edges).toEqual([]);
  });
  it.each(['en-US', 'zh-CN'])(
    'provides complete current recovery and direct timeline copy in %s',
    (locale) => {
      for (const name of ['readFailed', 'writeUnknown', 'invalidEpisodes'])
        expect(translate(locale, 'structure.save.' + name)).not.toBe('structure.save.' + name);
      const copy = translate(locale, 'structure.emptyDesc');
      expect(copy).not.toBe('structure.emptyDesc');
      expect(copy).not.toMatch(/Agent|AI|人工审核|补丁/);
    },
  );
});

describe('review repair: outstanding physical writes', () => {
  afterEach(() => vi.useRealTimers());
  it.each(['structure', 'plan', 'episodes'] as const)(
    'shows bounded unknown feedback for %s without releasing physical capacity',
    async (kind) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const physical = deferred<any>();
      const next = graph('Sent before delay');
      const change = {
        expectedSource: source(),
        operation: {
          kind: 'replace' as const,
          next: { workId: 'work-A', revision: 'r1', calendars: [], anchors: [], plans: [] },
          bindings: [],
        },
      };
      if (kind === 'structure')
        wire.setting.commitSceneGraphStructure.mockReturnValueOnce(physical.promise);
      if (kind === 'plan') wire.setting.commitScenePlanChange.mockReturnValueOnce(physical.promise);
      if (kind === 'episodes') wire.setting.syncField.mockReturnValueOnce(physical.promise);
      let saving!: Promise<boolean>;
      act(() => {
        saving =
          kind === 'structure'
            ? useAppStore.getState().saveSceneGraph(next)
            : kind === 'plan'
              ? useAppStore.getState().commitAuthorScenePlan(change)
              : useAppStore.getState().saveSceneGraphChapterInsertion(episodes, next);
      });
      const view = render(<SceneGraphSaveStatus />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(SCENE_GRAPH_WRITE_FEEDBACK_MS - 1);
      });
      expect(view.queryByRole('alert')).toBeNull();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(view.getByRole('alert')).toHaveTextContent(
        translate('en-US', 'structure.save.writeUnknown'),
      );
      expect(useAppStore.getState().sceneGraphWritePending).toBe(true);
      expect(useAppStore.getState().discardSceneGraphDraft()).toBe(false);
      let switched = false;
      const opening = useAppStore
        .getState()
        .openProject(project('C:/fixture/B'))
        .then((result) => {
          switched = result.opened;
          return result;
        });
      expect(await useAppStore.getState().saveSceneGraph(graph('Newer while unknown'))).toBe(false);
      expect(await useAppStore.getState().commitAuthorScenePlan(change)).toBe(false);
      expect(await useAppStore.getState().saveSceneGraphChapterInsertion(episodes, next)).toBe(
        false,
      );
      await Promise.resolve();
      expect(switched).toBe(false);
      expect(useAppStore.getState().currentProject?.path).toBe(project().path);
      expect(wire.setting.commitSceneGraphStructure).toHaveBeenCalledTimes(
        kind === 'structure' ? 1 : 0,
      );
      expect(wire.setting.commitScenePlanChange).toHaveBeenCalledTimes(kind === 'plan' ? 1 : 0);
      expect(wire.setting.syncField).toHaveBeenCalledTimes(kind === 'episodes' ? 1 : 0);
      // A pre-settlement read cannot authorize discard after a later physical landing.
      wire.setting.readScenePlanDocument.mockResolvedValueOnce(
        read(graph('Before late landing'), 4),
      );
      await act(async () => {
        await useAppStore.getState().refreshSceneGraph();
      });
      wire.setting.readScenePlanDocument.mockResolvedValueOnce(read(next, 5));
      await act(async () => {
        physical.resolve(
          kind === 'episodes'
            ? undefined
            : kind === 'plan'
              ? scenePlanChangeResultSchema.parse({
                  ok: true,
                  status: 'committed',
                  source: source(5),
                  graph: next,
                })
              : committed(next, 5),
        );
        expect(await saving).toBe(false);
        expect((await opening).opened).toBe(false);
      });
      expect(useAppStore.getState().sceneGraphWritePending).toBe(false);
      expect(useAppStore.getState().sceneGraphSaveError).toBe('scene-graph-write-result-unknown');
      expect(useAppStore.getState().sceneGraphCommitted?.source).toEqual(source());
      expect(useAppStore.getState().sceneGraphReadback?.source).toEqual(source(5));
      expect(useAppStore.getState().sceneGraphDraft?.graph.nodes[0].title).toBe(
        'Newer while unknown',
      );
      expect(useAppStore.getState().fieldUndoStack).toEqual([]);
      act(() => {
        expect(useAppStore.getState().discardSceneGraphDraft()).toBe(true);
      });
      expect(useAppStore.getState().sceneGraphCommitted?.source).toEqual(source(5));
    },
  );
  it('keeps unknown state after a late rejection and requires a post-settlement qualified read before discard', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const physical = deferred<CommitSceneGraphStructureResult>();
    wire.setting.commitSceneGraphStructure.mockReturnValueOnce(physical.promise);
    const saving = useAppStore.getState().saveSceneGraph(graph('Retained after late rejection'));
    await vi.advanceTimersByTimeAsync(SCENE_GRAPH_WRITE_FEEDBACK_MS);
    wire.setting.readScenePlanDocument.mockResolvedValueOnce(read(graph('Too early'), 4));
    await useAppStore.getState().refreshSceneGraph();
    wire.setting.readScenePlanDocument.mockRejectedValueOnce(
      new Error('Post-settlement read unavailable'),
    );
    physical.reject(new Error('Late transport rejection'));
    expect(await saving).toBe(false);
    expect(useAppStore.getState().sceneGraphSaveError).toBe('scene-graph-write-result-unknown');
    expect(useAppStore.getState().sceneGraphReadback).toBeNull();
    expect(useAppStore.getState().discardSceneGraphDraft()).toBe(false);
    expect(await useAppStore.getState().flushSceneGraph()).toBe(false);
    expect(wire.setting.commitSceneGraphStructure).toHaveBeenCalledTimes(1);
    wire.setting.readScenePlanDocument.mockResolvedValueOnce(read(graph('Qualified recovery'), 8));
    expect(await useAppStore.getState().refreshSceneGraph()).toBe(true);
    expect(useAppStore.getState().discardSceneGraphDraft()).toBe(true);
    expect(useAppStore.getState().sceneGraphCommitted?.source).toEqual(source(8));
  });
  it('ignores late settlement and its feedback after the original scope was invalidated', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const physical = deferred<CommitSceneGraphStructureResult>();
    wire.setting.commitSceneGraphStructure.mockReturnValueOnce(physical.promise);
    const saving = useAppStore.getState().saveSceneGraph(graph('Old scope'));
    await vi.advanceTimersByTimeAsync(SCENE_GRAPH_WRITE_FEEDBACK_MS);
    useAppStore.setState({ currentProject: project('C:/fixture/B') });
    runProjectResets();
    await hydrate(graph('New scope'));
    physical.resolve(committed(graph('Old scope'), 7));
    expect(await saving).toBe(false);
    expect(useAppStore.getState().sceneGraphCommitted?.graph?.nodes[0].title).toBe('New scope');
    expect(useAppStore.getState().sceneGraphSaveError).toBeNull();
    expect(useAppStore.getState().sceneGraphWritePending).toBe(false);
    expect(useAppStore.getState().fieldUndoStack).toEqual([]);
  });
});

/** CR76: equivalent key order is not a new edit or a chapter-step conflict; array order still matters. */
describe('review repair: shared canonical equality through actual renderer operations', () => {
  it('does not create a draft, dirty state or physical write for a shape-valid reordered committed graph', async () => {
    const original = graph();
    const { nodes, ...rest } = original;
    const reordered: SceneGraph = { ...rest, nodes };
    expect(sceneGraphSchema.safeParse(reordered).success).toBe(true);
    expect(Object.keys(reordered)).not.toEqual(Object.keys(original));
    const basis = useAppStore.getState().sceneGraphCommitted!;
    useAppStore.setState({ sceneGraphCommitted: { ...basis, graph: reordered } });
    expect(await useAppStore.getState().saveSceneGraph(original)).toBe(true);
    expect(useAppStore.getState().sceneGraphDraft).toBeNull();
    expect(useAppStore.getState().hasPendingSceneGraph()).toBe(false);
    expect(useAppStore.getState().hasUnsavedProjectChanges()).toBe(false);
    expect(useAppStore.getState().fieldUndoStack).toEqual([]);
    expect(wire.setting.commitSceneGraphStructure).not.toHaveBeenCalled();
  });
  it('continues the actual chapter dependency write when its qualified graph only differs in object key order', async () => {
    const original = graph();
    const { nodes, ...rest } = original;
    const reordered: SceneGraph = { ...rest, nodes };
    expect(sceneGraphSchema.safeParse(reordered).success).toBe(true);
    expect(Object.keys(reordered)).not.toEqual(Object.keys(original));
    const basis = useAppStore.getState().sceneGraphCommitted!;
    useAppStore.setState({ sceneGraphCommitted: { ...basis, graph: reordered } });
    const intended = episodeOutlinesSchema.parse([
      { id: 'new-first', index: 0, title: 'Inserted chapter' },
      ...episodes.map((episode) => ({ ...episode, index: episode.index + 1 })),
    ]);
    const next = graph('Actual structural edit after chapter insertion');
    wire.setting.readScenePlanDocument.mockResolvedValueOnce(read(original, 2, intended));
    wire.setting.commitSceneGraphStructure.mockResolvedValueOnce(committed(next, 3));
    expect(await useAppStore.getState().saveSceneGraphChapterInsertion(intended, next)).toBe(true);
    expect(wire.setting.syncField).toHaveBeenCalledTimes(1);
    expect(wire.setting.syncField).toHaveBeenCalledWith(
      project().path,
      'episode_outlines',
      intended,
    );
    expect(wire.setting.commitSceneGraphStructure).toHaveBeenCalledTimes(1);
    expect(wire.setting.commitSceneGraphStructure.mock.calls[0][0].expectedSource).toEqual(
      source(2),
    );
    expect(wire.setting.commitSceneGraphStructure.mock.calls[0][0].next.nodes[0].title).toBe(
      next.nodes[0].title,
    );
    expect(useAppStore.getState().sceneGraphCommitted?.source).toEqual(source(3));
    expect(useAppStore.getState().sceneGraphSaveError).toBeNull();
    expect(useAppStore.getState().hasPendingSceneGraph()).toBe(false);
  });
  it('still refuses a qualified chapter dependency whose episode array is reordered', async () => {
    const original = graph();
    const { nodes, ...rest } = original;
    const reordered: SceneGraph = { ...rest, nodes };
    const basis = useAppStore.getState().sceneGraphCommitted!;
    useAppStore.setState({ sceneGraphCommitted: { ...basis, graph: reordered } });
    const intended = episodeOutlinesSchema.parse([
      { id: 'new-first', index: 0, title: 'Inserted chapter' },
      ...episodes.map((episode) => ({ ...episode, index: episode.index + 1 })),
    ]);
    wire.setting.readScenePlanDocument.mockResolvedValueOnce(
      read(original, 2, [...intended].reverse()),
    );
    expect(
      await useAppStore
        .getState()
        .saveSceneGraphChapterInsertion(intended, graph('Retained structural edit')),
    ).toBe(false);
    expect(useAppStore.getState().sceneGraphSaveError).toBe('scene-graph-chapter-step-conflict');
    expect(useAppStore.getState().sceneGraphChapterDraft?.phase).toBe('structure-pending');
    expect(useAppStore.getState().sceneGraphDraft?.graph.nodes[0].title).toBe(
      'Retained structural edit',
    );
    expect(wire.setting.syncField).toHaveBeenCalledTimes(1);
    expect(wire.setting.commitSceneGraphStructure).not.toHaveBeenCalled();
  });
});
