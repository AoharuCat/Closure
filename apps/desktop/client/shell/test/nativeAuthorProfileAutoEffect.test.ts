import { describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import {
  profileAutoHooks,
  profileBudgetFacts,
  profileDb,
  profileFixture,
  profileHosts,
} from './nativeAuthorProfileLifecycleFixture';
import { archiveProject, ensureProject } from '@closure/storage-engine/db/projectRepository';
import { formatAuthorProfileEntry } from '../main/ipc/toolHandlers/authorProfileHandlers';

const leaves = (project: string) =>
  profileDb(project, (db) =>
    db
      .prepare("SELECT * FROM closure_pi_occurrences WHERE origin='native-author-profile-auto'")
      .all(),
  ) as { status: string; result_json: string; authority_json: string; occurrence_key: string }[];

describe('native author profile auto effect', () => {
  it('reuses one confirmed leaf/date for the same running pi.tool before publication across a day boundary', async () => {
    let at = new Date(2026, 9, 9, 23, 59).getTime();
    const f = await profileFixture({
      autoApply: true,
      note: '## One original observation',
      now: () => at,
      initialProfile: 'An author edit survives.\n',
    });
    const initialAt = at;
    const result = await f.host.ports.runNativeTurn(f.turn(), async (call) => {
      const original = profileBudgetFacts(f.project);
      const calls = f.calls.length;
      const first = await f.execute(call);
      expect(first.metadata).toMatchObject({
        applied: true,
        profileReceipt: { acceptedAtMs: initialAt, writer: 'appendAuthorProfileNote' },
      });
      const marker = leaves(f.project);
      expect(marker).toHaveLength(1);
      expect(marker[0].status).toBe('confirmed');
      const stored = JSON.parse(marker[0].result_json);
      const bytes = readFileSync(f.profilePath, 'utf8');
      at += 86400000;
      const second = await f.execute(call);
      expect(second).toEqual(first);
      expect(second).toEqual(stored);
      expect(readFileSync(f.profilePath, 'utf8')).toBe(bytes);
      expect(bytes).toBe(
        'An author edit survives.\n\n' +
          formatAuthorProfileEntry('\\#\\# One original observation', new Date(initialAt)),
      );
      expect(leaves(f.project)).toEqual(marker);
      expect(profileBudgetFacts(f.project)).toEqual(original);
      expect(f.calls).toHaveLength(calls);
      const authorities = profileDb(f.project, (db) =>
        db
          .prepare(
            "SELECT * FROM closure_pi_authority WHERE scope='session' AND scope_id LIKE '%author-profile-auto%'",
          )
          .all(),
      );
      expect(authorities).toHaveLength(1);
      return first;
    });
    expect(result.status).toBe('completed');
  });

  it('retains an append-before-settlement unknown and refuses same live delivery, cold replay and another archived member', async () => {
    const f = await profileFixture({
      autoApply: true,
      preSettle: () => {
        throw new Error('private post-append pre-settle loss');
      },
    });
    let savedCall: Parameters<typeof f.execute>[0] | undefined;
    await f.host.ports.runNativeTurn(f.turn(), async (call) => {
      savedCall = call;
      const first = await f.execute(call);
      expect(first.metadata).toMatchObject({ ok: false, profileEffect: 'unknown' });
      const bytes = readFileSync(f.profilePath);
      const facts = profileBudgetFacts(f.project);
      const calls = f.calls.length;
      expect(leaves(f.project)).toHaveLength(1);
      expect(leaves(f.project)[0].status).toBe('unknown');
      expect(JSON.parse(leaves(f.project)[0].result_json).metadata.profileReceipt).toMatchObject({
        writer: 'appendAuthorProfileNote',
        filePath: f.profilePath,
      });
      expect(
        profileDb(f.project, (db) =>
          db
            .prepare(
              "SELECT evidence_json FROM closure_pi_occurrences WHERE origin='native-author-profile-auto'",
            )
            .get(),
        ),
      ).toMatchObject({ evidence_json: expect.stringContaining('native-author-profile-append') });
      const repeat = await f.execute(call);
      expect(JSON.stringify(repeat)).toContain('shared-auto-leaf-unresolved');
      expect(readFileSync(f.profilePath)).toEqual(bytes);
      expect(profileBudgetFacts(f.project)).toEqual(facts);
      expect(f.calls).toHaveLength(calls);
      return first;
    });
    const bytes = readFileSync(f.profilePath);
    const facts = profileBudgetFacts(f.project);
    await f.host.close();
    profileHosts.delete(f.project);
    archiveProject(f.project);
    const cold = await profileFixture({ project: f.project, seed: false });
    const repeat = await cold.execute(savedCall!);
    expect(repeat.metadata).toMatchObject({ ok: false });
    expect(cold.calls).toHaveLength(0);
    expect(readFileSync(f.profilePath)).toEqual(bytes);
    expect(profileBudgetFacts(f.project)).toEqual(facts);
    const other = await profileFixture({ autoApply: true, note: 'Other project observation' });
    await other.host.ports.runNativeTurn(other.turn(), async (call) => {
      const facts = profileBudgetFacts(other.project);
      const calls = other.calls.length;
      const rejected = await other.execute(call);
      expect(JSON.stringify(rejected)).toContain('shared-auto-leaf-unresolved');
      expect(readFileSync(other.profilePath)).toEqual(bytes);
      expect(leaves(other.project)).toHaveLength(0);
      expect(profileBudgetFacts(other.project)).toEqual(facts);
      expect(other.calls).toHaveLength(calls);
      return rejected;
    });
  });

  it('rejects changed effective arguments for the original live call before any append/leaf/budget', async () => {
    const f = await profileFixture({ autoApply: true });
    await f.host.ports.runNativeTurn(f.turn(), async (call) => {
      const facts = profileBudgetFacts(f.project);
      const calls = f.calls.length;
      const rejected = await f.execute({
        ...call,
        args: { ...(call.args as object), note: 'Substituted observation' },
      });
      expect(JSON.stringify(rejected)).toContain('live-call-arguments-mismatch');
      expect(existsSync(f.profilePath)).toBe(false);
      expect(leaves(f.project)).toHaveLength(0);
      expect(profileBudgetFacts(f.project)).toEqual(facts);
      expect(f.calls).toHaveLength(calls);
      return rejected;
    });
  });

  it.each([
    'cancel',
    'role',
    'model',
    'source',
    'policy',
    'attempt-unknown',
    'attempt-unsettled',
    'attempt-violation',
    'attempt-missing-hold',
  ])('requalifies %s after HOME qualification at the queued native adapter', async (kind) => {
    const f = await profileFixture({ autoApply: true });
    const cleanup = new AbortController();
    let afterFault: ReturnType<typeof profileBudgetFacts>;
    profileAutoHooks.set(f.project, {
      beforeAdapter: (project) => {
        profileDb(project, (db) => {
          if (kind === 'cancel')
            db.prepare(
              "UPDATE closure_pi_authority SET cancel_generation=cancel_generation+1 WHERE scope='conversation'",
            ).run();
          if (kind === 'role')
            db.prepare(
              "UPDATE closure_pi_authority SET role='foreign-role' WHERE scope='conversation'",
            ).run();
          if (kind === 'model')
            db.prepare(
              "UPDATE closure_pi_authority SET model_json=json_set(model_json,'$.modelId','foreign-model') WHERE scope='conversation'",
            ).run();
          if (kind === 'source')
            db.prepare(
              "UPDATE closure_pi_authority SET revisions_json=json_set(revisions_json,'$.source','foreign-source') WHERE scope='conversation'",
            ).run();
          if (kind === 'policy')
            db.prepare(
              "UPDATE closure_pi_authority SET permissions_json='[\"readonly\"]' WHERE scope='conversation'",
            ).run();
          if (kind === 'attempt-unknown')
            db.prepare(
              "UPDATE closure_pi_attempts SET status='unknown' WHERE status='settled'",
            ).run();
          if (kind.startsWith('attempt-') && kind !== 'attempt-unknown') {
            const row = db
              .prepare(
                "SELECT attempt_id,outcome_json FROM closure_pi_attempts WHERE status='settled' LIMIT 1",
              )
              .get() as { attempt_id: string; outcome_json: string };
            const outcome = JSON.parse(row.outcome_json);
            if (kind === 'attempt-missing-hold') delete outcome.runBudget;
            if (kind === 'attempt-unsettled') delete outcome.runBudget.settledTokens;
            if (kind === 'attempt-violation')
              outcome.runBudget.violation = {
                actualTokens: outcome.runBudget.reservedTokens + 1,
                reservedTokens: outcome.runBudget.reservedTokens,
                atMs: Date.now(),
              };
            db.prepare('UPDATE closure_pi_attempts SET outcome_json=? WHERE attempt_id=?').run(
              JSON.stringify(outcome),
              row.attempt_id,
            );
          }
        });
        afterFault = profileBudgetFacts(project);
      },
    });
    await f.host.ports.runNativeTurn(f.turn({ abort: cleanup.signal }), async (call) => {
      try {
        const calls = f.calls.length;
        const refused = await f.execute(call);
        expect(refused.metadata).toMatchObject({ ok: false, profileEffect: 'not-started' });
        expect(String(refused.metadata?.error)).toMatch(
          /native-one-shot-original|native-profile-auto/,
        );
        expect(existsSync(f.profilePath)).toBe(false);
        expect(leaves(f.project)).toHaveLength(0);
        expect(profileBudgetFacts(f.project)).toEqual(afterFault!);
        expect(f.calls).toHaveLength(calls);
        return refused;
      } finally {
        cleanup.abort();
      }
    });
  });

  it('checks original cancellation immediately before the append and settles a positive no-effect refusal', async () => {
    const f = await profileFixture({ autoApply: true });
    const cleanup = new AbortController();
    let facts: ReturnType<typeof profileBudgetFacts>;
    profileAutoHooks.set(f.project, {
      beforeAppend: (project) => {
        profileDb(project, (db) =>
          db
            .prepare(
              "UPDATE closure_pi_authority SET cancel_generation=cancel_generation+1 WHERE scope='conversation'",
            )
            .run(),
        );
        facts = profileBudgetFacts(project);
      },
    });
    await f.host.ports.runNativeTurn(f.turn({ abort: cleanup.signal }), async (call) => {
      try {
        const refused = await f.execute(call);
        expect(refused.metadata).toMatchObject({ ok: false, profileEffect: 'not-started' });
        expect(existsSync(f.profilePath)).toBe(false);
        expect(leaves(f.project)[0].status).toBe('failed-no-effect');
        expect(profileBudgetFacts(f.project)).toEqual(facts!);
        return refused;
      } finally {
        cleanup.abort();
      }
    });
  });

  it('invokes the effect-before-settle diagnostic only after a successful append', async () => {
    const cleanup = new AbortController();
    let observed = 0;
    const f = await profileFixture({
      autoApply: true,
      preSettle: () => {
        observed++;
        throw new Error('zero-effect diagnostic must not run');
      },
    });
    profileAutoHooks.set(f.project, {
      beforeAppend: (project) =>
        profileDb(project, (db) =>
          db
            .prepare(
              "UPDATE closure_pi_authority SET cancel_generation=cancel_generation+1 WHERE scope='conversation'",
            )
            .run(),
        ),
    });
    await f.host.ports.runNativeTurn(f.turn({ abort: cleanup.signal }), async (call) => {
      try {
        const result = await f.execute(call);
        expect(observed).toBe(0);
        expect(existsSync(f.profilePath)).toBe(false);
        expect(result.metadata).toMatchObject({ ok: false, profileEffect: 'not-started' });
        expect(leaves(f.project)[0].status).toBe('failed-no-effect');
        return result;
      } finally {
        cleanup.abort();
      }
    });
  });

  it.each(['prepared', 'dispatching', 'unknown'])(
    'never re-drives its own %s leaf even with the original still-running task',
    async (status) => {
      const f = await profileFixture({ autoApply: true });
      await f.host.ports.runNativeTurn(f.turn(), async (call) => {
        const first = await f.execute(call);
        expect(first.metadata).toMatchObject({ applied: true });
        const bytes = readFileSync(f.profilePath);
        profileDb(f.project, (db) =>
          db
            .prepare(
              "UPDATE closure_pi_occurrences SET status=? WHERE origin='native-author-profile-auto'",
            )
            .run(status),
        );
        const facts = profileBudgetFacts(f.project);
        const calls = f.calls.length;
        const repeat = await f.execute(call);
        expect(JSON.stringify(repeat)).toContain('shared-auto-leaf-unresolved');
        expect(readFileSync(f.profilePath)).toEqual(bytes);
        expect(leaves(f.project)[0].status).toBe(status);
        expect(profileBudgetFacts(f.project)).toEqual(facts);
        expect(f.calls).toHaveLength(calls);
        return repeat;
      });
    },
  );

  it.each([
    'changed-home',
    'profile-directory',
    'missing-member',
    'unreadable-member',
    'ambiguous-member',
    'exhausted-registry',
    'contention',
  ])('refuses %s in the finite shared HOME scope before any append', async (kind) => {
    const f = await profileFixture({ autoApply: true });
    let other: Awaited<ReturnType<typeof profileFixture>> | undefined;
    if (kind === 'unreadable-member') {
      other = await profileFixture();
      await other.host.ports.runNativeTurn(other.turn(), other.execute);
      await other.host.close();
      profileHosts.delete(other.project);
      const file = join(other.project, '.closure', 'runtime', 'pi-durable.sqlite');
      writeFileSync(file + '.preimage', readFileSync(file));
      writeFileSync(file, 'invalid private native SQLite');
    }
    if (kind === 'missing-member') {
      const project = mkdtempSync(join(tmpdir(), 'native-profile-missing-member-'));
      ensureProject({
        name: 'Missing native fixture',
        type: 'novel',
        localFingerprint: project,
        path: project,
      });
    }
    if (kind === 'ambiguous-member')
      ensureProject({
        name: 'Alias fixture',
        type: 'novel',
        localFingerprint: 'private-alias',
        path: f.project + '/.',
      });
    if (kind === 'exhausted-registry')
      for (let i = 0; i < 512; i++)
        ensureProject({
          name: 'Finite exhaustion fixture',
          type: 'novel',
          localFingerprint: `private-${i}`,
          path: join(f.project, 'uninitialized', String(i)),
        });
    if (kind === 'profile-directory') mkdirSync(f.profilePath, { recursive: true });
    await f.host.ports.runNativeTurn(f.turn(), async (call) => {
      const facts = profileBudgetFacts(f.project);
      const calls = f.calls.length;
      const originalHome = process.env.HOME;
      const originalUser = process.env.USERPROFILE;
      let exclusion: Database.Database | undefined;
      try {
        if (kind === 'changed-home') {
          const changed = mkdtempSync(join(tmpdir(), 'native-profile-changed-home-'));
          process.env.HOME = process.env.USERPROFILE = changed;
        }
        if (kind === 'contention') {
          exclusion = new Database(join(homedir(), '.closure', 'data', 'projects.db'), {
            fileMustExist: true,
            timeout: 0,
          });
          exclusion.exec('BEGIN IMMEDIATE');
        }
        const refused = await f.execute(call);
        expect(refused.metadata).toMatchObject({ ok: false, profileEffect: 'not-started' });
        const expected = {
          'changed-home': 'home-target-mismatch',
          'profile-directory': 'target-file-kind-unsupported',
          'missing-member': 'native-member-history-missing',
          'unreadable-member': 'native-member-history-unreadable',
          'ambiguous-member': 'registry-member-ambiguous',
          'exhausted-registry': 'registry-census-window-unsupported',
          contention: 'registry-exclusion-unavailable',
        }[kind];
        expect(String(refused.metadata?.error)).toContain(expected);
        expect(leaves(f.project)).toHaveLength(0);
        expect(profileBudgetFacts(f.project)).toEqual(facts);
        expect(f.calls).toHaveLength(calls);
        if (kind !== 'profile-directory') expect(existsSync(f.profilePath)).toBe(false);
        return refused;
      } finally {
        if (exclusion) {
          exclusion.exec('ROLLBACK');
          exclusion.close();
        }
        process.env.HOME = originalHome;
        process.env.USERPROFILE = originalUser;
      }
    });
  });

  it.each(['permission-removed', 'authority-missing'])(
    'does not reconstruct %s for a confirmed original effect',
    async (kind) => {
      const f = await profileFixture({ autoApply: true });
      await f.host.ports.runNativeTurn(f.turn(), async (call) => {
        const first = await f.execute(call);
        expect(first.metadata).toMatchObject({ applied: true });
        const bytes = readFileSync(f.profilePath);
        profileDb(f.project, (db) =>
          kind === 'authority-missing'
            ? db
                .prepare(
                  "DELETE FROM closure_pi_authority WHERE scope='session' AND scope_id LIKE '%author-profile-auto%'",
                )
                .run()
            : db
                .prepare(
                  "UPDATE closure_pi_authority SET permissions_json='[]' WHERE scope='session' AND scope_id LIKE '%author-profile-auto%'",
                )
                .run(),
        );
        const authority = profileDb(f.project, (db) =>
          db
            .prepare(
              "SELECT * FROM closure_pi_authority WHERE scope='session' AND scope_id LIKE '%author-profile-auto%'",
            )
            .all(),
        );
        const facts = profileBudgetFacts(f.project);
        const calls = f.calls.length;
        const rejected = await f.execute(call);
        expect(rejected.metadata).toMatchObject({ ok: false });
        expect(readFileSync(f.profilePath)).toEqual(bytes);
        expect(
          profileDb(f.project, (db) =>
            db
              .prepare(
                "SELECT * FROM closure_pi_authority WHERE scope='session' AND scope_id LIKE '%author-profile-auto%'",
              )
              .all(),
          ),
        ).toEqual(authority);
        expect(profileBudgetFacts(f.project)).toEqual(facts);
        expect(f.calls).toHaveLength(calls);
        return rejected;
      });
    },
  );

  it('refuses a suggested Apply after its actual native tool-result publication is lost', async () => {
    const f = await profileFixture();
    await f.host.ports.runNativeTurn(f.turn(), f.execute);
    const [candidate] = await f.pending();
    expect(candidate).toBeDefined();
    const proposal = candidate.proposal;
    const input = {
      projectPath: f.project,
      proposalId: proposal.proposalId,
      proposalVersion: proposal.version,
      actionKey: 'private-publication-loss',
    };
    expect(
      await f.host.authorApplication!.decide({
        ...input,
        decision: 'approved',
        selectedTargetIds: ['author_profile'],
      }),
    ).toMatchObject({ status: 'accepted' });
    const source = proposal.sourceRefs[0];
    if (source.kind !== 'native-tool')
      throw new Error('native profile publication source required');
    profileDb(f.project, (db) => {
      const row = db.prepare('SELECT record FROM tasks WHERE id=?').get(source.toolTaskId) as {
        record: string;
      };
      const task = JSON.parse(row.record);
      task.state.outcome.result.entryId = 999999999;
      db.prepare('UPDATE tasks SET record=? WHERE id=?').run(
        JSON.stringify(task),
        source.toolTaskId,
      );
    });
    const facts = profileBudgetFacts(f.project);
    const calls = f.calls.length;
    const result = await f.host.authorApplication!.apply(input);
    expect(result.status).toBe('rejected');
    if (result.status === 'rejected') {
      expect(result.reason).toMatch(/^proposal-/);
      console.info('private-profile-missing-publication', JSON.stringify(result));
    }
    expect(existsSync(f.profilePath)).toBe(false);
    expect(profileBudgetFacts(f.project)).toEqual(facts);
    expect(f.calls).toHaveLength(calls);
  });
});
