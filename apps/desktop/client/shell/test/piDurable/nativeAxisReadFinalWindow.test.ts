import {
  createNativeAxisCompletionFixture,
  disposeNativeAxisCompletionFixtures,
  nativeAxisFixtureState,
  type NativeAxisCompletionFixture,
} from '../fixtures/nativeAxisCompletionFixture';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import * as yaml from 'yaml';
import { afterEach, expect, it } from 'vitest';
import { nativeDialoguePorts } from '../../main/runtime/piDurable/dialogueHostRegistry';

afterEach(disposeNativeAxisCompletionFixtures);
async function completedCold() {
  const f = await createNativeAxisCompletionFixture();
  expect((await f.start()).state).toBe('completed');
  await f.host.close();
  return f;
}
async function finalWitness(f: NativeAxisCompletionFixture) {
  let assertCurrent: (() => void) | undefined;
  const proof = await nativeDialoguePorts.readNativeSourceUpdateAxisCompletions(
    f.completionInput,
    (assert) => {
      assertCurrent = assert;
    },
  );
  expect(proof.steps).toHaveLength(5);
  expect(assertCurrent).toBeTypeOf('function');
  assertCurrent!();
  return assertCurrent!;
}
function mutateMapping(f: NativeAxisCompletionFixture) {
  const file = path.join(f.root, 'project.yaml');
  const doc = yaml.parse(readFileSync(file, 'utf8')) as {
    episode_outlines: { id: string; index: number }[];
  };
  doc.episode_outlines[0].id = 'TEST mapping changed during prompt await';
  writeFileSync(file, yaml.stringify(doc));
}

it('native final read rejects mapping-only mutation during actual awaited extraction prompt loading', async () => {
  const f = await completedCold();
  const usage = await nativeDialoguePorts.readNativeOperationUsage!(f.action);
  let prompts = 0;
  nativeAxisFixtureState.afterPromptRead = (role) => {
    prompts++;
    if (role === 'event-extractor-factional') mutateMapping(f);
  };
  await expect(
    nativeDialoguePorts.readNativeSourceUpdateAxisCompletions(f.completionInput),
  ).rejects.toThrow();
  expect(prompts).toBe(5);
  expect(await nativeDialoguePorts.readNativeOperationUsage!(f.action)).toEqual(usage);
  expect(f.calls).toBe(5);
});

it('native final read rejects identical-byte project document replacement during the last real prompt await', async () => {
  const f = await completedCold();
  const file = path.join(f.root, 'project.yaml');
  const bytes = readFileSync(file);
  let replaced = false;
  nativeAxisFixtureState.afterPromptRead = (role) => {
    if (role !== 'event-extractor-factional') return;
    renameSync(file, `${file}.original-kept`);
    writeFileSync(file, bytes);
    replaced = true;
  };
  await expect(
    nativeDialoguePorts.readNativeSourceUpdateAxisCompletions(f.completionInput),
  ).rejects.toThrow();
  expect(replaced).toBe(true);
  expect(f.calls).toBe(5);
});

it('captured native final assertion rejects actual original cancellation after real completed proof', async () => {
  const f = await createNativeAxisCompletionFixture();
  await f.start();
  let assertCurrent: (() => void) | undefined;
  await f.ports.readNativeSourceUpdateAxisCompletions(f.completionInput, (assert) => {
    assertCurrent = assert;
  });
  expect(assertCurrent).toBeTypeOf('function');
  const usage = await f.readUsage();
  await f.ports.cancelNativeSourceUpdate!(f.action);
  expect(() => assertCurrent!()).toThrow();
  expect(await f.readUsage()).toEqual(usage);
  expect(f.calls).toBe(5);
});

it('captured cold native final assertion rejects late unknown accounting and preserves original settled charge facts', async () => {
  const f = await completedCold(),
    assertCurrent = await finalWitness(f);
  const before = f.withNativeDb((db) =>
    db.prepare('SELECT attempt_id,outcome_json FROM closure_pi_attempts ORDER BY rowid').all(),
  );
  f.withNativeDb((db) =>
    db
      .prepare(
        "UPDATE closure_pi_attempts SET status='unknown' WHERE rowid=(SELECT MIN(rowid) FROM closure_pi_attempts)",
      )
      .run(),
  );
  expect(assertCurrent).toThrow();
  expect(
    f.withNativeDb((db) =>
      db.prepare('SELECT attempt_id,outcome_json FROM closure_pi_attempts ORDER BY rowid').all(),
    ),
  ).toEqual(before);
  const usage = await nativeDialoguePorts.readNativeOperationUsage!(f.action);
  expect(usage.hasUnknown).toBe(true);
  expect(usage.totalTokens).toBe(15);
  expect(f.calls).toBe(5);
});

it('captured cold native final assertion rejects same-model configuration drift after real proof', async () => {
  const f = await completedCold(),
    assertCurrent = await finalWitness(f);
  const usage = await nativeDialoguePorts.readNativeOperationUsage!(f.action);
  nativeAxisFixtureState.configPatch = { baseUrl: 'http://TEST-native-final-config.invalid' };
  expect(assertCurrent).toThrow();
  expect(await nativeDialoguePorts.readNativeOperationUsage!(f.action)).toEqual(usage);
  expect(f.calls).toBe(5);
});

it('captured cold native final assertion rejects consumed project closure drift after real proof', async () => {
  const f = await completedCold(),
    assertCurrent = await finalWitness(f);
  const usage = await nativeDialoguePorts.readNativeOperationUsage!(f.action);
  const file = path.join(f.root, 'project.yaml'),
    doc = yaml.parse(readFileSync(file, 'utf8')) as { meta: { name: string } };
  doc.meta.name = 'TEST changed consumed document';
  writeFileSync(file, yaml.stringify(doc));
  expect(assertCurrent).toThrow();
  expect(await nativeDialoguePorts.readNativeOperationUsage!(f.action)).toEqual(usage);
  expect(f.calls).toBe(5);
});

it('captured cold native final assertion rejects answer text mutation after real proof without changing stored charges', async () => {
  const f = await completedCold(),
    assertCurrent = await finalWitness(f);
  const usage = await nativeDialoguePorts.readNativeOperationUsage!(f.action);
  f.withNativeDb((db) => {
    const row = db
      .prepare(
        "SELECT id,record FROM entries WHERE json_extract(record,'$.kind')='pi.assistant' ORDER BY id LIMIT 1",
      )
      .get() as { id: number; record: string };
    const answer = JSON.parse(row.record);
    answer.model[0].content = [{ type: 'text', text: 'TEST changed actual native answer' }];
    db.prepare('UPDATE entries SET record=? WHERE id=?').run(JSON.stringify(answer), row.id);
  });
  expect(assertCurrent).toThrow();
  expect(await nativeDialoguePorts.readNativeOperationUsage!(f.action)).toEqual(usage);
  expect(f.calls).toBe(5);
});

it('captured cold native final assertion rejects identical-byte selected chapter replacement after real proof', async () => {
  const f = await completedCold(),
    assertCurrent = await finalWitness(f);
  const file = path.join(f.root, 'chapters', `${f.chapterId}.md`),
    bytes = readFileSync(file);
  renameSync(file, `${file}.original-kept`);
  writeFileSync(file, bytes);
  expect(assertCurrent).toThrow();
  expect(f.calls).toBe(5);
});
