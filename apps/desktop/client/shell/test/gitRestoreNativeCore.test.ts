import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai';
import {
  createNativeRestoreWriteOwner,
  type NativeRestoreWriteOwner,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeRestoreAuthorWrite';
import {
  writeNativeRestoreOriginal,
  assertNativeRestoreStoreQuiescent,
} from '../main/runtime/piDurable/nativeRestoreMaintenance';
import {
  readNativeRestoreCheckpoint,
  assertNoPendingNativeRestore,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeRestoreReceipt';
import { openClosurePiDurableRuntime } from '@closure/pi-runtime-host/runtime/piDurable/factory';
import { createNativeAuthorActionWriter } from '../main/runtime/piDurable/nativeAuthorActionWrite';
import { nativeSourceHash, nativeSourceJson } from '../main/runtime/piDurable/nativeOperationTool';
import {
  sealProjectWritesForRestore,
  withProjectLock,
  withRestoreProjectLock,
} from '@closure/storage-engine/fs/projectWriteLock';
import { DEFAULT_NATIVE_DIALOGUE_ACTOR } from '@closure/pi-runtime-host/runtime/piDurable/nativeSessionPresentationWitness';
import type { GitRestoreResult } from '../../../../../packages/shared-contracts/src/contracts/git-restore';

const roots: string[] = [];
function fixture() {
  const temp = path.resolve(process.env.TEMP!);
  const dir = fs.mkdtempSync(path.join(temp, 'native-restore-'));
  roots.push(dir);
  return dir;
}
function ownerFor(dir: string) {
  return createNativeRestoreWriteOwner(
    { projectPath: dir, targetOid: 'a'.repeat(40), actionId: 'actual-native' },
    { projectPath: dir, assertCurrent() {} },
    { namespace: 'project', workId: 'work-A', registryId: '10001' },
  );
}
function attachRest(owner: NativeRestoreWriteOwner) {
  for (const kind of ['agent', 'native', 'materials', 'backup', 'transcripts', 'watchers'] as const)
    owner.attach(kind, { assertSealed() {}, async drain() {}, release() {} });
}
function initial(owner: NativeRestoreWriteOwner): GitRestoreResult {
  return {
    version: 1,
    state: 'protection-failed',
    phase: 'native-original',
    effect: 'none',
    projectPath: owner.projectPath,
    actionId: owner.request.actionId,
    selectedOid: owner.request.targetOid,
    work: owner.work,
    invalidation: { state: 'not-started' },
    reconcile: { state: 'not-started' },
  };
}
async function qualifiedWriter(
  kind: 'good' | 'forged' | 'undrained' | 'released' | 'other' | 'rollback' | 'lost-ack',
) {
  const dir = fixture(),
    owner = ownerFor(dir);
  sealProjectWritesForRestore(owner);
  attachRest(owner);
  if (kind !== 'undrained') await owner.drain();
  fs.mkdirSync(path.join(dir, '.closure/runtime'), { recursive: true });
  const runtime = await openClosurePiDurableRuntime({
    dbPath: path.join(dir, '.closure/runtime/pi-durable.sqlite'),
    openMode: 'create',
    ownerId: `desktop-main:${dir}`,
    actor: DEFAULT_NATIVE_DIALOGUE_ACTOR,
    projectPath: dir,
    models: createModels(),
  });
  const conversation = await runtime.harness.createConversation(
    { ownership: { kind: 'ownerless' } },
    BACKGROUND_CONTEXT,
  );
  const artifact = nativeSourceJson({
    version: 1,
    packet: {
      purpose: kind === 'other' ? 'source-update' : 'git-restore',
      projectPath: dir,
      work: owner.work,
      actionId: owner.request.actionId,
      targetOid: owner.request.targetOid,
      budget: null,
    },
  });
  const purpose = kind === 'other' ? 'source-update' : 'git-restore';
  const issued = await runtime.authority.issueTurnAuthorityQueued({
    scope: 'conversation',
    scopeId: String(conversation.id),
    actor: DEFAULT_NATIVE_DIALOGUE_ACTOR,
    projectPath: dir,
    permissions: ['readonly'],
    role: purpose,
    revisions: {
      [purpose === 'git-restore' ? 'closure.git-restore-action' : 'closure.source-update-action']:
        nativeSourceHash(artifact),
    },
  });
  runtime.services.latchAdmission(owner.latchReason);
  if (kind !== 'undrained') owner.arm(artifact, issued!, String(conversation.id), 'original');
  if (kind === 'released') await owner.release();
  const writer = createNativeAuthorActionWriter({
    adapter: runtime.adapter,
    authority: runtime.authority,
    gate: runtime.gate,
    services: runtime.services,
    actor: DEFAULT_NATIVE_DIALOGUE_ACTOR,
    projectPath: dir,
  });
  if (kind === 'rollback')
    runtime.adapter.appendBeforeCommitHook(() => {
      throw new Error('fixture-commit-rollback');
    });
  const input = { conversation, requestId: 'original', artifact, expectedAuthority: issued! };
  const actual =
    kind === 'lost-ack'
      ? Object.assign(Object.create(conversation), {
          id: conversation.id,
          submit: async (...args: Parameters<typeof conversation.submit>) => {
            await conversation.submit(...args);
            throw new Error('lost-native-ack');
          },
        })
      : conversation;
  const write = () =>
    purpose === 'source-update'
      ? writer.write({ ...input, purpose: 'source-update' }, BACKGROUND_CONTEXT)
      : writer.write(
          {
            ...input,
            conversation: actual,
            purpose: 'git-restore',
            restoreOwner: kind === 'forged' ? ({} as NativeRestoreWriteOwner) : owner,
          },
          BACKGROUND_CONTEXT,
        );
  return { runtime, owner, write, conversation };
}

describe('real native git restore maintenance', () => {
  it('commits one genuine readonly no-budget original and verified checkpoint, closes before cold read', async () => {
    const dir = fixture(),
      owner = ownerFor(dir);
    sealProjectWritesForRestore(owner);
    attachRest(owner);
    await owner.drain();
    const locator = await writeNativeRestoreOriginal(owner, initial(owner));
    const db = new Database(path.join(dir, '.closure/runtime/pi-durable.sqlite'), {
      readonly: true,
    });
    try {
      const original = db
        .prepare(
          "SELECT record FROM entries WHERE json_extract(record,'$.kind')='closure.git-restore-action'",
        )
        .all() as { record: string }[];
      expect(original).toHaveLength(1);
      expect(JSON.parse(original[0].record).data.packet.budget).toBeNull();
      const binding = JSON.parse(
        (
          db
            .prepare(
              'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
            )
            .get(locator.conversationId, locator.requestId) as { binding_json: string }
        ).binding_json,
      );
      expect(nativeSourceHash(binding)).toBe(locator.bindingSha256);
      expect(binding.runBudget).toBeUndefined();
      expect(db.prepare('SELECT COUNT(*) n FROM closure_pi_attempts').get()).toEqual({ n: 0 });
      expect(db.prepare('SELECT COUNT(*) n FROM tasks').get()).toEqual({ n: 0 });
    } finally {
      db.close();
    }
    const cold = readNativeRestoreCheckpoint(dir, owner.request.actionId)!;
    expect(cold.locator).toEqual(locator);
    expect(cold.terminal).toBe(false);
    expect(cold.phases).toHaveLength(1);
  });
  it.each(['forged', 'undrained', 'released', 'other'] as const)(
    '%s owner/purpose is refused in actual write commit with zero entry/binding',
    async (kind) => {
      const fx = await qualifiedWriter(kind);
      await expect(fx.write()).rejects.toThrow();
      await fx.runtime.close().catch(() => undefined);
      const db = new Database(
        path.join(fx.owner.projectPath, '.closure/runtime/pi-durable.sqlite'),
        { readonly: true },
      );
      try {
        expect(db.prepare('SELECT COUNT(*) n FROM entries').get()).toEqual({ n: 0 });
        expect(db.prepare('SELECT COUNT(*) n FROM closure_pi_bindings').get()).toEqual({ n: 0 });
        expect(
          db
            .prepare('SELECT latched,reason FROM closure_pi_admission_latch WHERE singleton=1')
            .get(),
        ).toEqual({ latched: 1, reason: fx.owner.latchReason });
        expect(
          fx.runtime.gate.bindingHashFor(String(fx.conversation.id), 'original'),
        ).toBeUndefined();
      } finally {
        db.close();
      }
    },
  );
  it('the actual drained exact owner is accepted while all ordinary native admission remains latched', async () => {
    const fx = await qualifiedWriter('good');
    try {
      const written = await fx.write();
      expect(written.entryId).toBeTruthy();
      expect(await fx.runtime.adapter.get('SELECT COUNT(*) n FROM entries')).toEqual({ n: 1 });
      expect(await fx.runtime.adapter.get('SELECT COUNT(*) n FROM closure_pi_bindings')).toEqual({
        n: 1,
      });
      expect(fx.runtime.services.isLatched()).toBe(true);
    } finally {
      await fx.runtime.close();
    }
  });
  it('commit rollback leaves no original or binding', async () => {
    const fx = await qualifiedWriter('rollback');
    await expect(fx.write()).rejects.toThrow('fixture-commit-rollback');
    await fx.runtime.close().catch(() => undefined);
    const db = new Database(path.join(fx.owner.projectPath, '.closure/runtime/pi-durable.sqlite'), {
      readonly: true,
    });
    try {
      expect(db.prepare('SELECT COUNT(*) n FROM entries').get()).toEqual({ n: 0 });
      expect(db.prepare('SELECT COUNT(*) n FROM closure_pi_bindings').get()).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  });
  it('lost acknowledgement retains actual original/binding facts without a model or checkout replay', async () => {
    const fx = await qualifiedWriter('lost-ack');
    try {
      await expect(fx.write()).rejects.toThrow('lost-native-ack');
      expect(await fx.runtime.adapter.get('SELECT COUNT(*) n FROM entries')).toEqual({ n: 1 });
      expect(await fx.runtime.adapter.get('SELECT COUNT(*) n FROM closure_pi_bindings')).toEqual({
        n: 1,
      });
      expect(await fx.runtime.adapter.get('SELECT COUNT(*) n FROM closure_pi_attempts')).toEqual({
        n: 0,
      });
    } finally {
      await fx.runtime.close();
    }
  });
  it('cold unknown attempt stays unknown and refuses before any Harness recovery', async () => {
    const fx = await qualifiedWriter('good');
    await fx.runtime.adapter.transactionSyncQueued((tx) =>
      tx.runSync(
        `INSERT INTO closure_pi_attempts(attempt_id,conversation_id,phase,model_provider,model_id,status,admitted_at_ms) VALUES('old-unknown',?,'model','p','m','unknown',1)`,
        String(fx.conversation.id),
      ),
    );
    await fx.runtime.close();
    expect(() => assertNativeRestoreStoreQuiescent(fx.owner.projectPath)).toThrow(
      'unsettled-attempt',
    );
    const db = new Database(path.join(fx.owner.projectPath, '.closure/runtime/pi-durable.sqlite'), {
      readonly: true,
    });
    try {
      expect(db.prepare('SELECT status FROM closure_pi_attempts').get()).toEqual({
        status: 'unknown',
      });
    } finally {
      db.close();
    }
  });
  it('cold missing-checkpoint recovery finds the actual committed lost-ack original and refuses replay', async () => {
    const fx = await qualifiedWriter('lost-ack');
    await expect(fx.write()).rejects.toThrow('lost-native-ack');
    await fx.runtime.close();
    const cold = readNativeRestoreCheckpoint(fx.owner.projectPath, fx.owner.request.actionId)!;
    expect(cold.terminal).toBe(false);
    expect(cold.result).toMatchObject({
      state: 'refused-before-checkout',
      effect: 'none',
      phase: 'native-original',
      error: { code: 'pending-restore' },
    });
    expect(cold.locator.entryId).toMatch(/^\d+$/);
    expect(() => assertNoPendingNativeRestore(fx.owner.projectPath)).toThrow('pending');
  });
  it('cold checkpoint locator prose cannot replace actual original/binding evidence', async () => {
    const dir = fixture(),
      owner = ownerFor(dir);
    sealProjectWritesForRestore(owner);
    attachRest(owner);
    await owner.drain();
    await writeNativeRestoreOriginal(owner, initial(owner));
    const db = new Database(path.join(dir, '.closure/runtime/pi-durable.sqlite'));
    try {
      const row = db
        .prepare(
          "SELECT conversation_id,request_id,record_json FROM closure_pi_workbench_checkpoints WHERE json_extract(record_json,'$.kind')='git-restore'",
        )
        .get() as { conversation_id: string; request_id: string; record_json: string };
      const record = JSON.parse(row.record_json);
      record.locator.bindingSha256 = '0'.repeat(64);
      db.prepare(
        'UPDATE closure_pi_workbench_checkpoints SET record_json=? WHERE conversation_id=? AND request_id=?',
      ).run(JSON.stringify(record), row.conversation_id, row.request_id);
      expect(() => readNativeRestoreCheckpoint(dir, owner.request.actionId)).toThrow(
        'original-conflict',
      );
      expect(db.prepare('SELECT COUNT(*) n FROM entries').get()).toEqual({ n: 1 });
      expect(db.prepare('SELECT COUNT(*) n FROM closure_pi_attempts').get()).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  });
  it('seals synchronously, joins actual queued project finally outside lock, and leaves other projects usable', async () => {
    const dir = fixture(),
      other = fixture();
    let release!: () => void;
    const wait = new Promise<void>((r) => {
      release = r;
    });
    let entered!: () => void;
    const started = new Promise<void>((r) => {
      entered = r;
    });
    const running = withProjectLock(dir, async () => {
      entered();
      await wait;
    });
    await started;
    const owner = ownerFor(dir);
    sealProjectWritesForRestore(owner);
    attachRest(owner);
    await expect(withProjectLock(dir, async () => {})).rejects.toThrow(
      'project-restore-in-progress',
    );
    await expect(withProjectLock(other, async () => 42)).resolves.toBe(42);
    let drained = false;
    const drain = owner.drain().then(() => {
      drained = true;
    });
    await Promise.resolve();
    expect(drained).toBe(false);
    release();
    await running;
    await drain;
    await expect(withRestoreProjectLock(owner, async () => 7)).resolves.toBe(7);
    await owner.release();
    await expect(withProjectLock(dir, async () => 8)).resolves.toBe(8);
  });
});
