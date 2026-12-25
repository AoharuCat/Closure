import { mkdirSync, mkdtempSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { makeAtlasCommand, type AuthorityRef } from '@closure/shared-contracts/atlas';
import type { SourceRef } from '@closure/shared-contracts/contracts/source-lifecycle';
import { domain, fixture } from './atlasNative.fixture';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import * as chapters from '../main/db/chapterChunkIndexer';
import * as sources from '../main/fs/sourceObserver';
import { atlasSourceRef } from '../main/atlas/qualification';
import {
  resolveAtlasAuthorSourceNavigation,
  type AtlasSourceNavigationRequest,
} from '../main/atlas/sourceNavigation';

const signal = () => new AbortController().signal;
const request = (patch: Partial<AtlasSourceNavigationRequest> = {}) => ({
  mapRevision: 1,
  collection: 'objects',
  entityId: 'room',
  entityVersion: 0,
  sourceIndex: 0,
  ...patch,
});
function observed(
  projectPath: string,
  ref: Parameters<typeof sources.observeSourceLive>[1],
): SourceRef {
  const read = sources.observeSourceLive(projectPath, ref);
  if (!read.ok) throw new Error(`Actual source observation failed: ${read.message}`);
  return read.observation.ref;
}

async function seeded(
  extraSource?: (f: Awaited<ReturnType<typeof fixture>>, ref: SourceRef) => AuthorityRef,
) {
  const f = await fixture();
  f.document.novel = {
    chapters: ['ch-a', 'ch-b'].map((id, i) => ({
      id,
      title: `Chapter ${i}`,
      sort_order: i,
      sections: [{ id: `section-${i}`, sort_order: 0, content_file: `chapters/${id}.md` }],
    })),
  };
  saveProject(f.root, f.document);
  mkdirSync(path.join(f.root, 'chapters'), { recursive: true });
  writeFileSync(path.join(f.root, 'chapters/ch-a.md'), '\ufeffActual chapter A\r\n');
  writeFileSync(path.join(f.root, 'chapters/ch-b.md'), 'Actual chapter B\n');
  const work = {
    namespace: 'project' as const,
    registryId: f.projectId,
    workId: f.document.meta.id,
  };
  const a = observed(f.root, { work, domain: 'chapter-file', sourceId: 'ch-a' });
  const b = observed(f.root, { work, domain: 'chapter-file', sourceId: 'ch-b' });
  const base = await f.host.read();
  const command = makeAtlasCommand(
    base,
    {
      projectId: f.projectId,
      operationId: 'author-source-fixture',
      actor: { id: f.authorId, kind: 'author' },
    },
    [
      { op: 'put', collection: 'domains', id: 'world', value: domain() },
      {
        op: 'put',
        collection: 'objects',
        id: 'room',
        value: {
          objectId: 'room',
          version: 0,
          kind: 'room',
          title: 'Misleading chapters/unrelated.md',
          domainId: 'world',
          adoption: 'adopted',
          geometry: { type: 'point', point: { x: 0, y: 0 } },
          sourceRefs: [atlasSourceRef(a), atlasSourceRef(b)],
        },
      },
      {
        op: 'put',
        collection: 'objects',
        id: 'other',
        value: {
          objectId: 'other',
          version: 0,
          kind: 'room',
          title: 'Other',
          domainId: 'world',
          adoption: 'adopted',
          geometry: { type: 'point', point: { x: 1, y: 0 } },
          sourceRefs: extraSource ? [extraSource(f, a)] : [],
        },
      },
      {
        op: 'put',
        collection: 'connections',
        id: 'passage',
        value: {
          connectionId: 'passage',
          version: 0,
          from: { objectId: 'room' },
          destination: { kind: 'object', objectId: 'other' },
          direction: 'bidirectional',
          passageKind: 'door',
          adoption: 'adopted',
          sourceRefs: [atlasSourceRef(b)],
        },
      },
      {
        op: 'put',
        collection: 'bindings',
        id: 'chapter-binding',
        value: {
          bindingId: 'chapter-binding',
          version: 0,
          objectId: 'room',
          targetKind: 'source',
          target: atlasSourceRef(a),
          relationKind: 'authored-source',
        },
      },
    ],
  );
  // Genuine author setup: actual original, native decision, FS effect and receipt.
  // This does not expose the manual command API to an AI consumer.
  expect(await f.host.execute({ kind: 'edit', command })).toMatchObject({
    status: 'settled',
    delivery: { receipt: { status: 'applied', revision: 1 } },
  });
  expect(f.providerCalls).toBe(0);
  return Object.assign(f, { a, b });
}

test('resolves the exact current object source slot to the checked whole chapter without inferring a path from its title', async () => {
  const f = await seeded();
  const result = await resolveAtlasAuthorSourceNavigation(f.host, request({ sourceIndex: 1 }), {
    signal: signal(),
  });
  expect(result).toEqual({
    status: 'ready',
    target: {
      kind: 'chapter',
      projectId: f.projectId,
      chapterId: 'ch-b',
      source: f.b,
      filePath: realpathSync(path.join(f.root, 'chapters/ch-b.md')),
      content: 'Actual chapter B\n',
    },
  });
  expect(f.providerCalls).toBe(0);
});

test('uses actual connection sourceRefs and binding target slot zero with the existing chapter navigation DTO', async () => {
  const f = await seeded();
  expect(
    await resolveAtlasAuthorSourceNavigation(
      f.host,
      request({ collection: 'connections', entityId: 'passage' }),
      { signal: signal() },
    ),
  ).toEqual({
    status: 'ready',
    target: {
      kind: 'chapter',
      projectId: f.projectId,
      chapterId: 'ch-b',
      source: f.b,
      filePath: realpathSync(path.join(f.root, 'chapters/ch-b.md')),
      content: 'Actual chapter B\n',
    },
  });
  expect(
    await resolveAtlasAuthorSourceNavigation(
      f.host,
      request({ collection: 'bindings', entityId: 'chapter-binding' }),
      { signal: signal() },
    ),
  ).toEqual({
    status: 'ready',
    target: {
      kind: 'chapter',
      projectId: f.projectId,
      chapterId: 'ch-a',
      source: f.a,
      filePath: realpathSync(path.join(f.root, 'chapters/ch-a.md')),
      content: 'Actual chapter A\n',
    },
  });
});

test('selects only binding target zero when a real native binding retains extra sourceRefs pointing to another chapter', async () => {
  const f = await seeded(),
    base = await f.host.read(),
    binding = base.bindings['chapter-binding'];
  if (!binding) throw new Error('Actual seeded binding is required');
  // The actual workspace and history validators preserve this valid extra array.
  // Its decoy chapter must not select a binding source.
  const arrayExtra = { ...binding, sourceRefs: [atlasSourceRef(f.b)] };
  const command = makeAtlasCommand(
    base,
    {
      projectId: f.projectId,
      operationId: 'author-binding-extra-fields',
      actor: { id: f.authorId, kind: 'author' },
    },
    [{ op: 'put', collection: 'bindings', id: 'chapter-binding', value: arrayExtra }],
  );
  const delivery = await f.host.execute({ kind: 'edit', command });
  expect(delivery, JSON.stringify(delivery)).toMatchObject({
    status: 'settled',
    delivery: { receipt: { status: 'applied', revision: 2 } },
  });
  const actual = await f.host.openAuthoredRead();
  expect(actual.workspace.bindings['chapter-binding']).toMatchObject({
    target: atlasSourceRef(f.a),
    sourceRefs: [atlasSourceRef(f.b)],
    version: 1,
  });
  await actual.assertCurrent();
  expect(
    await resolveAtlasAuthorSourceNavigation(
      f.host,
      request({
        mapRevision: 2,
        collection: 'bindings',
        entityId: 'chapter-binding',
        entityVersion: 1,
        sourceIndex: 0,
      }),
      { signal: signal() },
    ),
  ).toEqual({
    status: 'ready',
    target: {
      kind: 'chapter',
      projectId: f.projectId,
      chapterId: 'ch-a',
      source: f.a,
      filePath: realpathSync(path.join(f.root, 'chapters/ch-a.md')),
      content: 'Actual chapter A\n',
    },
  });
});

test('rejects extra authority fields invalid selectors and nonzero binding slots before opening a native read and preserves abort', async () => {
  const f = await fixture(),
    opened = vi.spyOn(f.host, 'openAuthoredRead');
  for (const input of [
    { ...request(), collection: 'bindings', sourceIndex: 1 },
    request({ sourceIndex: -1 }),
    request({ entityId: '__proto__' }),
    request({ entityVersion: 0.5 }),
    { ...request(), filePath: 'chapters/ch-a.md' },
    { ...request(), source: {} },
    { ...request(), context: { pov: 'author' } },
    { ...request(), collection: 'domains' },
  ]) {
    expect(await resolveAtlasAuthorSourceNavigation(f.host, input, { signal: signal() })).toEqual({
      status: 'unavailable',
      reason: 'invalid-request',
    });
  }
  const abort = new AbortController();
  abort.abort(new Error('navigation-cancelled'));
  await expect(
    resolveAtlasAuthorSourceNavigation(f.host, request(), { signal: abort.signal }),
  ).rejects.toThrow('navigation-cancelled');
  expect(opened).not.toHaveBeenCalled();
});

test('refuses stale map and entity versions missing entities and absent exact source slots', async () => {
  const f = await seeded();
  for (const [input, reason] of [
    [request({ mapRevision: 0 }), 'map-revision-changed'],
    [request({ entityVersion: 1 }), 'entity-version-changed'],
    [request({ entityId: 'missing' }), 'entity-missing'],
    [request({ sourceIndex: 2 }), 'source-missing'],
    [request({ entityId: 'other' }), 'source-missing'],
  ] as const) {
    expect(await resolveAtlasAuthorSourceNavigation(f.host, input, { signal: signal() })).toEqual({
      status: 'unavailable',
      reason,
    });
  }
});

test('rejects a stored wrapper whose outer identity disagrees with its actual SourceRef payload', async () => {
  // Deliberately invalid persisted claim, not a synthetic positive source witness.
  const f = await seeded((_f, ref) => ({ ...atlasSourceRef(ref), id: 'chapter-file:unrelated' }));
  expect(
    await resolveAtlasAuthorSourceNavigation(f.host, request({ entityId: 'other' }), {
      signal: signal(),
    }),
  ).toEqual({ status: 'unavailable', reason: 'invalid-source-ref' });
});

test('returns typed unavailable for an actual unsupported project-document source without guessing a chapter', async () => {
  const f = await seeded((f) =>
    atlasSourceRef(
      observed(f.root, {
        work: { namespace: 'project', registryId: f.projectId, workId: f.document.meta.id },
        domain: 'project-document',
        sourceId: 'project.yaml',
      }),
    ),
  );
  expect(
    await resolveAtlasAuthorSourceNavigation(f.host, request({ entityId: 'other' }), {
      signal: signal(),
    }),
  ).toEqual({ status: 'unavailable', reason: 'unsupported-domain' });
});

test('refuses unsupported stored authorities and unversioned chapter pointers without manufacturing a current qualification', async () => {
  const f = await seeded((_f, ref) => ({
    ...atlasSourceRef(ref),
    authority: 'unsupported-source-owner',
  }));
  expect(
    await resolveAtlasAuthorSourceNavigation(f.host, request({ entityId: 'other' }), {
      signal: signal(),
    }),
  ).toEqual({ status: 'unavailable', reason: 'unsupported-authority' });
  // Persist an explicitly unqualified pointer via a real author mutation. It is
  // negative input, never presented as an observed current SourceRef.
  const { clock: _clock, revision: _revision, contentHash: _contentHash, ...pointer } = f.a;
  const base = await f.host.read(),
    old = base.objects.other!;
  const command = makeAtlasCommand(
    base,
    {
      projectId: f.projectId,
      operationId: 'author-unqualified-pointer',
      actor: { id: f.authorId, kind: 'author' },
    },
    [
      {
        op: 'put',
        collection: 'objects',
        id: 'other',
        value: { ...old, sourceRefs: [atlasSourceRef(pointer)] },
      },
    ],
  );
  expect(await f.host.execute({ kind: 'edit', command })).toMatchObject({
    status: 'settled',
    delivery: { receipt: { status: 'applied', revision: 2 } },
  });
  expect(
    await resolveAtlasAuthorSourceNavigation(
      f.host,
      request({ mapRevision: 2, entityId: 'other', entityVersion: 1 }),
      { signal: signal() },
    ),
  ).toEqual({
    status: 'unavailable',
    reason: 'source-unverified',
    detail: 'no-qualified-observation',
  });
});

test('refuses a genuine SourceRef observed from a different registered work', async () => {
  const f = await seeded((f) => {
    const otherPath = mkdtempSync(path.join(f.root, 'other-work-')),
      document = createEmptyProjectDocument('Other work', 'novel');
    saveProject(otherPath, document);
    const { projectId } = ensureProject({
      name: document.meta.name,
      type: 'novel',
      path: otherPath,
      localFingerprint: otherPath,
    });
    document.meta.project_id = projectId;
    saveProject(otherPath, document);
    return atlasSourceRef(
      observed(otherPath, {
        work: { namespace: 'project', registryId: projectId, workId: document.meta.id },
        domain: 'project-document',
        sourceId: 'project.yaml',
      }),
    );
  });
  expect(
    await resolveAtlasAuthorSourceNavigation(f.host, request({ entityId: 'other' }), {
      signal: signal(),
    }),
  ).toEqual({ status: 'unavailable', reason: 'work-mismatch' });
});

test('refuses changed and deleted actual chapter sources instead of returning unrelated or cached text', async () => {
  const f = await seeded();
  writeFileSync(path.join(f.root, 'chapters/ch-a.md'), 'Changed chapter A\n');
  expect(await resolveAtlasAuthorSourceNavigation(f.host, request(), { signal: signal() })).toEqual(
    { status: 'unavailable', reason: 'source-stale', detail: 'source-changed' },
  );
  unlinkSync(path.join(f.root, 'chapters/ch-b.md'));
  expect(
    await resolveAtlasAuthorSourceNavigation(f.host, request({ sourceIndex: 1 }), {
      signal: signal(),
    }),
  ).toMatchObject({ status: 'unavailable', reason: 'source-unavailable' });
});

test('keeps the real source qualification fence after the actual FD delivery when chapter bytes change during navigation', async () => {
  const f = await seeded(),
    qualify = sources.qualifySource,
    checked = chapters.readChapterSourceChecked;
  vi.spyOn(sources, 'qualifySource').mockImplementationOnce(async (input) => {
    const actual = await qualify(input);
    expect(actual.status).toBe('current');
    // Fault injection delegates both genuine reads and changes the real file only
    // after the delivery FD has observed its bytes. No qualification is fabricated.
    vi.spyOn(chapters, 'readChapterSourceChecked').mockImplementationOnce((...args) => {
      const value = checked(...args);
      writeFileSync(path.join(f.root, 'chapters/ch-a.md'), 'Changed after FD read\n');
      return value;
    });
    return actual;
  });
  expect(await resolveAtlasAuthorSourceNavigation(f.host, request(), { signal: signal() })).toEqual(
    { status: 'unavailable', reason: 'source-changed' },
  );
});

test('revalidates the real authored original after an actual native map mutation during source qualification', async () => {
  const f = await seeded(),
    qualify = sources.qualifySource;
  vi.spyOn(sources, 'qualifySource').mockImplementationOnce(async (input) => {
    const actual = await qualify(input);
    expect(actual.status).toBe('current');
    expect(
      await f.host.execute({
        kind: 'edit',
        command: f.command('author-change-during-navigation', 1, 'Changed world', 0),
      }),
    ).toMatchObject({
      status: 'settled',
      delivery: { receipt: { status: 'applied', revision: 2 } },
    });
    return actual;
  });
  expect(await resolveAtlasAuthorSourceNavigation(f.host, request(), { signal: signal() })).toEqual(
    { status: 'unavailable', reason: 'author-read-unavailable', detail: 'authored-read-changed' },
  );
});
