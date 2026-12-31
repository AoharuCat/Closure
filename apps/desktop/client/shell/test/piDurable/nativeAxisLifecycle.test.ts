// Consolidated M4 (nativeAxisColdRead, nativeAxisCompletion, nativeAxisFollowup,
// nativeAxisReadFinalWindow): zero mocks.
import {
  createNativeAxisCompletionFixture,
  disposeNativeAxisCompletionFixtures,
  nativeAxisFixtureState,
  type NativeAxisCompletionFixture,
} from '../fixtures/nativeAxisCompletionFixture';
import '../../main/ipc/modelGatewayIpc';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  readFileSync,
  realpathSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import * as yaml from 'yaml';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PiNativeOperationUsage } from '@closure/shared-contracts';
import { loadProject, saveProject } from '../../main/sync';
import {
  readDerivedAxisUsage,
  type DerivedAxisUsageNativeCompletions,
} from '../../main/db/derivedAxisUsage';
import { readNativeConsumedFile } from '@closure/storage-engine/fs/nativeConsumedFiles';
import {
  closeDialogueHostsForProject,
  nativeDialoguePorts,
} from '../../main/runtime/piDurable/dialogueHostRegistry';
import * as nativeHost from '../../main/runtime/piDurable/dialogueHost';
import * as nativeRuntime from '@closure/pi-runtime-host/runtime/piDurable/factory';
import { PiAdmissionAuthorityError } from '@closure/pi-runtime-host/runtime/piDurable/authority';
import { withNativeReadonlySnapshot } from '@closure/pi-runtime-host/runtime/piDurable/nativeReadonlySnapshot';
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

describe('nativeAxisColdRead', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await disposeNativeAxisCompletionFixtures();
  });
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
      diagnostic.rows.every(
        (row) => row.qualification === 'current' && row.accounting === 'settled',
      ),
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
});

describe('nativeAxisCompletion', () => {
  afterEach(disposeNativeAxisCompletionFixtures);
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
            db
              .prepare('SELECT record FROM entries WHERE id=?')
              .get(Number(proof.nativeEntryId)) as {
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
      diagnostic.rows.every(
        (row) => row.qualification === 'current' && row.accounting === 'settled',
      ),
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
    expect(before.byCallKey.flatMap((g) => g.attempts).some((a) => a.reservedTokens > 0)).toBe(
      true,
    );
    await expect(
      f.ports.startNativeSourceUpdate!({
        ...f.action,
        resumeActionId: 'TEST cannot replay unknown',
      }),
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
    writeFileSync(
      path.join(f.root, 'chapters', `${f.chapterId}.md`),
      'TEST changed actual chapter.',
    );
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
      (
        db.prepare('SELECT binding_json FROM closure_pi_bindings').all() as {
          binding_json: string;
        }[]
      )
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
});

describe('nativeAxisFollowup', () => {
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
      message:
        'admission-authority(policy-denied): native-operation-usage-domain-original-mismatch',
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
});

describe('nativeAxisReadFinalWindow', () => {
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
});
