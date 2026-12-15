import {
  createNativeAxisCompletionFixture,
  disposeNativeAxisCompletionFixtures,
  nativeAxisFixtureState,
  type NativeAxisCompletionFixture,
} from '../fixtures/nativeAxisCompletionFixture';
import { createHash } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { loadProject, saveProject } from '../../main/sync';
import {
  readDerivedAxisUsage,
  type DerivedAxisUsageNativeCompletions,
} from '../../main/db/derivedAxisUsage';
import { readNativeConsumedFile } from '../../main/runtime/nativeConsumedFiles';

afterEach(disposeNativeAxisCompletionFixtures);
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
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
function firstAnswer(f: NativeAxisCompletionFixture) {
  return f.withNativeDb((db) => {
    const row = db
      .prepare(
        "SELECT id,record FROM entries WHERE json_extract(record,'$.kind')='pi.assistant' ORDER BY id LIMIT 1",
      )
      .get() as { id: number; record: string } | undefined;
    if (!row) throw new Error('TEST actual native answer missing');
    return { ...row, value: JSON.parse(row.record) };
  });
}
function updateBinding(
  f: NativeAxisCompletionFixture,
  edit: (snapshot: {
    rootAttempt: number;
    parentOperation: { operation: { originalRequestId: string } };
  }) => void,
) {
  const answer = firstAnswer(f);
  f.withNativeDb((db) => {
    const row = db
      .prepare('SELECT request_id,binding_json FROM closure_pi_bindings WHERE conversation_id=?')
      .get(String(answer.value.conversationId)) as { request_id: string; binding_json: string };
    const binding = JSON.parse(row.binding_json);
    const snapshot = JSON.parse(binding.authority.revisions['closure.operation']);
    edit(snapshot);
    binding.authority.revisions['closure.operation'] = JSON.stringify(snapshot);
    db.prepare(
      'UPDATE closure_pi_bindings SET binding_json=? WHERE conversation_id=? AND request_id=?',
    ).run(JSON.stringify(binding), String(answer.value.conversationId), row.request_id);
  });
}
async function rejectedWithoutCalls(f: NativeAxisCompletionFixture) {
  const calls = f.calls;
  await expect(f.readCompletions()).rejects.toThrow();
  const diagnostic = await f.readDiagnostic();
  expect(diagnostic.coverage).toBe('incomplete');
  expect(diagnostic.rows.every((row) => row.qualification !== 'current')).toBe(true);
  expect(f.calls).toBe(calls);
  return diagnostic;
}

it('native axis completion returns five exact original answers and current diagnostics through the real host port', async () => {
  const f = await createNativeAxisCompletionFixture();
  expect(f.calls).toBe(0);
  expect((await f.start()).state).toBe('completed');
  const completion = await f.readCompletions();
  expect(completion).toMatchObject({
    operation: f.operation,
    packetHash: f.prepared.packetHash,
    chapterId: f.chapterId,
  });
  expect(completion.steps).toHaveLength(5);
  for (const proof of completion.steps) {
    const actual = f.withNativeDb((db) => {
      const answer = JSON.parse(
        (
          db.prepare('SELECT record FROM entries WHERE id=?').get(Number(proof.nativeEntryId)) as {
            record: string;
          }
        ).record,
      );
      const sub = JSON.parse(
        (
          db
            .prepare(
              "SELECT record FROM submissions WHERE conversation_id=? AND json_extract(record,'$.answer')=?",
            )
            .get(Number(proof.conversationId), Number(proof.nativeEntryId)) as { record: string }
        ).record,
      );
      const input = JSON.parse(
        (db.prepare('SELECT record FROM entries WHERE id=?').get(sub.entry) as { record: string })
          .record,
      );
      return { answer, input };
    });
    expect(String(actual.answer.conversationId)).toBe(proof.conversationId);
    expect(actual.answer.model[0].stopReason).toBe('stop');
    expect(sha(actual.input.model[0].content)).toBe(proof.inputSha256);
    const parts = actual.answer.model[0].content as { type: string; text?: string }[];
    expect(
      sha(
        parts
          .filter((part) => part.type === 'text')
          .map((part) => part.text)
          .join(''),
      ),
    ).toBe(proof.outputSha256);
  }
  const usage = await f.readUsage();
  const diagnostic = await f.readDiagnostic();
  expect(diagnostic.coverage).toBe('qualified');
  expect(diagnostic.gaps).toEqual([]);
  expect(
    diagnostic.rows.every((row) => row.qualification === 'current' && row.accounting === 'settled'),
  ).toBe(true);
  expect(diagnostic.rows.map((row) => row.completedAnswer)).toEqual(completion.steps);
  expect(diagnostic.nativeUsage).toEqual(withoutBudgetUnits(usage));
  expect(usage).toMatchObject({ totalTokens: 15, calls: 5, hasUnknown: false });
  expect(f.calls).toBe(5);
});

it('native axis completion refuses a prepared action without native completed model inputs', async () => {
  const f = await createNativeAxisCompletionFixture();
  await rejectedWithoutCalls(f);
  expect(f.calls).toBe(0);
});

it('native axis completion rejects a foreign project operation before borrowing its answers', async () => {
  const f = await createNativeAxisCompletionFixture(),
    other = await createNativeAxisCompletionFixture();
  await f.start();
  await other.start();
  await expect(
    f.ports.readNativeSourceUpdateAxisCompletions({ ...other.completionInput }),
  ).rejects.toThrow();
  expect(f.calls).toBe(5);
  expect(other.calls).toBe(5);
});

it('native axis completion rejects a changed expected original packet hash', async () => {
  const f = await createNativeAxisCompletionFixture();
  await f.start();
  await expect(
    f.ports.readNativeSourceUpdateAxisCompletions({
      ...f.completionInput,
      expectedPacketHash: '0'.repeat(64),
    }),
  ).rejects.toThrow();
  expect(f.calls).toBe(5);
});

it('native axis completion refuses malformed persisted actual answer text despite settled charges', async () => {
  const f = await createNativeAxisCompletionFixture();
  await f.start();
  const answer = firstAnswer(f);
  answer.value.model[0].content = [{ type: 'text', text: 'TEST corrupted native extraction' }];
  f.withNativeDb((db) =>
    db
      .prepare('UPDATE entries SET record=? WHERE id=?')
      .run(JSON.stringify(answer.value), answer.id),
  );
  const diagnostic = await rejectedWithoutCalls(f);
  expect(diagnostic.nativeUsage?.totalTokens).toBe(15);
});

it('native axis completion refuses an actual answered submission whose answer entry is missing', async () => {
  const f = await createNativeAxisCompletionFixture();
  await f.start();
  const answer = firstAnswer(f);
  f.withNativeDb((db) => {
    const row = db
      .prepare(
        "SELECT id,record FROM submissions WHERE conversation_id=? AND json_extract(record,'$.answer')=?",
      )
      .get(answer.value.conversationId, answer.id) as { id: number; record: string };
    const submission = JSON.parse(row.record);
    submission.answer = 999999999;
    db.prepare('UPDATE submissions SET record=? WHERE id=?').run(
      JSON.stringify(submission),
      row.id,
    );
  });
  await rejectedWithoutCalls(f);
});

it('native axis completion rejects changed actual user input bytes for a settled original', async () => {
  const f = await createNativeAxisCompletionFixture();
  await f.start();
  const answer = firstAnswer(f);
  f.withNativeDb((db) => {
    const sub = JSON.parse(
      (
        db
          .prepare(
            "SELECT record FROM submissions WHERE conversation_id=? AND json_extract(record,'$.answer')=?",
          )
          .get(answer.value.conversationId, answer.id) as { record: string }
      ).record,
    );
    const input = JSON.parse(
      (db.prepare('SELECT record FROM entries WHERE id=?').get(sub.entry) as { record: string })
        .record,
    );
    input.model[0].content += '\nTEST foreign input bytes';
    db.prepare('UPDATE entries SET record=? WHERE id=?').run(JSON.stringify(input), sub.entry);
  });
  await rejectedWithoutCalls(f);
});

it('native axis completion rejects an original member whose parent operation was changed', async () => {
  const f = await createNativeAxisCompletionFixture();
  await f.start();
  updateBinding(f, (snapshot) => {
    snapshot.parentOperation.operation.originalRequestId += ':foreign';
  });
  await rejectedWithoutCalls(f);
});

it('native axis completion rejects an original member whose native attempt ordinal was changed', async () => {
  const f = await createNativeAxisCompletionFixture();
  await f.start();
  updateBinding(f, (snapshot) => {
    snapshot.rootAttempt++;
  });
  await rejectedWithoutCalls(f);
});

it('native axis completion rejects a changed native producing task result entry', async () => {
  const f = await createNativeAxisCompletionFixture();
  await f.start();
  const answer = firstAnswer(f);
  f.withNativeDb((db) => {
    const row = db.prepare('SELECT record FROM tasks WHERE id=?').get(answer.value.byTaskId) as {
      record: string;
    };
    const task = JSON.parse(row.record);
    task.state.outcome.result.entryId = 999999999;
    db.prepare('UPDATE tasks SET record=? WHERE id=?').run(
      JSON.stringify(task),
      answer.value.byTaskId,
    );
  });
  await rejectedWithoutCalls(f);
});

it('native axis completion refuses a real length-stopped response even when its JSON parses', async () => {
  const f = await createNativeAxisCompletionFixture();
  f.control.lengthAt = 1;
  await f.start();
  await rejectedWithoutCalls(f);
});

it('native axis completion preserves real unknown usage and refuses an explicit paid replay', async () => {
  const f = await createNativeAxisCompletionFixture();
  f.control.unknownUsageAt = 1;
  expect((await f.start()).state).toBe('recovery');
  const before = await f.readUsage();
  const calls = f.calls;
  const diagnostic = await rejectedWithoutCalls(f);
  expect(diagnostic.nativeUsage).toEqual(withoutBudgetUnits(before));
  expect(before.hasUnknown).toBe(true);
  expect(before.heldTokens).toBe(0);
  expect(before.byCallKey.flatMap((g) => g.attempts).some((a) => a.reservedTokens > 0)).toBe(true);
  await expect(
    f.ports.startNativeSourceUpdate!({ ...f.action, resumeActionId: 'TEST cannot replay unknown' }),
  ).rejects.toThrow();
  expect(f.calls).toBe(calls);
});

it('native axis completion refuses late unknown native facts without deleting original settled charges', async () => {
  const f = await createNativeAxisCompletionFixture();
  await f.start();
  f.withNativeDb((db) => {
    const row = db
      .prepare('SELECT attempt_id,outcome_json FROM closure_pi_attempts ORDER BY rowid LIMIT 1')
      .get() as { attempt_id: string; outcome_json: string };
    const outcome = JSON.parse(row.outcome_json);
    outcome.reason = 'usage-unknown:TEST late native fact';
    db.prepare(
      "UPDATE closure_pi_attempts SET status='unknown',outcome_json=? WHERE attempt_id=?",
    ).run(JSON.stringify(outcome), row.attempt_id);
  });
  const before = await f.readUsage();
  const diagnostic = await rejectedWithoutCalls(f);
  expect(diagnostic.nativeUsage).toEqual(withoutBudgetUnits(before));
  expect(before).toMatchObject({ hasUnknown: true, totalTokens: 15, calls: 5 });
});

it('native axis completion refuses real parent cancellation while preserving known native usage', async () => {
  const f = await createNativeAxisCompletionFixture();
  await f.start();
  const before = await f.readUsage();
  await f.ports.cancelNativeSourceUpdate!(f.action);
  const diagnostic = await rejectedWithoutCalls(f);
  expect(diagnostic.nativeUsage).toEqual(withoutBudgetUnits(before));
  expect(diagnostic.rows.every((row) => row.qualification === 'cancelled')).toBe(true);
});

it('native axis completion requalifies the actual selected child cancellation gate', async () => {
  const f = await createNativeAxisCompletionFixture();
  await f.start();
  const completion = await f.readCompletions();
  const proof = completion.steps[0];
  const child = f.withNativeDb((db) => {
    const map = db
      .prepare(
        "SELECT business_id FROM closure_pi_session_map WHERE project_path=? AND conversation_id=? AND map_kind='oneshot'",
      )
      .get(f.root, proof.conversationId) as { business_id: string };
    const sub = JSON.parse(
      (
        db
          .prepare(
            "SELECT record FROM submissions WHERE conversation_id=? AND json_extract(record,'$.answer')=?",
          )
          .get(Number(proof.conversationId), Number(proof.nativeEntryId)) as { record: string }
      ).record,
    );
    return {
      projectPath: f.root,
      sessionId: map.business_id,
      originalRequestId: sub.requestId as string,
    };
  });
  await f.ports.cancelNativeOperation!({ operation: child });
  await rejectedWithoutCalls(f);
});

it('native axis completion rejects actor drift in the original current authority', async () => {
  const f = await createNativeAxisCompletionFixture();
  await f.start();
  f.withNativeDb((db) =>
    db
      .prepare(
        "UPDATE closure_pi_authority SET actor='TEST foreign actor' WHERE scope='conversation' AND scope_id=?",
      )
      .run(f.prepared.conversationId),
  );
  await rejectedWithoutCalls(f);
});

it('native axis completion refuses changed actual chapter source bytes', async () => {
  const f = await createNativeAxisCompletionFixture();
  await f.start();
  writeFileSync(path.join(f.root, 'chapters', `${f.chapterId}.md`), 'TEST changed actual chapter.');
  const diagnostic = await rejectedWithoutCalls(f);
  expect(diagnostic.rows.every((row) => row.qualification === 'stale')).toBe(true);
});

it('native axis completion refuses actual episode mapping drift', async () => {
  const f = await createNativeAxisCompletionFixture();
  await f.start();
  const doc = await loadProject(f.root);
  if (!doc) throw new Error('TEST project missing');
  Object.assign(doc, {
    episode_outlines: [{ id: 'TEST-foreign-episode', title: 'Changed', index: 0 }],
  });
  saveProject(f.root, doc);
  await rejectedWithoutCalls(f);
});

it('native axis completion refuses effective extraction recipe drift', async () => {
  const f = await createNativeAxisCompletionFixture();
  await f.start();
  nativeAxisFixtureState.recipeDrift = true;
  const diagnostic = await rejectedWithoutCalls(f);
  expect(diagnostic.gaps).toContain('recipe-not-current');
});

it('native axis completion refuses same-model configuration drift without dispatching again', async () => {
  const f = await createNativeAxisCompletionFixture();
  await f.start();
  nativeAxisFixtureState.configPatch = { baseUrl: 'http://TEST-changed.invalid' };
  await rejectedWithoutCalls(f);
});

it('native axis completion selects an explicit successful author retry and preserves every settled parser-failure charge', async () => {
  const f = await createNativeAxisCompletionFixture();
  f.control.malformedAt = 3;
  expect((await f.start()).state).toBe('recovery');
  expect(f.calls).toBe(3);
  await expect(f.readCompletions()).rejects.toThrow();
  const originalAttempts = f.withNativeDb((db) =>
    db.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all(),
  );
  const originalAnswers = f.withNativeDb((db) =>
    (
      db
        .prepare(
          "SELECT id FROM entries WHERE json_extract(record,'$.kind')='pi.assistant' ORDER BY id",
        )
        .all() as { id: number }[]
    ).map((row) => String(row.id)),
  );
  f.control.malformedAt = 0;
  const resumed = await f.ports.startNativeSourceUpdate!({
    ...f.action,
    resumeActionId: 'TEST explicit successful author retry',
  });
  expect(resumed.state, resumed.reason).toBe('completed');
  expect(f.calls).toBe(6);
  const completion = await f.readCompletions(),
    diagnostic = await f.readDiagnostic();
  expect(completion.steps.slice(0, 2).map((step) => step.nativeEntryId)).toEqual(
    originalAnswers.slice(0, 2),
  );
  expect(completion.steps.some((step) => step.nativeEntryId === originalAnswers[2])).toBe(false);
  expect(diagnostic.coverage).toBe('qualified');
  expect(diagnostic.rows.every((row) => row.qualification === 'current')).toBe(true);
  expect(diagnostic.nativeUsage).toMatchObject({ totalTokens: 18, calls: 6, hasUnknown: false });
  expect(
    new Set(
      diagnostic.nativeUsage!.byCallKey.flatMap((group) =>
        group.attempts.map((attempt) => attempt.attemptId),
      ),
    ).size,
  ).toBe(6);
  expect(
    f
      .withNativeDb((db) => db.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all())
      .slice(0, 3),
  ).toEqual(originalAttempts);
  const retry = f.withNativeDb((db) =>
    (db.prepare('SELECT binding_json FROM closure_pi_bindings').all() as { binding_json: string }[])
      .map((row) => JSON.parse(row.binding_json))
      .filter((binding) => binding.authority.revisions['closure.explicit-model-retry']),
  );
  expect(retry).toHaveLength(1);
  expect(JSON.parse(retry[0].authority.revisions['closure.explicit-model-retry'])).toMatchObject({
    actionId: 'TEST explicit successful author retry',
    baseAttempt: 2,
    relativeAttempt: 1,
  });
  expect(f.calls).toBe(6);
});

it('native axis completion rejects identical-byte physical replacement in its final native source window', async () => {
  const f = await createNativeAxisCompletionFixture();
  await f.start();
  const file = path.join(f.root, 'chapters', `${f.chapterId}.md`),
    before = readNativeConsumedFile(file, f.root);
  let promptReads = 0;
  nativeAxisFixtureState.afterPromptRead = (role) => {
    promptReads++;
    if (role !== 'event-extractor-factional') return;
    nativeAxisFixtureState.afterPromptRead = undefined;
    renameSync(file, path.join(f.root, 'chapters/.TEST-original-native'));
    writeFileSync(file, before.bytes!);
  };
  await expect(f.readCompletions()).rejects.toThrow();
  expect(promptReads).toBe(5);
  const after = readNativeConsumedFile(file, f.root);
  expect(after.bytes).toEqual(before.bytes);
  expect(after.source.sha256).toBe(before.source.sha256);
  expect(after.source.fingerprint!.ino).not.toBe(before.source.fingerprint!.ino);
  expect((await f.readUsage()).totalTokens).toBe(15);
  expect(f.calls).toBe(5);
});

it('native axis completion remains non-current after real proof succeeds but the reader final window replaces the chapter', async () => {
  const f = await createNativeAxisCompletionFixture();
  await f.start();
  const file = path.join(f.root, 'chapters', `${f.chapterId}.md`),
    bytes = readFileSync(file);
  let actualProof: DerivedAxisUsageNativeCompletions | undefined;
  const diagnostic = await readDerivedAxisUsage(f.readInput, {
    ...f.ports,
    readNativeSourceUpdateAxisCompletions: async (input) => {
      const proof = await f.ports.readNativeSourceUpdateAxisCompletions(input);
      actualProof = proof;
      // The only proof returned is the actual host result. Replace the file at
      // its delivery boundary before the consumer resumes its synchronous guards.
      renameSync(file, path.join(f.root, 'chapters/.TEST-original-reader'));
      writeFileSync(file, bytes);
      return proof;
    },
  });
  expect(actualProof?.steps).toHaveLength(5);
  expect(diagnostic.rows.every((row) => row.qualification === 'stale')).toBe(true);
  expect(diagnostic.gaps).toContain('source-not-current');
  expect(diagnostic.nativeUsage?.totalTokens).toBe(15);
  expect(f.calls).toBe(5);
});
