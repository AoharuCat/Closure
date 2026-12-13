import {
  createNativeAxisCompletionFixture,
  disposeNativeAxisCompletionFixtures,
  nativeAxisFixtureState,
  type NativeAxisCompletionFixture,
} from '../fixtures/nativeAxisCompletionFixture';
import { copyFileSync, realpathSync, renameSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { PiNativeOperationUsage } from '@closure/shared-contracts';
import {
  closeDialogueHostsForProject,
  nativeDialoguePorts,
} from '../../main/runtime/piDurable/dialogueHostRegistry';
import * as nativeHost from '../../main/runtime/piDurable/dialogueHost';
import { PiAdmissionAuthorityError } from '../../main/runtime/piDurable/authority';
import { withNativeReadonlySnapshot } from '../../main/runtime/piDurable/nativeReadonlySnapshot';

function storageRows(f: NativeAxisCompletionFixture) {
  return f.withNativeDb((db) => {
    const tables = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as { name: string }[];
    return tables.map(({ name }) => ({
      name,
      rows: db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all(),
    }));
  });
}
const nativeFile = (f: NativeAxisCompletionFixture) =>
  path.join(realpathSync.native(f.root), '.closure/runtime/pi-durable.sqlite');
afterEach(async () => {
  nativeAxisFixtureState.beforeNativeDatabaseOpen = undefined;
  vi.restoreAllMocks();
  await disposeNativeAxisCompletionFixtures();
});

it('native followup binds the original consumed system operand and same-snapshot usage while retaining every settled charge', async () => {
  const f = await createNativeAxisCompletionFixture();
  expect((await f.start()).state).toBe('completed');
  const usage = await f.readUsage();
  await f.host.close();
  const opens = vi.spyOn(nativeHost, 'openClosureDialogueHost');
  let assertCurrent: (() => void) | undefined, capturedUsage: PiNativeOperationUsage | undefined;
  const proof = await nativeDialoguePorts.readNativeSourceUpdateAxisCompletions(
    f.completionInput,
    (assert, actualUsage) => {
      assertCurrent = assert;
      capturedUsage = actualUsage;
    },
  );
  expect(proof.steps).toHaveLength(5);
  expect(capturedUsage).toEqual(usage);
  expect(capturedUsage).toMatchObject({ calls: 5, totalTokens: 15, hasUnknown: false });
  assertCurrent!();
  assertCurrent!();
  f.withNativeDb((db) => {
    const row = db
      .prepare(
        "SELECT id,record FROM entries WHERE json_extract(record,'$.kind')='pi.system' ORDER BY id LIMIT 1",
      )
      .get() as { id: number; record: string };
    const entry = JSON.parse(row.record),
      instructions = entry.model[0].sections.instructions;
    expect(typeof instructions).toBe('string');
    expect(instructions.startsWith('<instructions>\n')).toBe(true);
    entry.model[0].sections.instructions =
      '<instructions>\nTEST different original consumed system\n</instructions>';
    db.prepare('UPDATE entries SET record=? WHERE id=?').run(JSON.stringify(entry), row.id);
  });
  const rows = storageRows(f);
  expect(() => assertCurrent!()).toThrow('native-source-update-step-system-mismatch');
  await expect(
    nativeDialoguePorts.readNativeSourceUpdateAxisCompletions(f.completionInput),
  ).rejects.toThrow('native-source-update-step-system-mismatch');
  expect(await nativeDialoguePorts.readNativeOperationUsage!(f.action)).toEqual(usage);
  expect(storageRows(f)).toEqual(rows);
  expect(opens).not.toHaveBeenCalled();
  expect(f.calls).toBe(5);
});

it('native readonly admission rejects same-byte database replacement inside the actual SQLite open window before running selectors', async () => {
  const f = await createNativeAxisCompletionFixture();
  await f.host.close();
  const file = nativeFile(f);
  let replaced = false,
    ran = false;
  nativeAxisFixtureState.beforeNativeDatabaseOpen = (opened, options) => {
    if (opened !== file || !options?.readonly || replaced) return;
    replaced = true;
    renameSync(file, file + '.original-generation');
    copyFileSync(file + '.original-generation', file);
  };
  expect(() =>
    withNativeReadonlySnapshot(f.root, (tx) => {
      ran = true;
      return tx.getSync('SELECT * FROM closure_pi_admission_latch');
    }),
  ).toThrow('native-read-storage-identity-changed');
  expect(replaced).toBe(true);
  expect(ran).toBe(false);
  expect(f.calls).toBe(0);
});

it('native readonly source facade rejects a runtime junction redirected during actual SQLite open', async () => {
  const f = await createNativeAxisCompletionFixture(),
    foreign = await createNativeAxisCompletionFixture();
  await f.host.close();
  await foreign.host.close();
  const file = nativeFile(f),
    runtime = path.dirname(file),
    foreignRuntime = path.dirname(nativeFile(foreign));
  const rows = storageRows(foreign);
  let redirected = false;
  nativeAxisFixtureState.beforeNativeDatabaseOpen = (opened, options) => {
    if (opened !== file || !options?.readonly || redirected) return;
    redirected = true;
    renameSync(runtime, runtime + '.original-generation');
    symlinkSync(foreignRuntime, runtime, 'junction');
  };
  await expect(
    nativeDialoguePorts.readNativeSourceUpdate!({ operation: f.operation, limit: 1 }),
  ).rejects.toThrow();
  expect(redirected).toBe(true);
  expect(storageRows(foreign)).toEqual(rows);
  expect(f.calls).toBe(0);
  expect(foreign.calls).toBe(0);
});

it('native readonly snapshot rejects physical project alias replacement after actual selectors and before snapshot return', async () => {
  const f = await createNativeAxisCompletionFixture(),
    foreign = await createNativeAxisCompletionFixture();
  await f.host.close();
  await foreign.host.close();
  const alias = path.join(path.dirname(f.root), 'readonly-project-alias');
  symlinkSync(f.root, alias, 'junction');
  let ran = false;
  expect(() =>
    withNativeReadonlySnapshot(alias, (tx) => {
      expect(
        tx.getSync<{ latched: number }>(
          'SELECT latched FROM closure_pi_admission_latch WHERE singleton=1',
        ),
      ).toMatchObject({ latched: 0 });
      ran = true;
      renameSync(alias, alias + '.original-generation');
      symlinkSync(foreign.root, alias, 'junction');
      return 'actual selector ran';
    }),
  ).toThrow('native-read-storage-identity-changed');
  expect(ran).toBe(true);
  expect(f.calls).toBe(0);
  expect(foreign.calls).toBe(0);
});

it('native captured final read rejects identical-byte original database generation replacement after real proof', async () => {
  const f = await createNativeAxisCompletionFixture();
  expect((await f.start()).state).toBe('completed');
  const usage = await f.readUsage();
  await f.host.close();
  let assertCurrent: (() => void) | undefined;
  const proof = await nativeDialoguePorts.readNativeSourceUpdateAxisCompletions(
    f.completionInput,
    (assert) => {
      assertCurrent = assert;
    },
  );
  expect(proof.steps).toHaveLength(5);
  assertCurrent!();
  const file = nativeFile(f);
  renameSync(file, file + '.original-generation');
  copyFileSync(file + '.original-generation', file);
  const rows = storageRows(f);
  expect(() => assertCurrent!()).toThrow('native-source-update-axis-native-facts-changed');
  expect(await nativeDialoguePorts.readNativeOperationUsage!(f.action)).toEqual(usage);
  expect(storageRows(f)).toEqual(rows);
  expect(f.calls).toBe(5);
});

it('native generic usage preserves the original typed child-domain refusal through the actual live host route', async () => {
  const f = await createNativeAxisCompletionFixture();
  expect((await f.start()).state).toBe('completed');
  const step = f.prepared.packet.steps[0],
    sessionId = `oneshot:source-update:${step.invocationKey}`;
  const operation = { projectPath: f.root, sessionId, originalRequestId: `${sessionId}#1` };
  const refusal = {
    code: 'policy-denied',
    detail: 'native-operation-usage-domain-original-mismatch',
    message: 'admission-authority(policy-denied): native-operation-usage-domain-original-mismatch',
  };
  const baseline = f.ports.readNativeOperationUsage!({ operation });
  await expect(baseline).rejects.toBeInstanceOf(PiAdmissionAuthorityError);
  await expect(baseline).rejects.toMatchObject(refusal);
  await f.host.close();
  const opens = vi.spyOn(nativeHost, 'openClosureDialogueHost');
  try {
    const actual = nativeDialoguePorts.readNativeOperationUsage!({ operation });
    await expect(actual).rejects.toBeInstanceOf(PiAdmissionAuthorityError);
    await expect(actual).rejects.toMatchObject(refusal);
    expect(opens).toHaveBeenCalledTimes(1);
    expect(f.calls).toBe(5);
  } finally {
    await closeDialogueHostsForProject(f.root);
  }
});

it('native generic usage refuses a stored source-update marker with a foreign root kind without live fallback', async () => {
  const f = await createNativeAxisCompletionFixture();
  await f.host.close();
  f.withNativeDb((db) => {
    const row = db
      .prepare('SELECT conversation_id,binding_json FROM closure_pi_bindings WHERE request_id=?')
      .get(f.operation.originalRequestId) as { conversation_id: string; binding_json: string };
    const binding = JSON.parse(row.binding_json),
      snapshot = JSON.parse(binding.authority.revisions['closure.operation']);
    snapshot.rootKind = 'session';
    binding.authority.revisions['closure.operation'] = JSON.stringify(snapshot);
    db.prepare(
      'UPDATE closure_pi_bindings SET binding_json=? WHERE conversation_id=? AND request_id=?',
    ).run(JSON.stringify(binding), row.conversation_id, f.operation.originalRequestId);
  });
  const rows = storageRows(f),
    opens = vi.spyOn(nativeHost, 'openClosureDialogueHost');
  await expect(nativeDialoguePorts.readNativeOperationUsage!(f.action)).rejects.toThrow(
    'native-source-update-usage-root-kind-mismatch',
  );
  expect(opens).not.toHaveBeenCalled();
  expect(storageRows(f)).toEqual(rows);
  expect(f.calls).toBe(0);
});
