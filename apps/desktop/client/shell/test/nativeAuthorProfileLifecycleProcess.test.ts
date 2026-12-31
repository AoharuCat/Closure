import { describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import {
  getAuthorProfilePath,
  profileFixture,
  profileBudgetFacts,
  profileDb,
} from './nativeAuthorProfileLifecycleFixture';
import { rmBestEffort } from './rmBestEffort';

const phase = process.env.NATIVE_PROFILE_CHILD_PHASE;
const project = process.env.NATIVE_PROFILE_CHILD_PROJECT;
const output = process.env.NATIVE_PROFILE_CHILD_OUTPUT;

describe.skipIf(!phase)('private native profile process phase', () => {
  it('runs the exact declared phase', async () => {
    if (!project || !output) throw new Error('private phase paths required');
    const producing = phase === 'produce' || phase === 'produce-second';
    const f = await profileFixture({
      project,
      seed: producing,
      note:
        producing && phase === 'produce-second' ? 'Second process note.' : 'First process note.',
      ...(phase === 'crash'
        ? {
            preSettle: () => {
              writeFileSync(
                output,
                JSON.stringify({
                  marker: 'after-profile-append-before-settle',
                  pid: process.pid,
                  versions: process.versions,
                  profile: readFileSync(getAuthorProfilePath(), 'utf8'),
                  budget: profileBudgetFacts(project),
                }),
              );
              process.kill(process.pid, 'SIGKILL');
            },
          }
        : {}),
    });
    const before = producing ? undefined : profileBudgetFacts(project);
    if (producing)
      expect((await f.host.ports.runNativeTurn(f.turn(), f.execute)).status).toBe('completed');
    const pending = await f.pending();
    if (phase === 'read-pending') {
      expect(pending).toHaveLength(1);
      expect(f.calls).toHaveLength(0);
      expect(profileBudgetFacts(project)).toEqual(before);
    }
    if (phase === 'apply' || phase === 'crash') {
      const proposal = pending[0].proposal;
      const input = {
        projectPath: project,
        proposalId: proposal.proposalId,
        proposalVersion: proposal.version,
        actionKey: phase,
      };
      expect(
        await f.host.authorApplication!.decide({
          ...input,
          decision: 'approved',
          selectedTargetIds: ['author_profile'],
        }),
      ).toMatchObject({ status: 'accepted' });
      if (phase === 'apply') {
        mkdirSync(dirname(f.profilePath), { recursive: true });
        writeFileSync(f.profilePath, 'An intervening process edit.\n');
      }
      expect(await f.host.authorApplication!.apply(input)).toMatchObject({ status: 'applied' });
      if (phase === 'crash') throw new Error('crash hook not reached');
    }
    if (phase === 'read-confirmed') {
      expect(pending).toHaveLength(0);
      expect(f.calls).toHaveLength(0);
      expect(profileBudgetFacts(project)).toEqual(before);
      expect(readFileSync(f.profilePath, 'utf8')).toContain('An intervening process edit.');
    }
    if (phase === 'recover') {
      expect(pending[0].targets[0].state).toBe('reconciliation-waiting');
      const proposal = pending[0].proposal;
      const bytes = readFileSync(f.profilePath);
      expect(
        await f.host.authorApplication!.apply({
          projectPath: project,
          proposalId: proposal.proposalId,
          proposalVersion: proposal.version,
          actionKey: 'crash',
        }),
      ).toMatchObject({ status: 'reconciliation-waiting' });
      expect(readFileSync(f.profilePath)).toEqual(bytes);
      expect(f.calls).toHaveLength(0);
      expect(profileBudgetFacts(project)).toEqual(before);
      expect(
        profileDb(project, (db) => db.prepare('SELECT status FROM closure_pi_occurrences').all()),
      ).toEqual([{ status: 'dispatching' }]);
    }
    writeFileSync(
      output,
      JSON.stringify({
        phase,
        pid: process.pid,
        versions: process.versions,
        pending,
        budget: profileBudgetFacts(project),
        calls: f.calls.length,
        ...(existsSync(f.profilePath) ? { profile: readFileSync(f.profilePath, 'utf8') } : {}),
      }),
    );
  });
});

describe.skipIf(!!phase)('native profile fresh-process recovery', () => {
  it('qualifies cold pending/confirmed and retains a real append-before-settle crash without re-drive', async () => {
    const root = mkdtempSync(join(tmpdir(), 'native-profile-process-'));
    const receipts: unknown[] = [];
    const sharedHome = process.env.HOME!;
    const first = join(root, 'first');
    const second = join(root, 'second');
    const evidencePath = join(root, 'profile-process-evidence.json');
    try {
      const run = async (mode: string, member: string, crash = false) => {
        const environmentRoot = join(root, mode);
        mkdirSync(environmentRoot, { recursive: true });
        const sharedXdgConfig = join(sharedHome, '.config');
        const sharedXdgData = join(sharedHome, '.local', 'share');
        mkdirSync(sharedXdgConfig, { recursive: true });
        mkdirSync(sharedXdgData, { recursive: true });
        const environment: NodeJS.ProcessEnv = {
          ...process.env,
          HOME: sharedHome,
          USERPROFILE: sharedHome,
          XDG_CONFIG_HOME: sharedXdgConfig,
          XDG_DATA_HOME: sharedXdgData,
          NATIVE_PROFILE_CHILD_PHASE: mode,
          NATIVE_PROFILE_CHILD_PROJECT: member,
          NATIVE_PROFILE_CHILD_OUTPUT: join(root, mode + '.json'),
          ELECTRON_RUN_AS_NODE: '1',
          VITEST_MAX_WORKERS: '1',
          CLOSURE_TEST_LANE: 'heavy',
        };
        for (const [name, folder] of [
          ['APPDATA', 'appdata'],
          ['LOCALAPPDATA', 'localappdata'],
          ['TEMP', 'temp'],
          ['TMP', 'temp'],
          ['TMPDIR', 'temp'],
          ['XDG_CACHE_HOME', 'cache'],
          ['XDG_STATE_HOME', 'state'],
        ]) {
          environment[name] = join(environmentRoot, folder);
          mkdirSync(environment[name]!, { recursive: true });
        }
        const child = spawn(
          process.execPath,
          [
            resolve(process.cwd(), '../../../../node_modules/vitest/vitest.mjs'),
            'run',
            'test/nativeAuthorProfileLifecycleProcess.test.ts',
            '--config',
            'vitest.config.ts',
            '--maxWorkers=1',
          ],
          { cwd: process.cwd(), env: environment, windowsHide: true },
        );
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk) => {
          stdout += String(chunk);
        });
        child.stderr.on('data', (chunk) => {
          stderr += String(chunk);
        });
        const timer = setTimeout(() => child.kill('SIGKILL'), 90_000);
        const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
          (resolve, reject) => {
            child.once('error', reject);
            child.once('exit', (code, signal) => resolve({ code, signal }));
          },
        ).finally(() => clearTimeout(timer));
        writeFileSync(join(root, mode + '.stdout.log'), stdout);
        writeFileSync(join(root, mode + '.stderr.log'), stderr);
        if (!existsSync(environment.NATIVE_PROFILE_CHILD_OUTPUT!)) {
          throw new Error(
            `child phase ${mode} exited (${JSON.stringify(exit)}) without output file:\n${stderr}\n${stdout}`,
          );
        }
        const raw = JSON.parse(readFileSync(environment.NATIVE_PROFILE_CHILD_OUTPUT!, 'utf8'));
        receipts.push({
          mode,
          pid: child.pid,
          environmentRoot,
          executable: process.execPath,
          exit,
          raw,
        });
        writeFileSync(evidencePath, JSON.stringify(receipts, null, 2));
        if (crash) {
          expect(exit.code).not.toBe(0);
          expect(raw.marker).toBe('after-profile-append-before-settle');
        } else expect(exit, stderr + stdout).toEqual({ code: 0, signal: null });
        return raw;
      };
      const original = await run('produce', first);
      const pending = await run('read-pending', first);
      expect(pending.pending[0].proposal).toEqual(original.pending[0].proposal);
      expect(pending.budget).toEqual(original.budget);
      await run('apply', first);
      const confirmed = await run('read-confirmed', first);
      expect(confirmed.profile.match(/First process note\./g)).toHaveLength(1);
      await run('produce-second', second);
      const killed = await run('crash', second, true);
      const recovered = await run('recover', second);
      expect(recovered.profile).toBe(killed.profile);
      expect(recovered.profile.match(/Second process note\./g)).toHaveLength(1);
      expect(recovered.budget).toEqual(killed.budget);
      expect(new Set((receipts as { pid: number }[]).map((row) => row.pid)).size).toBe(7);
    } finally {
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        rmBestEffort(root);
      }
    }
  }, 300_000);
});
