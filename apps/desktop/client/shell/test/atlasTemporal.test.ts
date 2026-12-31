import { describe, expect, it, vi } from 'vitest';
// This pure contract file never opens a database; keep the shared teardown from
// importing the unrelated native runtime after the assertions have completed.
vi.mock('@closure/storage-engine/db', () => ({ closeDb: vi.fn() }));
import {
  AtlasService,
  FiniteAtlasQueryAdapter,
  applyAtlasCommand,
  createEmptyAtlas,
  cloneJson,
  makeAtlasCommand,
  undoAtlasCommand,
  redoAtlasCommand,
  validateAtlasWorkspace,
  type AtlasWorkspace,
  type AtlasCommand,
  type HistoryEntry,
  type QualificationPort,
  type StoryPatch,
} from '@closure/shared-contracts/atlas';
import { projectAtlasStory } from '@closure/creative-domains/atlas/storyProjection';

const scope = { projectId: '12345', storyCut: { authority: 'fixture-time-boundary', id: '3' } };
const patch: StoryPatch = {
  collection: 'objects',
  id: 'castle',
  version: 0,
  fields: {},
  properties: { destroyed: { before: false, after: true } },
};
function workspace() {
  const w = createEmptyAtlas('12345');
  w.domains.d = {
    version: 0,
    domainId: 'd',
    title: 'ordinary',
    geometryKind: 'plane',
    dimension: 2,
    capabilities: { read: true, write: true, compute: ['route'], generate: [], render: [] },
    ruleRefs: [],
  };
  w.objects.castle = {
    version: 0,
    objectId: 'castle',
    title: 'Castle',
    domainId: 'd',
    kind: 'building',
    adoption: 'adopted',
    authored: true,
    sourceRefs: [],
    properties: { destroyed: false, colour: 'grey' },
  };
  return w;
}
function story(w: AtlasWorkspace, id = 'destroy', patches = [patch]): AtlasCommand {
  return {
    ...makeAtlasCommand(
      w,
      { projectId: w.projectId, operationId: id, actor: { id: 'author', kind: 'author' } },
      [],
      'story_change',
    ),
    storyPatches: cloneJson(patches),
    eventRef: { authority: 'external-fixture-event', id },
    qualificationRef: { authority: 'external-fixture-time', id },
  };
}
const policy = { check: () => [] };
const authority = (point = '3', status: 'apply' | 'before' | 'unknown' | 'stale' = 'apply') => ({
  qualifyEvent: async (_entry: HistoryEntry) => ({
    status,
    point,
    sourceVersions: [],
    diagnostics: [],
  }),
  charge() {},
  async assertCurrent() {},
});

describe('atlas temporal local projection', () => {
  it('records original target metadata without changing adopted design or receipt signatures', () => {
    const w = workspace(),
      result = applyAtlasCommand(w, story(w), policy);
    expect(result.receipt).toMatchObject({
      status: 'applied',
      revision: 1,
      changes: [{ collection: 'objects', id: 'castle', beforeVersion: 0, afterVersion: 0 }],
    });
    expect(result.workspace.objects.castle).toEqual(w.objects.castle);
    expect(result.workspace.history[0].storyPatches).toEqual([patch]);
    expect(validateAtlasWorkspace(result.workspace)).toEqual([]);
    expect(applyAtlasCommand(result.workspace, story(w), policy).receipt).toEqual(result.receipt);
  });
  it('preserves intent isolation and exact original version and field preconditions', () => {
    const w = workspace();
    expect(
      applyAtlasCommand(w, { ...story(w), storyPatches: [{ ...patch, version: 1 }] }, policy)
        .receipt.status,
    ).toBe('conflict');
    expect(
      applyAtlasCommand(
        w,
        {
          ...story(w),
          storyPatches: [{ ...patch, fields: { adoption: { before: 'adopted', after: 'plan' } } }],
        },
        policy,
      ).receipt.status,
    ).toBe('rejected');
    const overwrite = {
      ...story(w),
      storyPatches: undefined,
      deltas: [
        {
          op: 'put' as const,
          collection: 'objects' as const,
          id: 'castle',
          value: { ...w.objects.castle, title: 'Ruins' },
        },
      ],
      preconditions: [{ collection: 'objects' as const, id: 'castle', version: 0 }],
    };
    expect(
      applyAtlasCommand(w, overwrite, policy).receipt.diagnostics.some(
        (d) => d.code === 'intent-isolation',
      ),
    ).toBe(true);
  });
  it('projects onto the original target while preserving unrelated later authored fields', async () => {
    const w = applyAtlasCommand(workspace(), story(workspace()), policy).workspace;
    w.objects.castle.title = 'Author corrected name';
    w.objects.castle.version++;
    w.objects.castle.properties!.colour = 'blue';
    const read = await projectAtlasStory(w, scope, authority());
    expect(read.workspace.objects.castle).toMatchObject({
      objectId: 'castle',
      title: 'Author corrected name',
      version: 1,
      properties: { colour: 'blue', destroyed: true },
    });
    expect(w.objects.castle.properties!.destroyed).toBe(false);
  });
  it('withholds overlapping authored fields and unknown or stale event qualification', async () => {
    const w = applyAtlasCommand(workspace(), story(workspace()), policy).workspace;
    w.objects.castle.properties!.destroyed = 'author-unknown';
    expect(
      (await projectAtlasStory(w, scope, authority())).workspace.objects.castle,
    ).toBeUndefined();
    for (const status of ['unknown', 'stale'] as const)
      expect(
        (await projectAtlasStory(workspaceWithStory(), scope, authority('3', status))).workspace
          .objects.castle,
      ).toBeUndefined();
  });
  it('keeps future events and plans out of the adopted base', async () => {
    const w = workspaceWithStory();
    const future = await projectAtlasStory(w, scope, authority('3', 'before'));
    expect(future.workspace.objects.castle.properties!.destroyed).toBe(false);
    w.objects.escape = { ...w.objects.castle, objectId: 'escape', adoption: 'plan' };
    const port: QualificationPort = {
      qualify: async () => ({ status: 'allowed', sourceVersions: [], diagnostics: [] }),
    };
    const service = new AtlasService(
      {
        read: async () => w,
        transact: async () => {
          throw new Error('read-only fixture');
        },
      },
      port,
    );
    expect(
      (await service.read('objects', { projectId: w.projectId })).items.map((o) => o.objectId),
    ).toEqual(['castle']);
  });
  it('uses BigInt event order and withholds simultaneous competing field changes', async () => {
    const w = workspaceWithStory();
    const second = story(w, 'second', [
      { ...patch, properties: { destroyed: { before: true, after: 'rebuilt' } } },
    ]);
    // External history fixture isolates projection ordering; it is not native proof.
    w.history.push({
      ...w.history[0],
      operationId: 'second',
      historyId: 'second',
      revision: 2,
      storyPatches: second.storyPatches,
    });
    w.revision = 2;
    const read = await projectAtlasStory(w, scope, {
      ...authority(),
      qualifyEvent: async (entry) => ({
        status: 'apply',
        point: entry.operationId === 'destroy' ? '9007199254740993' : '9007199254740994',
        sourceVersions: [],
        diagnostics: [],
      }),
    });
    expect(read.workspace.objects.castle.properties!.destroyed).toBe('rebuilt');
    expect(
      (await projectAtlasStory(w, scope, authority())).workspace.objects.castle,
    ).toBeUndefined();
  });
  it('undoes and redoes a story overlay without mutating the design', async () => {
    const w = workspaceWithStory(),
      id = {
        projectId: w.projectId,
        actor: { id: 'author', kind: 'author' as const },
        baseRevision: w.revision,
        operationId: 'undo',
      };
    const undone = undoAtlasCommand(w, 'destroy', id, policy);
    expect(undone.receipt.status).toBe('applied');
    expect(
      (await projectAtlasStory(undone.workspace, scope, authority())).workspace.objects.castle
        .properties!.destroyed,
    ).toBe(false);
    const redone = redoAtlasCommand(
      undone.workspace,
      'destroy',
      { ...id, operationId: 'redo', baseRevision: undone.workspace.revision },
      policy,
    );
    expect(redone.receipt.status).toBe('applied');
    expect(
      (await projectAtlasStory(redone.workspace, scope, authority())).workspace.objects.castle
        .properties!.destroyed,
    ).toBe(true);
  });
  it('preserves evaluated scope and projects before page scene route and geometry checks', async () => {
    const w = workspaceWithStory(),
      evaluated = { ...scope, includePlans: false, includeCandidates: false };
    let bookends = 0;
    const port: QualificationPort = {
      qualify: async () => ({ status: 'allowed', sourceVersions: [], diagnostics: [] }),
      projectStory: (workspace, scope) =>
        projectAtlasStory(workspace, scope, {
          ...authority(),
          async assertCurrent() {
            bookends++;
          },
        }),
    };
    const service = new AtlasService(
      {
        read: async () => w,
        transact: async () => {
          throw new Error('read-only fixture');
        },
      },
      port,
      undefined,
      new FiniteAtlasQueryAdapter(),
    );
    const page = await service.read('objects', evaluated),
      scene = await service.describeScene(evaluated);
    expect(page.items[0].properties!.destroyed).toBe(true);
    expect(scene.items[0].properties!.destroyed).toBe(true);
    expect(page.evaluatedScope).toEqual(evaluated);
    expect(scene.evaluatedScope).toEqual(evaluated);
    const route = await service.query('route', evaluated, {
      fromObjectId: 'castle',
      toObjectId: 'castle',
      metric: 'hops',
    });
    expect(route).toMatchObject({ evaluatedScope: evaluated, revision: w.revision });
    expect(route).not.toMatchObject({ status: 'unsupported' });
    const check = await service.query('check', evaluated, {
      kind: 'object-geometry',
      baseRevision: w.revision,
      changes: [
        { objectId: 'castle', baseVersion: 0, geometry: { type: 'point', point: { x: 0, y: 0 } } },
      ],
    });
    expect(check).toMatchObject({
      evaluatedScope: evaluated,
      revision: w.revision,
      structural: { geometryStatus: 'satisfied' },
    });
    expect(bookends).toBeGreaterThan(4);
  });
  it('refuses historical computation without the matching internal projected capture', () => {
    const adapter = new FiniteAtlasQueryAdapter();
    expect(
      adapter.validateRequest('route', scope, {
        fromObjectId: 'castle',
        toObjectId: 'castle',
        metric: 'hops',
      })?.status,
    ).toBe('unsupported');
  });
});
function workspaceWithStory() {
  const w = workspace();
  return applyAtlasCommand(w, story(w), policy).workspace;
}
