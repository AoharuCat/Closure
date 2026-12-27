import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { saveProject } from '../main/sync';
import { createEmptyAtlas, serializeAtlasDocument } from '@closure/shared-contracts/atlas';
import { buildNativeReadContext, nativeReadContextSchema } from '@closure/shared-contracts';
import { AtlasProjectStorage } from '@closure/creative-domains/atlas/projectStorage';
import { fixture } from './atlasNative.fixture';
import { withProjectLock, isProjectLockHeld } from '@closure/storage-engine/fs/projectWriteLock';
import * as watcher from '../main/fs/projectWatcher';
import { assertSafePath, assertWithinProject } from '@closure/shell-core/core/pathGuard';
import { captureAuthorizedNativeProject } from '../main/core/nativeProjectAuthority';
import { nativeSourceHash } from '../main/runtime/piDurable/nativeOperationTool';
import { DEFAULT_SINGLE_INSTANCE_LEASE_MS } from '@closure/pi-runtime-host/runtime/piDurable/ownerFence';
import { withNativeReadonlySnapshot } from '@closure/pi-runtime-host/runtime/piDurable/nativeReadonlySnapshot';
import { ensureDialogueHost } from '../main/runtime/piDurable/dialogueHostRegistry';

it('native read -> author save -> confirmed receipt -> fresh runtime reopen -> selective undo and redo use zero model attempts', async () => {
  const f = await fixture();
  expect((await f.host.read()).revision).toBe(0);
  expect(existsSync(path.dirname(f.atlasPath))).toBe(false);
  const result = await f.host.execute({ kind: 'edit', command: f.command() });
  expect(result).toMatchObject({
    status: 'settled',
    delivery: { receipt: { status: 'applied', revision: 1 } },
  });
  const bytes = f.bytes();
  expect(await f.runtime.adapter.all('SELECT * FROM closure_pi_attempts')).toEqual([]);
  expect(f.providerCalls).toBe(0);
  expect(
    await f.runtime.adapter.all(
      'SELECT decision FROM closure_pi_decisions WHERE tool_id=?',
      'atlas_author_command',
    ),
  ).toEqual([{ decision: 'approved' }]);
  expect(
    await f.runtime.adapter.all(
      'SELECT status FROM closure_pi_occurrences WHERE origin=?',
      'closure.atlas-action',
    ),
  ).toEqual([{ status: 'confirmed' }]);
  await f.cold();
  expect(f.bytes()).toBe(bytes);
  expect((await f.host.read()).domains.world.title).toBe('常规世界');
  expect(await f.host.reconcile('create')).toMatchObject({
    status: 'settled',
    delivery: { receipt: { status: 'applied' } },
  });
  const undone = await f.host.execute({
    kind: 'undo',
    targetOperationId: 'create',
    identity: {
      operationId: 'undo-create',
      projectId: f.projectId,
      baseRevision: 1,
      actor: { id: f.authorId, kind: 'author' },
    },
  });
  expect(undone).toMatchObject({
    status: 'settled',
    delivery: { receipt: { status: 'applied', revision: 2 } },
  });
  expect((await f.host.read()).domains).toEqual({});
  const redo = {
    kind: 'redo' as const,
    targetOperationId: 'create',
    identity: {
      operationId: 'redo-create',
      projectId: f.projectId,
      baseRevision: 2,
      actor: { id: f.authorId, kind: 'author' as const },
    },
  };
  expect(await f.host.execute(redo)).toMatchObject({
    status: 'settled',
    delivery: { receipt: { status: 'applied', revision: 3 } },
  });
  const redoneBytes = f.bytes();
  await f.cold();
  expect(await f.host.execute(redo)).toMatchObject({
    status: 'settled',
    delivery: { receipt: { status: 'applied', revision: 3 } },
  });
  expect(f.bytes()).toBe(redoneBytes);
  expect((await f.host.read()).domains.world.title).toBe('常规世界');
  await expect(f.host.execute({ ...redo, targetOperationId: 'other' })).rejects.toThrow(
    'operation-id-conflict',
  );
  expect(f.bytes()).toBe(redoneBytes);
  expect(await f.runtime.adapter.all('SELECT * FROM closure_pi_attempts')).toEqual([]);
  expect(f.providerCalls).toBe(0);
});
it('exact replay preserves bytes and conflicting reuse of operationId refuses without another effect', async () => {
  const f = await fixture(),
    request = { kind: 'edit' as const, command: f.command() };
  const first = await f.host.execute(request),
    bytes = f.bytes();
  expect(await f.host.execute(request)).toEqual(first);
  await expect(
    f.host.execute({ kind: 'edit', command: f.command('create', 0, 'different') }),
  ).rejects.toThrow('operation-id-conflict');
  expect(f.bytes()).toBe(bytes);
  expect(
    await f.runtime.adapter.all(
      'SELECT status FROM closure_pi_occurrences WHERE origin=?',
      'closure.atlas-action',
    ),
  ).toHaveLength(1);
});
it('stale baseRevision returns an actual failed-no-effect native receipt and preserves the entire file', async () => {
  const f = await fixture();
  await f.host.execute({ kind: 'edit', command: f.command() });
  const bytes = f.bytes();
  expect(
    await f.host.execute({ kind: 'edit', command: f.command('stale', 0, 'wrong', 1) }),
  ).toMatchObject({ status: 'settled', delivery: { receipt: { status: 'conflict' } } });
  expect(f.bytes()).toBe(bytes);
});
it('pre-cancelled manual command creates no Atlas file or native effect', async () => {
  const f = await fixture(),
    abort = new AbortController();
  abort.abort();
  await expect(
    f.host.execute({ kind: 'edit', command: f.command() }, { signal: abort.signal }),
  ).rejects.toThrow();
  expect(existsSync(f.atlasPath)).toBe(false);
  expect(
    await f.runtime.adapter.all(
      'SELECT * FROM closure_pi_occurrences WHERE origin=?',
      'closure.atlas-action',
    ),
  ).toEqual([]);
});
it('cancellation after native intent but before replacement preserves bytes and reports cancelled', async () => {
  const abort = new AbortController();
  const fault: { atlasPath?: string } = {};
  const actual = watcher.registerSelfWrite;
  vi.spyOn(watcher, 'registerSelfWrite').mockImplementation((target) => {
    actual(target);
    if (target === fault.atlasPath) abort.abort();
  });
  const f = await fixture();
  fault.atlasPath = f.atlasPath;
  const result = await f.host.execute(
    { kind: 'edit', command: f.command() },
    { signal: abort.signal },
  );
  expect(result).toMatchObject({
    status: 'settled',
    delivery: { receipt: { status: 'cancelled' } },
  });
  expect(existsSync(f.atlasPath)).toBe(false);
});
it('revoked exact native decision refuses the final replacement without creating an Atlas file', async () => {
  const fault: { active?: Awaited<ReturnType<typeof fixture>> } = {};
  const actual = watcher.registerSelfWrite;
  vi.spyOn(watcher, 'registerSelfWrite').mockImplementation((target) => {
    actual(target);
    const f = fault.active;
    if (!f || target !== f.atlasPath) return;
    const row = withNativeReadonlySnapshot(f.root, (tx) =>
      tx.getSync<{ session_id: string; params_hash: string }>(
        "SELECT session_id,params_hash FROM closure_pi_occurrences WHERE origin=? AND status='dispatching'",
        'closure.atlas-action',
      ),
    );
    if (!row) throw new Error('actual dispatch required');
    f.runtime.authority.revokeDecision({
      scope: 'session',
      scopeId: row.session_id,
      toolId: 'atlas_author_command',
      payloadHash: row.params_hash,
    });
  });
  const f = await fixture();
  fault.active = f;
  expect(await f.host.execute({ kind: 'edit', command: f.command() })).toMatchObject({
    status: 'settled',
    delivery: { receipt: { status: 'failed', diagnostics: [{ code: 'native-decision-refused' }] } },
  });
  expect(existsSync(f.atlasPath)).toBe(false);
});
it('changed actual project source refuses installation rather than borrowing its captured association as authority', async () => {
  const fault: { active?: Awaited<ReturnType<typeof fixture>> } = {};
  const actual = watcher.registerSelfWrite;
  vi.spyOn(watcher, 'registerSelfWrite').mockImplementation((target) => {
    actual(target);
    const f = fault.active;
    if (f && target === f.atlasPath) {
      f.document.meta.name = 'changed source';
      saveProject(f.root, f.document);
    }
  });
  const f = await fixture();
  fault.active = f;
  expect(await f.host.execute({ kind: 'edit', command: f.command() })).toMatchObject({
    status: 'settled',
    delivery: { receipt: { status: 'failed' } },
  });
  expect(existsSync(f.atlasPath)).toBe(false);
});
it.each(['corrupt', 'future', 'foreign'] as const)(
  '%s Atlas is never replaced by an empty workspace',
  async (kind) => {
    const f = await fixture();
    const raw =
      kind === 'corrupt'
        ? '{broken'
        : kind === 'future'
          ? JSON.stringify({ ...createEmptyAtlas(f.projectId), schemaVersion: 2 })
          : serializeAtlasDocument(createEmptyAtlas('other-work'));
    mkdirSync(path.dirname(f.atlasPath), { recursive: true });
    writeFileSync(f.atlasPath, raw);
    await expect(f.host.read()).rejects.toThrow();
    await expect(f.host.execute({ kind: 'edit', command: f.command() })).rejects.toThrow();
    expect(f.bytes()).toBe(raw);
  },
);
it('captured real sender association without a native writer cannot authorize a storage commit', async () => {
  const f = await fixture();
  const storage = new AtlasProjectStorage(f.root, {
    projectId: f.projectId,
    workId: f.document.meta.id,
    authorization: f.capture,
    pathGuard: { assertSafePath, assertWithinProject },
    lock: { withProjectLock, isProjectLockHeld },
    registerSelfWrite: watcher.registerSelfWrite,
    invalidateAfterCommit: () => undefined,
  });
  await expect(
    withProjectLock(f.root, () =>
      storage.compareAndSwapAtomic(f.projectId, null, '{}', async () => undefined),
    ),
  ).rejects.toThrow('captured project association alone');
  expect(existsSync(f.atlasPath)).toBe(false);
});
it('actual sender frame replacement invalidates a held capture and preserves the old file', async () => {
  const f = await fixture();
  await f.host.execute({ kind: 'edit', command: f.command() });
  const bytes = f.bytes();
  f.sender.mainFrame = { url: 'file:///different.html' };
  await expect(
    f.host.execute({ kind: 'edit', command: f.command('new', 1, 'wrong', 1) }),
  ).rejects.toThrow('untrusted-frame');
  expect(f.bytes()).toBe(bytes);
  expect(() =>
    captureAuthorizedNativeProject(
      { ...f.event, senderFrame: f.sender.mainFrame } as typeof f.event,
      path.dirname(f.root),
    ),
  ).toThrow('project-mismatch');
});
it('post-install native settlement failure stays unknown, blocks overwrite, then cold reconciliation confirms the exact snapshot without replay', async () => {
  const f = await fixture(),
    settle = f.runtime.services.settleLeafOccurrenceQueued.bind(f.runtime.services);
  let inject = true;
  vi.spyOn(f.runtime.services, 'settleLeafOccurrenceQueued').mockImplementation(
    async (key, result) => {
      if (inject && result.status === 'confirmed') {
        inject = false;
        throw new Error('injected native settlement failure');
      }
      return settle(key, result);
    },
  );
  expect(await f.host.execute({ kind: 'edit', command: f.command() })).toMatchObject({
    status: 'unknown',
  });
  const bytes = f.bytes();
  await expect(
    f.host.execute({ kind: 'edit', command: f.command('unsafe-retry', 1, 'bad', 1) }),
  ).rejects.toThrow('prior-native-outcome-unknown');
  expect(f.bytes()).toBe(bytes);
  await f.cold();
  expect(await f.host.reconcile('create')).toMatchObject({
    status: 'settled',
    delivery: { receipt: { status: 'applied' } },
  });
  expect(f.bytes()).toBe(bytes);
  expect(await f.host.execute({ kind: 'edit', command: f.command() })).toMatchObject({
    status: 'settled',
  });
  expect(f.bytes()).toBe(bytes);
});
it('unknown installation cannot reconcile a different valid Atlas snapshot or overwrite it', async () => {
  const f = await fixture(),
    settle = f.runtime.services.settleLeafOccurrenceQueued.bind(f.runtime.services);
  vi.spyOn(f.runtime.services, 'settleLeafOccurrenceQueued').mockImplementation(
    async (key, result) => {
      if (result.status === 'confirmed') throw new Error('settlement failure');
      return settle(key, result);
    },
  );
  expect(await f.host.execute({ kind: 'edit', command: f.command() })).toMatchObject({
    status: 'unknown',
  });
  const changed = JSON.parse(f.bytes());
  changed.domains.world.title = 'External author edit';
  writeFileSync(f.atlasPath, JSON.stringify(changed));
  const bytes = f.bytes();
  expect(await f.host.reconcile('create')).toMatchObject({ status: 'unknown' });
  await expect(
    f.host.execute({ kind: 'edit', command: f.command('stop-overwrite', 1, 'bad', 1) }),
  ).rejects.toThrow('prior-native-outcome-unknown');
  expect(f.bytes()).toBe(bytes);
  expect(nativeSourceHash(JSON.parse(bytes))).toBe(nativeSourceHash(changed));
});
it('the actual project FIFO encloses native baseline capture and apply, preserving the earlier queued writer', async () => {
  const f = await fixture();
  let open!: () => void, entered!: () => void;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const admitted = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const earlier = withProjectLock(f.root, async () => {
    entered();
    await gate;
    return f.host.execute({ kind: 'edit', command: f.command('earlier') });
  });
  await admitted;
  const queued = f.host.execute({ kind: 'edit', command: f.command('queued') });
  expect(
    await f.runtime.adapter.all(
      'SELECT * FROM closure_pi_occurrences WHERE origin=?',
      'closure.atlas-action',
    ),
  ).toEqual([]);
  open();
  await earlier;
  const bytes = f.bytes();
  expect(await queued).toMatchObject({
    status: 'settled',
    delivery: { receipt: { status: 'conflict' } },
  });
  expect(f.bytes()).toBe(bytes);
  expect((await f.host.read()).domains.world.title).toBe('常规世界');
});
it('actual Host installation and explicit Main refresh keep final guards readonly and build a genuine no-outline Atlas author read', async () => {
  const f = await fixture();
  await f.runtime.close();
  let tick = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => tick);
  const held = await ensureDialogueHost(f.root);
  await held.registerDocumentParser();
  const lease = () =>
    withNativeReadonlySnapshot(f.root, (tx) =>
      tx.getSync<{ owner_id: string; owner_epoch: number; lease_expires_at_ms: number }>(
        'SELECT owner_id,owner_epoch,lease_expires_at_ms FROM closure_pi_owner WHERE singleton=1',
      ),
    );
  const before = lease();
  expect(before).toBeDefined();
  tick += DEFAULT_SINGLE_INSTANCE_LEASE_MS + 1;
  const atlas = await held.installAtlas({ projectId: f.projectId, capture: f.capture });
  expect(lease()).toEqual({
    ...before,
    lease_expires_at_ms: tick + DEFAULT_SINGLE_INSTANCE_LEASE_MS,
  });
  const beforeReadRows = withNativeReadonlySnapshot(f.root, (tx) => ({
    conversations: tx.allSync('SELECT id FROM conversations').length,
    entries: tx.allSync('SELECT id FROM entries').length,
  }));
  const captured = await atlas.openAuthoredRead();
  const afterReadRows = withNativeReadonlySnapshot(f.root, (tx) => ({
    conversations: tx.allSync('SELECT id FROM conversations').length,
    entries: tx.allSync('SELECT id FROM entries').length,
  }));
  expect(afterReadRows).toEqual(beforeReadRows);
  const built = buildNativeReadContext({
    selection: { version: 1, hBoundary: 'whole-book-author-plan', pov: 'author' },
    projectPath: captured.projectPath,
    sessionId: `atlas:${captured.original.conversationId}`,
    workId: captured.workId,
    originalRequestId: captured.original.operationId,
    episodeOutlines: captured.facts.episodeOutlines ?? [],
    novelChapters: captured.facts.novelChapters,
    characterCardIds: captured.facts.characterCardIds,
    storyTimeEndByEpisode: [],
    provenance: {
      source: 'atlas',
      conversationId: captured.original.conversationId,
      actionEntryId: captured.original.actionEntryId,
    },
    hash: nativeSourceHash,
  });
  expect(built.ok).toBe(true);
  if (!built.ok) throw new Error(built.reason);
  expect(nativeReadContextSchema.parse(built.context).target).toEqual({});
  expect(
    buildNativeReadContext({
      selection: {
        version: 1,
        hBoundary: 'target-chapter',
        pov: 'reader',
        includeTargetPublished: true,
      },
      projectPath: captured.projectPath,
      sessionId: `atlas:${captured.original.conversationId}`,
      workId: captured.workId,
      originalRequestId: captured.original.operationId,
      episodeOutlines: [],
      novelChapters: [],
      characterCardIds: [],
      storyTimeEndByEpisode: [],
      provenance: {
        source: 'atlas',
        conversationId: captured.original.conversationId,
        actionEntryId: captured.original.actionEntryId,
      },
      hash: nativeSourceHash,
    }),
  ).toEqual({ ok: false, reason: 'unknown-episode' });
  await captured.assertCurrent();
  const after = lease();
  expect(after).toEqual({
    ...before,
    lease_expires_at_ms: tick + DEFAULT_SINGLE_INSTANCE_LEASE_MS,
  });
  tick += DEFAULT_SINGLE_INSTANCE_LEASE_MS + 1;
  await expect(captured.assertCurrent()).rejects.toThrow('native-document-owner-lease-expired');
  expect(lease()).toEqual(after);
  atlas.refreshOwner();
  const refreshed = lease();
  expect(refreshed).toEqual({
    ...before,
    lease_expires_at_ms: tick + DEFAULT_SINGLE_INSTANCE_LEASE_MS,
  });
  await captured.assertCurrent();
  expect(lease()).toEqual(refreshed);
  const command = f.command('main-save');
  command.actor.id = atlas.actorId;
  expect(await atlas.execute({ kind: 'edit', command })).toMatchObject({
    status: 'settled',
    delivery: { receipt: { status: 'applied' } },
  });
  await expect(captured.assertCurrent()).rejects.toThrow('authored-read-changed');
  expect(
    withNativeReadonlySnapshot(f.root, (tx) => tx.allSync('SELECT * FROM closure_pi_attempts')),
  ).toEqual([]);
  f.sender.mainFrame = { url: 'file:///replaced.html' };
  tick += 1;
  expect(() => atlas.refreshOwner()).toThrow('untrusted-frame');
  expect(lease()).toEqual(refreshed);
});
