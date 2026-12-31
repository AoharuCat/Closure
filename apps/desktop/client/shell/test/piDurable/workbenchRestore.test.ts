// Actual in-memory native cancellation issuer; no Harness/provider/App/process.
import { afterEach, expect, it, vi } from 'vitest';
vi.mock('@closure/storage-engine/db', async (original) => {
  const actual = await original<typeof import('@closure/storage-engine/db')>();
  return {
    ...actual,
    closeDb: () => undefined,
  };
});
import { BetterSqliteAdapter } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { applyClosurePiHostSchema } from '@closure/pi-runtime-host/runtime/piDurable/hostSchema';
import { ClosurePiAuthority } from '@closure/pi-runtime-host/runtime/piDurable/authority';
import { invalidateWorkbenchRestoreOwners } from '../../main/runtime/piDurable/workbenchRestore';
const opened: BetterSqliteAdapter[] = [];
afterEach(async () => {
  while (opened.length) await opened.pop()!.close();
});
it('invalidates exact project owners through existing cancel generations, retaining unknown holds and foreign projects', async () => {
  const db = BetterSqliteAdapter.open(':memory:');
  opened.push(db);
  db.transactionSync((tx) => applyClosurePiHostSchema(tx, 0));
  const authority = new ClosurePiAuthority(db, {
    defaultActor: 'author',
    defaultProjectPath: 'owned',
  });
  for (const [id, project] of [
    ['1', 'owned'],
    ['2', 'owned'],
    ['3', 'foreign'],
  ])
    authority.setAuthority({
      scope: 'conversation',
      scopeId: id,
      actor: 'author',
      projectPath: project,
      permissions: ['discussion'],
      revisions: { source: 'same-A-bytes' },
    });
  const initial = authority.adjudicateMirror('conversation', '1', {
    actor: 'author',
    expectedProjectPath: 'owned',
  });
  if (!initial.ok) throw new Error(initial.code);
  db.transactionSync((tx) =>
    tx.runSync(
      "INSERT INTO closure_pi_attempts(attempt_id,conversation_id,task_id,phase,actor,model_provider,model_id,status,admitted_at_ms,outcome_json) VALUES('unknown','1','10','generation','author','p','m','unknown',0,'{}')",
    ),
  );
  expect(await invalidateWorkbenchRestoreOwners(db, authority, 'owned')).toBe(2);
  expect(
    authority.adjudicateMirror('conversation', '1', {
      actor: 'author',
      expectedProjectPath: 'owned',
    }),
  ).toMatchObject({ ok: false, code: 'conversation-cancelled' });
  expect(
    authority.adjudicateMirror('conversation', '3', {
      actor: 'author',
      expectedProjectPath: 'foreign',
    }).ok,
  ).toBe(true);
  const rows = () =>
    db.transactionSync((tx) =>
      tx.allSync<{ scope_id: string; cancel_generation: number; input_revision: number }>(
        'SELECT scope_id,cancel_generation,input_revision FROM closure_pi_authority ORDER BY scope_id',
      ),
    );
  const first = rows();
  expect(first.map((row) => row.cancel_generation)).toEqual([1, 1, 0]);
  await invalidateWorkbenchRestoreOwners(db, authority, 'owned');
  expect(rows()).toEqual(first);
  expect(
    db.transactionSync((tx) =>
      tx.getSync<{ status: string }>(
        "SELECT status FROM closure_pi_attempts WHERE attempt_id='unknown'",
      ),
    )?.status,
  ).toBe('unknown');
  // Actual existing intentional new generation can reopen the owner; same A bytes never revive the old epoch.
  await authority.issueTurnAuthorityQueued({
    scope: 'conversation',
    scopeId: '1',
    actor: 'author',
    projectPath: 'owned',
    permissions: ['discussion'],
    revisions: { source: 'same-A-bytes' },
  });
  expect(
    authority.adjudicateMirror('conversation', '1', {
      actor: 'author',
      expectedProjectPath: 'owned',
      expectedInputRevision: initial.binding.inputRevision,
    }).ok,
  ).toBe(false);
  expect(await invalidateWorkbenchRestoreOwners(db, authority, 'owned')).toBe(2);
  expect(rows()[0].cancel_generation).toBe(2);
});
