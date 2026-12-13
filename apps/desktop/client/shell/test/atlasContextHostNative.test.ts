import { expect, it } from 'vitest';
import { publishedOriginal, mapInput, seed } from './atlasContextHost.fixture';
import { createAtlasContextHost } from '../main/atlas/contextHost';
import { parseAtlasBindingTarget, readAtlasBindingCatalog } from '../main/atlas/bindingTargets';
it('atlas normal Main entry has no default scope and reads genuine no-outline authored bindings without a question', async () => {
  const f = await publishedOriginal(false, false, true),
    installation = await f.installAtlas();
  const firstRequest = new AbortController(),
    workspace = mapInput(f.projectId);
  let signal = firstRequest.signal;
  workspace.objects.annex = { ...workspace.objects.castle, objectId: 'annex', sourceRefs: [] };
  delete workspace.objects.annex.locationId;
  seed(f.projectPath, workspace);
  const read = await installation.openAuthoredRead();
  const catalog = await readAtlasBindingCatalog(read, signal);
  const location = catalog.items.find(
    (item) => item.kind === 'location' && item.id === 'canonical-castle',
  )!;
  expect(location).toBeDefined();
  workspace.objects.castle.sourceRefs = [location.ref];
  workspace.objects.castle.version++;
  workspace.revision++;
  workspace.objects.annex = { ...workspace.objects.castle, objectId: 'annex', sourceRefs: [] };
  delete workspace.objects.annex.locationId;
  seed(f.projectPath, workspace);
  const host = createAtlasContextHost({
    installation,
    readAcceptedPublication: f.host.readAtlasSourceUpdatePublication,
  });
  const initial = await host.options({}, { signal });
  expect(initial.selectedHorizonId).toBeUndefined();
  expect(initial.times).toEqual([]);
  expect(initial.viewpoints).toEqual([]);
  expect(initial.horizons).toHaveLength(1);
  expect(initial.horizons[0].kind).toBe('whole-book-author-plan');
  const choices = await host.options({ horizonId: initial.horizons[0].id }, { signal });
  expect(choices.times).toHaveLength(1);
  expect(choices.times[0].kind).toBe('unknown');
  expect(choices.viewpoints.map((value) => value.kind)).toEqual(['author']);
  const request = {
    optionsRevision: choices.optionsRevision,
    horizonId: choices.selectedHorizonId!,
    timeId: choices.times[0].id,
    viewpointId: choices.viewpoints[0].id,
    includePlans: false,
    includeCandidates: false,
  };
  const selected = await host.select(request, { signal });
  expect(selected.scope).toMatchObject({ includePlans: false, includeCandidates: false });
  const objects = await selected.read('objects');
  expect(objects.items.map((value) => value.objectId)).toEqual(['annex', 'castle']);
  const page1 = await selected.read('objects', { limit: 1 });
  expect(page1.nextCursor).toBeTypeOf('string');
  firstRequest.abort();
  signal = new AbortController().signal;
  await expect(selected.read('objects')).rejects.toThrow();
  const reopened = await selected.reopen({ signal });
  expect(reopened.contextRevision).toBe(selected.contextRevision);
  expect(reopened.scope).toEqual(selected.scope);
  const page2 = await reopened.read('objects', { limit: 1, cursor: page1.nextCursor });
  expect([...page1.items, ...page2.items].map((value) => value.objectId)).toEqual([
    'annex',
    'castle',
  ]);
  expect(objects.evaluatedScope).toEqual(selected.scope);
  const scene = await (await selected.reopen({ signal })).sceneReadback();
  expect(scene.scene.items.find((value) => value.objectId === 'castle')).toMatchObject({
    objectId: 'castle',
    locationId: 'canonical-castle',
    title: 'Current canonical castle',
  });
  expect(scene.beliefFields).toEqual([]);
  await expect(selected.read('objects', { raw: true })).rejects.toThrow(
    'atlas-qualified-raw-forbidden',
  );
  await expect(host.select({ ...request, timeId: 'invented-clock' }, { signal })).rejects.toThrow(
    'atlas-context-selected-member-stale',
  );
  expect(f.providerCalls()).toBe(0);
  workspace.objects.castle.sourceRefs[0] = {
    ...location.ref,
    id: 'location:missing',
    payload: {
      kind: 'location',
      id: 'missing',
      source: parseAtlasBindingTarget(location.ref)!.source,
    },
  };
  workspace.revision++;
  workspace.objects.annex = { ...workspace.objects.castle, objectId: 'annex', sourceRefs: [] };
  delete workspace.objects.annex.locationId;
  seed(f.projectPath, workspace);
  await expect(selected.assertCurrent()).rejects.toThrow();
  await expect(selected.reopen({ signal })).rejects.toThrow('authored-read-changed');
  const changed = await host.options({}, { signal });
  const changedOptions = await host.options({ horizonId: changed.horizons[0].id }, { signal });
  const changedCut = await host.select(
    {
      optionsRevision: changedOptions.optionsRevision,
      horizonId: changedOptions.selectedHorizonId!,
      timeId: changedOptions.times[0].id,
      viewpointId: changedOptions.viewpoints[0].id,
    },
    { signal },
  );
  const qualified = await changedCut.read('objects');
  expect(qualified.items.map((value) => value.objectId)).toEqual(['annex']);
  expect(qualified.completeness).toBe('incomplete');
}, 90_000);
