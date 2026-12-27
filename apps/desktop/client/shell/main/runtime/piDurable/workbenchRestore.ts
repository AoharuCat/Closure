import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { ClosurePiAuthority } from '@closure/pi-runtime-host/runtime/piDurable/authority';
import { BetterSqliteAdapter } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { WorkbenchDraftStore } from './workbenchDrafts';
import { openClosurePiStorage } from '@closure/pi-runtime-host/runtime/piDurable/storage';
import { invalidateNativeDurableCachesForProject } from '@closure/pi-runtime-host/runtime/piDurable/nativeReadonlyCacheState';
import type { NativeRestoreWriteOwner } from '@closure/pi-runtime-host/runtime/piDurable/nativeRestoreAuthorWrite';
/** Existing native cancellation issuer only. No Harness, schema migration, task recovery or source clock. */
export async function invalidateWorkbenchRestoreOwners(
  adapter: BetterSqliteAdapter,
  authority: ClosurePiAuthority,
  projectPath: string,
): Promise<number> {
  const owners = await adapter.transactionSyncQueued((tx) =>
    tx.allSync<{ scope_id: string; actor: string }>(
      "SELECT scope_id,actor FROM closure_pi_authority WHERE scope='conversation' AND project_path=? ORDER BY scope_id LIMIT 4097",
      projectPath,
    ),
  );
  if (owners.length > 4096) throw new Error('workbench-restore-native-owner-limit');
  for (const owner of owners) {
    const issuer = new ClosurePiAuthority(adapter, {
      defaultActor: owner.actor,
      defaultProjectPath: projectPath,
    });
    await authority.cancelAuthorityQueued('conversation', owner.scope_id, (tx) => {
      const row = tx.getSync<{ project_path: string; actor: string }>(
        "SELECT project_path,actor FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
        owner.scope_id,
      );
      if (row?.project_path !== projectPath || row.actor !== owner.actor)
        throw new Error('workbench-restore-native-owner-changed');
      const previous = authority.readWorkbenchInTx(tx, owner.scope_id);
      if (
        previous &&
        (previous.state !== 'discussion' ||
          previous.question !== undefined ||
          (previous.grant !== undefined && previous.grant.revokedAtMs === undefined))
      ) {
        issuer.updateWorkbenchInTx(tx, owner.scope_id, previous.revision, {
          version: 1,
          revision: previous.revision + 1,
          workId: previous.workId,
          sessionId: previous.sessionId,
          state: 'discussion',
          ...(previous.grant
            ? {
                grant: { ...previous.grant, revokedAtMs: previous.grant.revokedAtMs ?? Date.now() },
              }
            : {}),
        });
      }
    });
  }
  return owners.length;
}
/** A closed project may retain old native attempts. Open only its existing adapter, never the model scheduler. */
export async function invalidateDormantWorkbenchRestoreOwners(
  projectPath: string,
): Promise<number> {
  const file = path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite');
  if (!existsSync(file)) return 0;
  const adapter = BetterSqliteAdapter.open(file);
  try {
    const authority = new ClosurePiAuthority(adapter, {
      defaultActor: 'desktop-main',
      defaultProjectPath: projectPath,
    });
    return await invalidateWorkbenchRestoreOwners(adapter, authority, projectPath);
  } finally {
    await adapter.close();
  }
}

/** Actual successful OR possible restore aftermath; no Harness/recovery and no global database rewind. */
export async function invalidateNativeRestoreState(
  owner: NativeRestoreWriteOwner,
): Promise<{ owners: number; drafts: number }> {
  owner.assertDrained();
  const storage = await openClosurePiStorage({
    dbPath: path.join(owner.projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'),
    openMode: 'existing-only',
    ownerId: `desktop-main:${owner.projectPath}`,
  });
  try {
    const authority = new ClosurePiAuthority(storage.adapter, {
      defaultActor: 'desktop-main',
      defaultProjectPath: owner.projectPath,
    });
    const owners = await invalidateWorkbenchRestoreOwners(
      storage.adapter,
      authority,
      owner.projectPath,
    );
    const drafts = await storage.adapter.transactionSyncQueued((tx) =>
      new WorkbenchDraftStore(owner.work.workId).invalidateForRestore(tx),
    );
    return { owners, drafts };
  } finally {
    await storage.storage.close(BACKGROUND_CONTEXT);
  }
}
/** Clear ONLY this completed owner latch. A changed infrastructure latch is retained. */
export async function releaseNativeRestoreLatch(owner: NativeRestoreWriteOwner): Promise<void> {
  owner.assertPhaseCurrent();
  const file = path.join(
    owner.projectPath,
    WORKSPACE_DIRECTORY_NAME,
    'runtime',
    'pi-durable.sqlite',
  );
  if (!existsSync(file)) return;
  const storage = await openClosurePiStorage({
    dbPath: file,
    openMode: 'existing-only',
    ownerId: `desktop-main:${owner.projectPath}`,
  });
  invalidateNativeDurableCachesForProject(owner.projectPath);
  try {
    await storage.adapter.transactionSyncQueued((tx) => {
      const row = tx.getSync<{ latched: number; reason: string | null }>(
        'SELECT latched,reason FROM closure_pi_admission_latch WHERE singleton=1',
      );
      if (
        row?.latched === 0 &&
        !tx.getSync(
          "SELECT 1 FROM entries WHERE json_extract(record,'$.kind')='closure.git-restore-action' AND json_extract(record,'$.data.packet.actionId')=? LIMIT 1",
          owner.request.actionId,
        )
      )
        return;
      if (row?.latched !== 1 || row.reason !== owner.latchReason)
        throw new Error('native-restore-latch-CAS-conflict');
      tx.runSync(
        'UPDATE closure_pi_admission_latch SET latched=0,reason=NULL,latched_at_ms=NULL WHERE singleton=1 AND latched=1 AND reason=?',
        owner.latchReason,
      );
    });
  } finally {
    await storage.storage.close(BACKGROUND_CONTEXT);
    invalidateNativeDurableCachesForProject(owner.projectPath);
  }
}
