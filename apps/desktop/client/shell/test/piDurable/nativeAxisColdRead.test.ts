import {
  createNativeAxisCompletionFixture,
  disposeNativeAxisCompletionFixtures,
  type NativeAxisCompletionFixture,
} from '../fixtures/nativeAxisCompletionFixture';
import { afterEach, expect, it, vi } from 'vitest';
import { nativeDialoguePorts } from '../../main/runtime/piDurable/dialogueHostRegistry';
import * as nativeHost from '../../main/runtime/piDurable/dialogueHost';
import * as nativeRuntime from '../../main/runtime/piDurable/factory';
import { readDerivedAxisUsage } from '../../main/db/derivedAxisUsage';

afterEach(async () => {
  vi.restoreAllMocks();
  await disposeNativeAxisCompletionFixtures();
});
function withoutBudgetUnits<
  T extends {
    budgetUnits?: unknown;
    byCallKey: readonly { budgetUnits?: unknown; attempts: readonly { budgetUnits?: unknown }[] }[];
  },
>(usage: T) {
  const { budgetUnits: _t, byCallKey, ...rest } = usage;
  return {
    ...rest,
    byCallKey: byCallKey.map(({ budgetUnits: _g, attempts, ...gRest }) => ({
      ...gRest,
      attempts: attempts.map(({ budgetUnits: _a, ...aRest }) => aRest),
    })),
  };
}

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
async function closeOriginal(f: NativeAxisCompletionFixture) {
  await f.host.close();
  const rows = storageRows(f),
    calls = f.calls;
  const opens = vi.spyOn(nativeHost, 'openClosureDialogueHost');
  const runtimes = vi.spyOn(nativeRuntime, 'openClosurePiDurableRuntime');
  return () => {
    expect(storageRows(f)).toEqual(rows);
    expect(f.calls).toBe(calls);
    expect(opens).not.toHaveBeenCalled();
    expect(runtimes).not.toHaveBeenCalled();
  };
}

it('cold native Registry read returns five current original answers and unchanged complete native storage without reopening', async () => {
  const f = await createNativeAxisCompletionFixture();
  expect((await f.start()).state).toBe('completed');
  const originalProof = await f.readCompletions(),
    originalUsage = await f.readUsage();
  const assertUnchanged = await closeOriginal(f);
  const view = await nativeDialoguePorts.readNativeSourceUpdate!({
    operation: f.operation,
    limit: 1,
  });
  expect(view.packetHash).toBe(f.prepared.packetHash);
  expect(view.state).toBe('completed');
  let assertCurrent: (() => void) | undefined;
  const proof = await nativeDialoguePorts.readNativeSourceUpdateAxisCompletions(
    f.completionInput,
    (assert) => {
      assertCurrent = assert;
    },
  );
  expect(proof).toEqual(originalProof);
  expect(assertCurrent).toBeTypeOf('function');
  assertCurrent!();
  assertCurrent!();
  expect(await nativeDialoguePorts.readNativeOperationUsage!(f.action)).toEqual(originalUsage);
  const diagnostic = await readDerivedAxisUsage(f.readInput, nativeDialoguePorts);
  expect(diagnostic.coverage).toBe('qualified');
  expect(diagnostic.rows).toHaveLength(5);
  expect(
    diagnostic.rows.every((row) => row.qualification === 'current' && row.accounting === 'settled'),
  ).toBe(true);
  expect(diagnostic.rows.map((row) => row.completedAnswer)).toEqual(originalProof.steps);
  expect(diagnostic.nativeUsage).toMatchObject({ calls: 5, totalTokens: 15, hasUnknown: false });
  assertUnchanged();
});

it('cold native Registry selects the explicit successful retry and preserves all six original settled charges without writes', async () => {
  const f = await createNativeAxisCompletionFixture();
  f.control.malformedAt = 3;
  expect((await f.start()).state).toBe('recovery');
  expect(f.calls).toBe(3);
  const originalAttempts = f.withNativeDb((db) =>
    db.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all(),
  );
  f.control.malformedAt = 0;
  expect(
    (
      await f.ports.startNativeSourceUpdate!({
        ...f.action,
        resumeActionId: 'TEST cold explicit author retry',
      })
    ).state,
  ).toBe('completed');
  const originalProof = await f.readCompletions(),
    usage = await f.readUsage();
  expect(usage).toMatchObject({ calls: 6, totalTokens: 18, hasUnknown: false });
  const assertUnchanged = await closeOriginal(f);
  expect(
    await nativeDialoguePorts.readNativeSourceUpdateAxisCompletions(f.completionInput),
  ).toEqual(originalProof);
  expect(await nativeDialoguePorts.readNativeOperationUsage!(f.action)).toEqual(usage);
  const diagnostic = await readDerivedAxisUsage(f.readInput, nativeDialoguePorts);
  expect(diagnostic.coverage).toBe('qualified');
  expect(diagnostic.nativeUsage).toEqual(withoutBudgetUnits(usage));
  expect(
    f
      .withNativeDb((db) => db.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all())
      .slice(0, 3),
  ).toEqual(originalAttempts);
  assertUnchanged();
});

it('cold native Registry preserves unknown held usage and refuses completion without recovery or model replay', async () => {
  const f = await createNativeAxisCompletionFixture();
  f.control.unknownUsageAt = 1;
  expect((await f.start()).state).toBe('recovery');
  const usage = await f.readUsage();
  expect(usage.hasUnknown).toBe(true);
  expect(usage.heldTokens).toBe(0);
  expect(usage.byCallKey.flatMap((g) => g.attempts).some((a) => a.reservedTokens > 0)).toBe(true);
  const assertUnchanged = await closeOriginal(f);
  expect(await nativeDialoguePorts.readNativeOperationUsage!(f.action)).toEqual(usage);
  await expect(
    nativeDialoguePorts.readNativeSourceUpdateAxisCompletions(f.completionInput),
  ).rejects.toThrow();
  const diagnostic = await readDerivedAxisUsage(f.readInput, nativeDialoguePorts);
  expect(diagnostic.coverage).toBe('incomplete');
  expect(diagnostic.nativeUsage).toEqual(withoutBudgetUnits(usage));
  expect(diagnostic.rows.every((row) => row.qualification !== 'current')).toBe(true);
  assertUnchanged();
});

it('cold native original answer validation rejects array-wrapped JSON text while retaining every original charge', async () => {
  const f = await createNativeAxisCompletionFixture();
  await f.start();
  const usage = await f.readUsage();
  await f.host.close();
  f.withNativeDb((db) => {
    const row = db
      .prepare(
        "SELECT id,record FROM entries WHERE json_extract(record,'$.kind')='pi.assistant' ORDER BY id LIMIT 1",
      )
      .get() as { id: number; record: string };
    const answer = JSON.parse(row.record),
      part = answer.model[0].content.find((value: { type: string }) => value.type === 'text');
    expect(typeof part.text).toBe('string');
    part.text = [part.text];
    db.prepare('UPDATE entries SET record=? WHERE id=?').run(JSON.stringify(answer), row.id);
  });
  const assertUnchanged = await closeOriginal(f);
  await expect(
    nativeDialoguePorts.readNativeSourceUpdateAxisCompletions(f.completionInput),
  ).rejects.toThrow('native-source-update-step-answer-mismatch');
  expect(await nativeDialoguePorts.readNativeOperationUsage!(f.action)).toEqual(usage);
  assertUnchanged();
});
