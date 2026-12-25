import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
vi.mock('@closure/storage-engine/db', () => ({ closeDb: vi.fn() }));
import type { BrowserOwner } from '@closure/shared-contracts/contracts/browser-research';
import {
  BrowserSnapshotStore,
  type SnapshotDraft,
  type BrowserSnapshotRegistration,
} from '@closure/media-research/research/browser/snapshotStore';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
let owner: BrowserOwner;
beforeEach(async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'closure-browser-evidence-'));
  allowPath(directory);
  owner = { projectId: 'proj1', parentId: 'dialogue1', projectDir: directory };
});
afterEach(async () => {
  revokePath(owner.projectDir);
  await rm(owner.projectDir, { recursive: true, force: true });
});
function png() {
  const bytes = Buffer.alloc(24);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(bytes);
  bytes.writeUInt32BE(1280, 16);
  bytes.writeUInt32BE(800, 20);
  return bytes;
}
function draft(id: string): SnapshotDraft {
  return {
    kind: 'web-snapshot',
    schemaVersion: 1,
    projectId: owner.projectId,
    parentId: owner.parentId,
    sessionId: 'session1',
    observationId: id,
    pageId: 'page1',
    frameId: 'frame1',
    url: 'https://public.example/',
    pageUrl: 'https://public.example/',
    capturedAt: new Date().toISOString(),
    viewport: { width: 1280, height: 800, deviceScaleFactor: 1 },
    scroll: { x: 0, y: 0 },
    elements: [],
    frames: [],
    limitations: [],
    networkIssues: [],
  };
}

it('same-URL observations keep independent immutable evidence and real registry-returned identities', async () => {
  const registry = vi.fn(async (input: BrowserSnapshotRegistration) => {
    expect((await readFile(path.join(owner.projectDir, input.evidence.path))).length).toBe(
      input.evidence.bytes,
    );
    return { materialId: `registered:${input.revisionId}`, sourceId: `source:${input.revisionId}` };
  });
  const store = new BrowserSnapshotStore({ registerSnapshot: registry });
  const first = await store.save(
    owner,
    draft('one'),
    png(),
    'before',
    { hiddenStructureHints: ['not visible'] },
    new AbortController().signal,
  );
  const second = await store.save(
    owner,
    draft('two'),
    png(),
    'after',
    {},
    new AbortController().signal,
  );
  expect(first.url).toBe(second.url);
  expect(first.revisionId).not.toBe(second.revisionId);
  expect(first.materialId).toBe(`registered:${first.revisionId}`);
  expect(first.derivedTextHash).not.toBe(second.derivedTextHash);
  expect(await store.read(owner, first.manifest)).toEqual(first);
  expect(await store.read(owner, second.manifest)).toEqual(second);
  await expect(store.read({ ...owner, parentId: 'other' }, first.manifest)).rejects.toThrow(
    'owner-mismatch',
  );
  await writeFile(path.join(owner.projectDir, first.screenshots[0].path), 'changed');
  await expect(store.read(owner, first.manifest)).rejects.toThrow('missing-or-changed');
});

it('registry failure and cancelled capture never publish a successful revision', async () => {
  const store = new BrowserSnapshotStore({
    registerSnapshot: async () => {
      throw new Error('registry unavailable');
    },
  });
  await expect(
    store.save(owner, draft('one'), png(), 'text', {}, new AbortController().signal),
  ).rejects.toThrow('registry unavailable');
  const controller = new AbortController();
  controller.abort();
  await expect(
    store.save(owner, draft('two'), png(), 'text', {}, controller.signal),
  ).rejects.toThrow();
});

it('retains both publication and compensation failures after a successful registration', async () => {
  const controller = new AbortController(),
    original = new Error('publication cancelled'),
    compensation = new Error('registry unavailable');
  const registered = { materialId: 'material', sourceId: 'source' };
  const failSnapshot = vi.fn(
    async (
      _input: BrowserSnapshotRegistration,
      _registered: { materialId: string; sourceId: string },
      _error: unknown,
    ) => {
      throw compensation;
    },
  );
  const store = new BrowserSnapshotStore({
    registerSnapshot: async () => {
      controller.abort(original);
      return registered;
    },
    failSnapshot,
  });
  const failure = await store
    .save(owner, draft('failed'), png(), 'preserved', {}, controller.signal)
    .catch((error) => error);
  expect(failure).toBeInstanceOf(AggregateError);
  expect(failure.errors).toEqual([original, compensation]);
  expect(failSnapshot).toHaveBeenCalledWith(
    expect.objectContaining({ owner, derivedTextHash: expect.any(String) }),
    registered,
    original,
  );
  const input = failSnapshot.mock.calls[0][0];
  expect(await readFile(path.join(owner.projectDir, input.renderedText.path), 'utf8')).toBe(
    'preserved',
  );
});
