import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Json, ModelRef } from '@closure/shared-contracts';

vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveModel: (ref: ModelRef) => ({
      ...ref,
      protocol: 'openai-compatible',
      baseUrl: 'https://checkpoint-recovery.invalid',
      apiKey: 'synthetic-only',
    }),
    handleGenerateText: () => {
      throw new Error('unowned transport forbidden');
    },
    handleGenerateTextStream: () => {
      throw new Error('unowned transport forbidden');
    },
  })),
);

import { setTaskSlotResolver } from '@closure/desktop-agent';
import { _setModelConfigDirForTest } from '@closure/shell-core/config/configPathsAndSecrets';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import {
  AUTHOR_ABORT_RECOVERY_BINDING_HASH,
  findCurrentChapterRowInTx,
  sameCheckpointProjectPath,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeChapterCheckpointRecovery';
import { BetterSqliteAdapter } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { applyClosurePiHostSchema } from '@closure/pi-runtime-host/runtime/piDurable/hostSchema';
import { executeAuthorAbortChapterChainWithRecovery } from '../../main/runtime/piDurable/dialogueHost/ports/chapterCheckpointErrorPolicy';
import { createPlanPauseSupersedeFixture } from './fixtures/planPauseSupersedeFixture';

const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
  _setModelConfigDirForTest(null);
  setTaskSlotResolver(undefined);
});

async function abortAndVerifyFreshWrite(
  f: Awaited<ReturnType<typeof createPlanPauseSupersedeFixture>>,
  priorRunId: string,
  expectedRunId: string | undefined,
  turnId: string,
) {
  const emitted = vi.fn();
  const summary = await executeAuthorAbortChapterChainWithRecovery({
    projectPath: f.projectPath,
    sessionId: f.parent.id,
    ...(expectedRunId !== undefined ? { expectedRunId } : {}),
    cancelChapterOperation: (sid, projectPath, runId) =>
      f.runtime.cancelChapterOperation(sid, projectPath, runId),
    clearChainSnapshot: (sid) => f.runtime.clearChainSnapshot(sid),
    recoverCheckpoint: (req) => f.host.ports.recoverChapterCheckpointOnAuthorAbort!(req),
    emitAbortedSentinel: emitted,
    logger: { info: () => undefined, warn: () => undefined },
  });
  expect(summary.status).toBe('aborted');
  expect(summary.errors ?? []).toEqual([]);
  expect(emitted).toHaveBeenCalledTimes(1);
  expect(f.readCurrent()?.status).toBe('terminal');

  let cont: unknown = 'unset';
  let next: Awaited<ReturnType<typeof f.runChain>> | undefined;
  let nextErr: unknown;
  await f.runTurn(turnId, async (author) => {
    try {
      cont = await f.runtime.prepareChapterContinuation(f.parent.id, author.params, {
        sessionId: f.parent.id,
        ...author,
      });
      next = await f.runChain(author, 'Fresh chapter after author-abort recovery', ['brief']);
    } catch (err) {
      nextErr = err;
    }
    return 'Recovered.';
  });
  if (nextErr) throw nextErr;
  expect(cont).toBeUndefined();
  expect(next?.errors ?? []).toEqual([]);
  expect(next?.status).toBe('paused');
  expect(next?.runId).not.toBe(priorRunId);
}

describe('chapter checkpoint missing-current auto-heal, fail-closed guard, and explicit author-abort recovery', () => {
  it('auto-heals missing closure_pi_chapter_current to terminal when latest history is already completed', async () => {
    const f = await createPlanPauseSupersedeFixture(cleanup, { verdict: 'pass' });
    await f.runTurn('turn-1-completed-history', async (author) => {
      await f.runChain(author, 'Pause once to seed history', ['brief']);
      return 'Paused.';
    });
    const cur = f.readCurrent()!;
    const db = f.database();
    const row = db
      .prepare(
        'SELECT snapshot_json FROM closure_pi_chapter_checkpoints WHERE parent_session_id=? AND run_id=? AND revision=?',
      )
      .get(f.parent.id, cur.run_id, cur.revision) as { snapshot_json: string };
    const terminalSnap = {
      ...(JSON.parse(row.snapshot_json) as Record<string, unknown>),
      status: 'completed',
    };
    const terminalHash = canonicalJsonHash(terminalSnap as Json);
    db.prepare(
      'UPDATE closure_pi_chapter_checkpoints SET snapshot_json=?, snapshot_hash=? WHERE parent_session_id=? AND run_id=? AND revision=?',
    ).run(JSON.stringify(terminalSnap), terminalHash, f.parent.id, cur.run_id, cur.revision);
    db.prepare('DELETE FROM closure_pi_chapter_current WHERE parent_session_id=?').run(f.parent.id);
    f.runtime.clearChainSnapshot(f.parent.id);
    expect(f.readCurrent()).toBeUndefined();

    let cont: unknown = 'unset';
    let fresh: Awaited<ReturnType<typeof f.runChain>> | undefined;
    await f.runTurn('turn-2-after-auto-heal', async (author) => {
      cont = await f.runtime.prepareChapterContinuation(f.parent.id, author.params, {
        sessionId: f.parent.id,
        ...author,
      });
      fresh = await f.runChain(author, 'Fresh chapter after terminal history heal', ['brief']);
      return 'Fresh chain started.';
    });
    expect(cont).toBeUndefined();
    expect(fresh?.errors ?? []).toEqual([]);
    expect(fresh?.status).toBe('paused');
    expect(fresh?.runId).not.toBe(cur.run_id);
    expect(f.readCurrent()?.run_id).toBe(fresh?.runId);
  });

  it('keeps automatic write_chapter fail-closed on paused, error, or corrupt missing-current, and lets explicit author-abort recover cleanly', async () => {
    for (const mode of ['paused', 'error', 'corrupt-json'] as const) {
      const f = await createPlanPauseSupersedeFixture(cleanup, { verdict: 'pass' });
      await f.runTurn(`turn-1-missing-current-${mode}`, async (author) => {
        await f.runChain(author, 'Initial brief pause', ['brief']);
        return 'Paused.';
      });
      const cur = f.readCurrent()!;
      const db = f.database();
      if (mode === 'corrupt-json') {
        db.prepare(
          'UPDATE closure_pi_chapter_checkpoints SET snapshot_json=? WHERE parent_session_id=? AND run_id=? AND revision=?',
        ).run('{corrupt-json', f.parent.id, cur.run_id, cur.revision);
      } else if (mode === 'error') {
        const row = db
          .prepare(
            'SELECT snapshot_json FROM closure_pi_chapter_checkpoints WHERE parent_session_id=? AND run_id=? AND revision=?',
          )
          .get(f.parent.id, cur.run_id, cur.revision) as { snapshot_json: string };
        const errorSnap = {
          ...(JSON.parse(row.snapshot_json) as Record<string, unknown>),
          status: 'error',
          resumable: false,
        };
        const errorHash = canonicalJsonHash(errorSnap as Json);
        db.prepare(
          'UPDATE closure_pi_chapter_checkpoints SET snapshot_json=?, snapshot_hash=? WHERE parent_session_id=? AND run_id=? AND revision=?',
        ).run(JSON.stringify(errorSnap), errorHash, f.parent.id, cur.run_id, cur.revision);
      }
      db.prepare('DELETE FROM closure_pi_chapter_current WHERE parent_session_id=?').run(
        f.parent.id,
      );

      let autoErr: unknown;
      await f.runTurn(`turn-2-auto-blocked-${mode}`, async (author) => {
        try {
          await f.runtime.prepareChapterContinuation(f.parent.id, author.params, {
            sessionId: f.parent.id,
            ...author,
          });
        } catch (err) {
          autoErr = err;
        }
        return 'Blocked.';
      });
      expect(autoErr).toBeInstanceOf(Error);
      expect((autoErr as Error).message).toContain('native-chapter-checkpoint-current-unavailable');
      expect(f.readCurrent()).toBeUndefined();

      await abortAndVerifyFreshWrite(f, cur.run_id, cur.run_id, `turn-3-fresh-after-abort-${mode}`);
    }
  });

  it('seals corrupt/hash-mismatched current row even on expectedRunId mismatch while protecting healthy active runs', async () => {
    const f = await createPlanPauseSupersedeFixture(cleanup, { verdict: 'pass' });
    await f.runTurn('turn-1-corrupt-mismatch', async (author) => {
      await f.runChain(author, 'Initial brief pause', ['brief']);
      return 'Paused.';
    });
    const cur = f.readCurrent()!;
    const db = f.database();

    // Healthy active row MUST NOT be sealed when expectedRunId points to a different run.
    const refused = await f.host.ports.recoverChapterCheckpointOnAuthorAbort!({
      projectPath: f.projectPath,
      parentSessionId: f.parent.id,
      expectedRunId: 'foreign-active-run-id',
      cancelFailed: true,
    });
    expect(refused.sealed).toBe(false);
    expect(f.readCurrent()?.status).toBe('paused');

    // Once the paused checkpoint hash is corrupted, mismatched expectedRunId MUST still seal and recover
    // (and workbenchHistory must skip the superseded hash-corrupt paused row on the next write_chapter).
    db.prepare(
      'UPDATE closure_pi_chapter_checkpoints SET snapshot_hash=? WHERE parent_session_id=? AND run_id=? AND revision=?',
    ).run('0'.repeat(64), f.parent.id, cur.run_id, cur.revision);
    db.prepare(
      'UPDATE closure_pi_chapter_current SET snapshot_hash=? WHERE parent_session_id=?',
    ).run('0'.repeat(64), f.parent.id);

    await abortAndVerifyFreshWrite(
      f,
      cur.run_id,
      'run-newer-failed-attempt',
      'turn-2-fresh-after-hash-corrupt',
    );
  });

  it('cleans duplicate Windows case-variant closure_pi_chapter_current rows during explicit author-abort and normalizes path lookup', async () => {
    const adapter = BetterSqliteAdapter.open(':memory:');
    cleanup.push(async () => {
      await adapter.close();
    });
    adapter.transactionSync((tx) => {
      applyClosurePiHostSchema(tx, 0);
      const upperPath = process.platform === 'win32' ? 'C:\\Projects\\MyNovel' : '/tmp/MyNovel';
      const variantPath = process.platform === 'win32' ? 'c:\\projects\\mynovel' : '/tmp/MyNovel';
      expect(sameCheckpointProjectPath(upperPath, variantPath)).toBe(true);
      tx.runSync(
        "INSERT INTO closure_pi_chapter_current VALUES(?,?,?,?,?,'paused',NULL)",
        upperPath,
        'parent-sess-case',
        'run-case-1',
        1,
        'hash-1',
      );
      const found = findCurrentChapterRowInTx(tx, variantPath, 'parent-sess-case');
      expect(found?.run_id).toBe('run-case-1');
      expect(found?.status).toBe('paused');
    });

    if (process.platform !== 'win32') return;
    const f = await createPlanPauseSupersedeFixture(cleanup, { verdict: 'pass' });
    await f.runTurn('turn-1-win-dup', async (author) => {
      await f.runChain(author, 'Seed checkpoint for duplicate-case cleanup', ['brief']);
      return 'Paused.';
    });
    const cur = f.readCurrent()!;
    const db = f.database();
    const flipped =
      f.projectPath[0] === f.projectPath[0]!.toUpperCase()
        ? f.projectPath[0]!.toLowerCase() + f.projectPath.slice(1)
        : f.projectPath[0]!.toUpperCase() + f.projectPath.slice(1);
    expect(flipped).not.toBe(f.projectPath);
    expect(sameCheckpointProjectPath(flipped, f.projectPath)).toBe(true);

    db.prepare(
      "INSERT INTO closure_pi_chapter_current(project_path,parent_session_id,run_id,revision,snapshot_hash,status,claim_id) VALUES(?,?,?,?,?,'paused',NULL)",
    ).run(flipped, f.parent.id, 'run-stale-case-variant', 1, '1'.repeat(64));
    const dupCountBefore = (
      db
        .prepare('SELECT COUNT(*) AS cnt FROM closure_pi_chapter_current WHERE parent_session_id=?')
        .get(f.parent.id) as { cnt: number }
    ).cnt;
    expect(dupCountBefore).toBe(2);

    await abortAndVerifyFreshWrite(f, cur.run_id, cur.run_id, 'turn-2-fresh-after-win-dup');
    const rowCountAfter = (
      db
        .prepare('SELECT COUNT(*) AS cnt FROM closure_pi_chapter_current WHERE parent_session_id=?')
        .get(f.parent.id) as { cnt: number }
    ).cnt;
    expect(rowCountAfter).toBe(1);
  });

  it('seals terminal aborted checkpoint rejected by readExplicitAbortHistory (revision === 1) even when cancelChapterOperation succeeds idempotently', async () => {
    const f = await createPlanPauseSupersedeFixture(cleanup, { verdict: 'pass' });
    await f.runTurn('turn-1-terminal-aborted-rev1', async (author) => {
      await f.runChain(author, 'Seed revision 1 checkpoint', ['brief']);
      return 'Paused.';
    });
    const cur = f.readCurrent()!;
    const db = f.database();
    // Collapse checkpoint history to a single revision === 1 terminal aborted row so readExplicitAbortHistory rejects it.
    db.prepare(
      'DELETE FROM closure_pi_chapter_checkpoints WHERE parent_session_id=? AND run_id=? AND revision > 1',
    ).run(f.parent.id, cur.run_id);
    const row = db
      .prepare(
        'SELECT snapshot_json FROM closure_pi_chapter_checkpoints WHERE parent_session_id=? AND run_id=? AND revision=1',
      )
      .get(f.parent.id, cur.run_id) as { snapshot_json: string };
    const abortedSnap = {
      ...(JSON.parse(row.snapshot_json) as Record<string, unknown>),
      status: 'aborted',
      resumable: false,
    };
    const abortedHash = canonicalJsonHash(abortedSnap as Json);
    db.prepare(
      'UPDATE closure_pi_chapter_checkpoints SET snapshot_json=?, snapshot_hash=? WHERE parent_session_id=? AND run_id=? AND revision=1',
    ).run(JSON.stringify(abortedSnap), abortedHash, f.parent.id, cur.run_id);
    db.prepare(
      "UPDATE closure_pi_chapter_current SET revision=1, snapshot_hash=?, status='terminal', claim_id=NULL WHERE parent_session_id=?",
    ).run(abortedHash, f.parent.id);
    f.runtime.clearChainSnapshot(f.parent.id);
    expect(f.readCurrent()?.revision).toBe(1);

    // Fresh automatic write_chapter trips native-chapter-checkpoint-terminal because revision < 2.
    let autoErr: unknown;
    await f.runTurn('turn-2-blocked-terminal-rev1', async (author) => {
      try {
        await f.runtime.prepareChapterContinuation(f.parent.id, author.params, {
          sessionId: f.parent.id,
          ...author,
        });
      } catch (err) {
        autoErr = err;
      }
      return 'Blocked.';
    });
    expect(autoErr).toBeInstanceOf(Error);
    expect((autoErr as Error).message).toContain('native-chapter-checkpoint-terminal');

    // Explicit author abort with idempotent (non-throwing) cancelChapterOperation must seal tombstone.
    const cancelSpy = vi.fn(async (sid: string, projectPath: string, runId?: string) => {
      await f.runtime.cancelChapterOperation(sid, projectPath, runId);
    });
    const emitted = vi.fn();
    const summary = await executeAuthorAbortChapterChainWithRecovery({
      projectPath: f.projectPath,
      sessionId: f.parent.id,
      cancelChapterOperation: cancelSpy,
      clearChainSnapshot: (sid) => f.runtime.clearChainSnapshot(sid),
      recoverCheckpoint: (req) => f.host.ports.recoverChapterCheckpointOnAuthorAbort!(req),
      emitAbortedSentinel: emitted,
      logger: { info: () => undefined, warn: () => undefined },
    });
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(summary.status).toBe('aborted');
    expect(summary.errors ?? []).toEqual([]);
    expect(emitted).toHaveBeenCalledTimes(1);

    const sealedCur = f.readCurrent()!;
    expect(sealedCur.status).toBe('terminal');
    expect(sealedCur.revision).toBeGreaterThan(1);
    const sealedRow = db
      .prepare(
        'SELECT binding_hash FROM closure_pi_chapter_checkpoints WHERE parent_session_id=? AND run_id=? AND revision=?',
      )
      .get(f.parent.id, sealedCur.run_id, sealedCur.revision) as { binding_hash: string };
    expect(sealedRow.binding_hash).toBe(AUTHOR_ABORT_RECOVERY_BINDING_HASH);

    // Subsequent readNativeChapterCheckpoint / prepareChapterContinuation + fresh write_chapter succeeds.
    let cont: unknown = 'unset';
    let next: Awaited<ReturnType<typeof f.runChain>> | undefined;
    await f.runTurn('turn-3-fresh-after-rev1-aborted-recovery', async (author) => {
      cont = await f.runtime.prepareChapterContinuation(f.parent.id, author.params, {
        sessionId: f.parent.id,
        ...author,
      });
      next = await f.runChain(author, 'Fresh chapter after rev1 aborted tombstone', ['brief']);
      return 'Recovered.';
    });
    expect(cont).toBeUndefined();
    expect(next?.errors ?? []).toEqual([]);
    expect(next?.status).toBe('paused');
    expect(next?.runId).not.toBe(cur.run_id);
  });
});
