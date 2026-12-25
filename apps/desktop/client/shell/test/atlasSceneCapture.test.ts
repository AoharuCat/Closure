import { expect, it, vi } from 'vitest';
// Pure external-authority contract fixture; this file opens no native database
// and makes no native publisher/source qualification claim.
vi.mock('@closure/storage-engine/db', () => ({ closeDb: vi.fn() }));
import {
  AtlasService,
  applyAtlasCommand,
  cloneJson,
  createEmptyAtlas,
  makeAtlasCommand,
  type AuthorityRef,
  type QualificationPort,
} from '@closure/shared-contracts/atlas';
import { projectAtlasStory } from '@closure/creative-domains/atlas/storyProjection';

const scope = {
  projectId: '12345',
  storyCut: { authority: 'external-fixture-time', id: '3' },
  includePlans: false,
  includeCandidates: false,
};
function fixture(changeAtLocation = false) {
  const source: AuthorityRef = { authority: 'external-fixture-source', id: 'chapter-span' };
  const initial = createEmptyAtlas(scope.projectId);
  initial.domains.d = {
    version: 0,
    domainId: 'd',
    title: 'Plane',
    dimension: 2,
    geometryKind: 'plane',
    ruleRefs: [],
    capabilities: { read: true, write: true, compute: ['route'], generate: [], render: [] },
  };
  initial.objects.a = {
    version: 0,
    objectId: 'a',
    kind: 'building',
    title: 'Authored a',
    locationId: 'location-a',
    domainId: 'd',
    sourceRefs: [],
    adoption: 'adopted',
    authored: true,
    properties: { destroyed: false },
  };
  initial.objects.b = {
    ...cloneJson(initial.objects.a),
    objectId: 'b',
    title: 'Authored b',
    locationId: 'location-b',
  };
  initial.objects.plan = { ...cloneJson(initial.objects.a), objectId: 'plan', adoption: 'plan' };
  initial.objects.candidate = {
    ...cloneJson(initial.objects.a),
    objectId: 'candidate',
    adoption: 'candidate',
  };
  initial.connections.path = {
    version: 0,
    connectionId: 'path',
    from: { objectId: 'a' },
    destination: { kind: 'object', objectId: 'b' },
    direction: 'forward',
    passageKind: 'path',
    condition: { kind: 'constant', value: 'false' },
    sourceRefs: [],
    adoption: 'adopted',
  };
  const authored = applyAtlasCommand(
    initial,
    {
      ...makeAtlasCommand(
        initial,
        {
          projectId: initial.projectId,
          operationId: 'destroy',
          actor: { id: 'fixture-author', kind: 'author' },
        },
        [],
        'story_change',
      ),
      eventRef: { authority: 'external-fixture-event', id: 'destroy' },
      qualificationRef: scope.storyCut,
      storyPatches: [
        {
          collection: 'objects',
          id: 'a',
          version: 0,
          fields: {},
          properties: { destroyed: { before: false, after: true } },
        },
        {
          collection: 'connections',
          id: 'path',
          version: 0,
          fields: {
            condition: {
              before: { kind: 'constant', value: 'false' },
              after: { kind: 'constant', value: 'true' },
            },
          },
        },
      ],
    },
    { check: () => [] },
  ).workspace;
  const sourceError = new Error('fixture-source-changed');
  let sourceCurrent = true,
    projections = 0;
  const assertCurrent = async () => {
    if (!sourceCurrent) throw sourceError;
  };
  const qualification: QualificationPort = {
    qualify: async () => ({ status: 'allowed', sourceVersions: [source], diagnostics: [] }),
    async projectStory(workspace, selected) {
      projections++;
      return projectAtlasStory(workspace, selected, {
        qualifyEvent: async () => ({
          status: 'apply',
          point: '3',
          sourceVersions: [source],
          diagnostics: [],
        }),
        charge() {},
        assertCurrent,
      });
    },
    async locationTitle(locationId) {
      if (changeAtLocation) sourceCurrent = false;
      return 'Current ' + locationId;
    },
    assertCurrent,
  };
  const service = new AtlasService(
    {
      read: async () => cloneJson(authored),
      transact: async () => {
        throw new Error('pure read-only fixture');
      },
    },
    qualification,
  );
  return { service, authored, source, sourceError, projections: () => projections };
}

it('atlas scene capture projects once for objects and passages and retains exact scope', async () => {
  const f = fixture();
  const scene = await f.service.describeScene(scope, { limit: 2 });
  expect(f.projections()).toBe(1);
  expect(scene.items.map((object) => object.objectId)).toEqual(['a', 'b']);
  expect(scene.items[0]).toMatchObject({
    objectId: 'a',
    title: 'Current location-a',
    properties: { destroyed: true },
  });
  expect(scene.passages).toHaveLength(1);
  expect(scene.passages[0]).toMatchObject({
    connectionId: 'path',
    condition: { kind: 'constant', value: 'true' },
  });
  expect(scene.evaluatedScope).toEqual(scope);
  expect(scene.mapRevision).toBe(f.authored.revision);
  expect(scene.sourceVersions).toContainEqual(f.source);
  expect(scene.usedRefs).toContainEqual(f.source);
  expect(f.authored.objects.a).toMatchObject({
    title: 'Authored a',
    properties: { destroyed: false },
  });
  expect(f.authored.connections.path.condition).toEqual({ kind: 'constant', value: 'false' });
  const again = await f.service.describeScene(scope, { limit: 2 });
  expect(f.projections()).toBe(2);
  expect(again.items).toEqual(scene.items);
  expect(again.passages).toEqual(scene.passages);
});

it('atlas scene capture refuses a source change at the final bookend', async () => {
  const f = fixture(true);
  await expect(f.service.describeScene(scope)).rejects.toBe(f.sourceError);
  expect(f.projections()).toBe(1);
});
