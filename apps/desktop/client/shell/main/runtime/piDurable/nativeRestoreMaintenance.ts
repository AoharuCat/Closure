import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import { openManagedSqliteDatabase } from '@closure/storage-engine/db';
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { createModels } from '@earendil-works/pi-ai';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { GitRestoreNativeLocator, GitRestoreResult } from '@closure/shared-contracts';
import { openClosurePiStorage } from '@closure/pi-runtime-host/runtime/piDurable/storage';
import { invalidateNativeDurableCachesForProject } from '@closure/pi-runtime-host/runtime/piDurable/nativeReadonlyCacheState';
import { openClosurePiDurableRuntime } from '@closure/pi-runtime-host/runtime/piDurable/factory';
import { createNativeAuthorActionWriter } from './nativeAuthorActionWrite';
import type { NativeRestoreWriteOwner } from '@closure/pi-runtime-host/runtime/piDurable/nativeRestoreAuthorWrite';
import { nativeSourceHash, nativeSourceJson } from '@closure/shell-core/core/storeRuntimeCore';
import { writeNativeRestoreCheckpoint } from '@closure/pi-runtime-host/runtime/piDurable/nativeRestoreReceipt';
import { DEFAULT_NATIVE_DIALOGUE_ACTOR } from '@closure/pi-runtime-host/runtime/piDurable/nativeSessionPresentationWitness';

const fileOf = (projectPath: string) =>
  path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite');
/** Cold inspection has no Harness, migration, model preparation or replay. */
export function assertNativeRestoreStoreQuiescent(projectPath: string): void {
  const file = fileOf(projectPath);
  if (!existsSync(file)) return;
  const db = openManagedSqliteDatabase(file, { readonly: true });
  try {
    const table = (name: string) =>
      Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
    if (
      table('tasks') &&
      db
        .prepare(
          "SELECT 1 FROM tasks WHERE json_extract(record,'$.state.status')<>'terminal' LIMIT 1",
        )
        .get()
    )
      throw new Error('native-restore-unfinished-task');
    if (
      table('submissions') &&
      db
        .prepare(
          "SELECT 1 FROM submissions WHERE json_extract(record,'$.status') IN ('queued','placed') LIMIT 1",
        )
        .get()
    )
      throw new Error('native-restore-unfinished-submission');
    if (
      table('closure_pi_attempts') &&
      db
        .prepare(
          "SELECT 1 FROM closure_pi_attempts WHERE status IN ('admitted','dispatching','unknown') LIMIT 1",
        )
        .get()
    )
      throw new Error('native-restore-unsettled-attempt');
    if (
      table('closure_pi_occurrences') &&
      db
        .prepare(
          "SELECT 1 FROM closure_pi_occurrences WHERE status IN ('prepared','dispatching','unknown') LIMIT 1",
        )
        .get()
    )
      throw new Error('native-restore-unsettled-occurrence');
  } finally {
    db.close();
  }
}
/** Runs only after all seven real resource holds drained and ordinary host closed. */
export async function writeNativeRestoreOriginal(
  owner: NativeRestoreWriteOwner,
  initial: GitRestoreResult,
): Promise<GitRestoreNativeLocator> {
  owner.assertDrained();
  owner.capture.assertCurrent();
  assertNativeRestoreStoreQuiescent(owner.projectPath);
  const dbPath = fileOf(owner.projectPath);
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const ownerId = `desktop-main:${owner.projectPath}`;
  // Bootstrap only existing native storage, then install its durable latch BEFORE Harness.open.
  const bootstrap = await openClosurePiStorage({
    dbPath,
    openMode: existsSync(dbPath) ? 'existing-only' : 'create',
    ownerId,
  });
  invalidateNativeDurableCachesForProject(owner.projectPath);
  try {
    await bootstrap.adapter.transactionSyncQueued((tx) => {
      const latch = tx.getSync<{ latched: number; reason: string | null }>(
        'SELECT latched,reason FROM closure_pi_admission_latch WHERE singleton=1',
      );
      if (latch?.latched && latch.reason !== owner.latchReason)
        throw new Error('native-restore-foreign-latch');
      tx.runSync(
        'UPDATE closure_pi_admission_latch SET latched=1,reason=?,latched_at_ms=? WHERE singleton=1',
        owner.latchReason,
        Date.now(),
      );
    });
  } finally {
    await bootstrap.storage.close(BACKGROUND_CONTEXT);
    invalidateNativeDurableCachesForProject(owner.projectPath);
  }
  assertNativeRestoreStoreQuiescent(owner.projectPath);
  // Empty Models and no env/provider/tool adapters. There are no old live tasks to resume.
  const runtime = await openClosurePiDurableRuntime({
    dbPath,
    openMode: 'existing-only',
    ownerId,
    actor: DEFAULT_NATIVE_DIALOGUE_ACTOR,
    projectPath: owner.projectPath,
    models: createModels(),
  });
  try {
    owner.assertDrained();
    owner.capture.assertCurrent();
    const conversation = await runtime.harness.createConversation(
      { ownership: { kind: 'ownerless' } },
      BACKGROUND_CONTEXT,
    );
    const conversationId = String(conversation.id),
      requestId = `git-restore:${owner.request.actionId}`;
    const artifact = nativeSourceJson({
      version: 1,
      packet: {
        purpose: 'git-restore',
        projectPath: owner.projectPath,
        work: owner.work,
        actionId: owner.request.actionId,
        targetOid: owner.request.targetOid,
        message: owner.request.message ?? null,
        budget: null,
      },
    });
    const issued = await runtime.authority.issueTurnAuthorityQueued(
      {
        scope: 'conversation',
        scopeId: conversationId,
        actor: DEFAULT_NATIVE_DIALOGUE_ACTOR,
        projectPath: owner.projectPath,
        permissions: ['readonly'],
        role: 'git-restore',
        revisions: { 'closure.git-restore-action': nativeSourceHash(artifact) },
      },
      (tx) => {
        owner.assertDrained();
        owner.capture.assertCurrent();
        if (
          tx.getSync(
            'SELECT 1 FROM entries WHERE conversation_id=? LIMIT 1',
            Number(conversationId),
          ) ||
          tx.getSync(
            'SELECT 1 FROM submissions WHERE conversation_id=? LIMIT 1',
            Number(conversationId),
          )
        )
          throw new Error('native-restore-original-not-empty');
      },
    );
    if (!issued) throw new Error('native-restore-authority-unavailable');
    owner.arm(artifact, issued, conversationId, requestId);
    const writer = createNativeAuthorActionWriter({
      adapter: runtime.adapter,
      authority: runtime.authority,
      services: runtime.services,
      gate: runtime.gate,
      actor: DEFAULT_NATIVE_DIALOGUE_ACTOR,
      projectPath: owner.projectPath,
    });
    const written = await writer.write(
      {
        purpose: 'git-restore',
        restoreOwner: owner,
        conversation,
        requestId,
        artifact,
        expectedAuthority: issued,
      },
      BACKGROUND_CONTEXT,
    );
    const locator: GitRestoreNativeLocator = {
      projectPath: owner.projectPath,
      conversationId,
      requestId,
      entryId: written.entryId,
      bindingSha256: nativeSourceHash(written.binding),
    };
    await writeNativeRestoreCheckpoint(
      runtime.adapter,
      owner,
      locator,
      { ...initial, native: locator },
      false,
    );
    return locator;
  } finally {
    await runtime.close();
    invalidateNativeDurableCachesForProject(owner.projectPath);
  }
}
