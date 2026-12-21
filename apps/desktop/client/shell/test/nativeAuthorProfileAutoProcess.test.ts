import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import {
  profileBudgetFacts,
  profileDb,
  profileFixture,
  requirePrivateHome,
} from './nativeAuthorProfileLifecycleFixture';

const vitestPackagePath = createRequire(import.meta.url).resolve('vitest/package.json');
const vitestPackage = JSON.parse(readFileSync(vitestPackagePath, 'utf8')) as {
  bin: { vitest: string };
};
const vitestEntry = resolve(dirname(vitestPackagePath), vitestPackage.bin.vitest);
const phase = process.env.NATIVE_PROFILE_AUTO_PHASE;
const leaf = (project: string) =>
  profileDb(project, (db) =>
    db
      .prepare(
        "SELECT occurrence_key,status FROM closure_pi_occurrences WHERE origin='native-author-profile-auto'",
      )
      .all(),
  );

describe('profile auto process boundary', () => {
  it.skipIf(!phase)('auto-child-phase', async () => {
    requirePrivateHome();
    const root = process.env.NATIVE_PROFILE_AUTO_ROOT!;
    const project = process.env.NATIVE_PROFILE_CHILD_PROJECT!;
    const output = join(root, phase + '.json');
    if (phase === 'crash') {
      let liveCall: Parameters<Awaited<ReturnType<typeof profileFixture>>['execute']>[0];
      const f = await profileFixture({
        project,
        autoApply: true,
        note: 'One process-bound original auto note.',
        preSettle: () => {
          writeFileSync(
            output,
            JSON.stringify({
              pid: process.pid,
              call: liveCall,
              profile: readFileSync(f.profilePath, 'utf8'),
              facts: profileBudgetFacts(project),
              leaves: leaf(project),
              calls: f.calls.length,
            }),
          );
          process.kill(process.pid, 'SIGKILL');
        },
      });
      await f.host.ports.runNativeTurn(f.turn(), async (call) => {
        liveCall = call;
        return f.execute(call);
      });
      throw new Error('private crash marker did not kill the owned worker');
    }
    const crashed = JSON.parse(readFileSync(join(root, 'crash.json'), 'utf8'));
    if (phase === 'cold') {
      const f = await profileFixture({ project, seed: false, autoApply: true });
      const result = await f.execute(crashed.call);
      expect(result.metadata).toMatchObject({ ok: false });
      expect(f.calls).toHaveLength(0);
      expect(readFileSync(f.profilePath, 'utf8')).toBe(crashed.profile);
      expect(profileBudgetFacts(project)).toEqual(crashed.facts);
      expect(leaf(project)).toEqual(crashed.leaves);
      writeFileSync(
        output,
        JSON.stringify({
          pid: process.pid,
          result,
          profile: readFileSync(f.profilePath, 'utf8'),
          facts: profileBudgetFacts(project),
          leaves: leaf(project),
          calls: f.calls.length,
        }),
      );
      return;
    }
    if (phase === 'other') {
      const f = await profileFixture({ project: join(root, 'other-project'), autoApply: true });
      await f.host.ports.runNativeTurn(f.turn(), async (call) => {
        const facts = profileBudgetFacts(f.project);
        const calls = f.calls.length;
        const result = await f.execute(call);
        expect(JSON.stringify(result)).toContain('shared-auto-leaf-unresolved');
        expect(leaf(f.project)).toEqual([]);
        expect(f.calls).toHaveLength(calls);
        expect(profileBudgetFacts(f.project)).toEqual(facts);
        expect(readFileSync(f.profilePath, 'utf8')).toBe(crashed.profile);
        expect(profileBudgetFacts(project)).toEqual(crashed.facts);
        writeFileSync(
          output,
          JSON.stringify({
            pid: process.pid,
            result,
            profile: readFileSync(f.profilePath, 'utf8'),
            originalFacts: profileBudgetFacts(project),
            originalLeaves: leaf(project),
            otherEffectLeaves: leaf(f.project),
            callsBeforeEffect: calls,
            callsAfterEffect: f.calls.length,
          }),
        );
        return result;
      });
      return;
    }
    throw new Error('unsupported private child phase');
  });

  it.skipIf(Boolean(phase))(
    'retains a real append-before-settle process death and denies fresh-process re-drive',
    () => {
      requirePrivateHome();
      const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'native-profile-auto-process-')));
      const project = join(root, 'original-project');
      for (const name of ['home', 'temp', 'appdata', 'localappdata', 'cache', 'state'])
        mkdirSync(join(root, name), { recursive: true });
      writeFileSync(
        join(root, 'home', '.native-profile-fixture-owned'),
        'native-profile-fixture-only',
      );
      const runs: {
        phase: string;
        pid: number | undefined;
        status: number | null;
        signal: NodeJS.Signals | null;
      }[] = [];
      for (const childPhase of ['crash', 'cold', 'other']) {
        const env = {
          ...process.env,
          NATIVE_PROFILE_AUTO_PHASE: childPhase,
          NATIVE_PROFILE_AUTO_ROOT: root,
          NATIVE_PROFILE_CHILD_PROJECT: project,
          HOME: join(root, 'home'),
          USERPROFILE: join(root, 'home'),
          TEMP: join(root, 'temp'),
          TMP: join(root, 'temp'),
          TMPDIR: join(root, 'temp'),
          APPDATA: join(root, 'appdata'),
          LOCALAPPDATA: join(root, 'localappdata'),
          XDG_CACHE_HOME: join(root, 'cache'),
          XDG_STATE_HOME: join(root, 'state'),
          XDG_CONFIG_HOME: join(root, 'appdata'),
          XDG_DATA_HOME: join(root, 'localappdata'),
          ELECTRON_CACHE: join(root, 'cache'),
          npm_config_cache: join(root, 'cache'),
          VITEST_MAX_WORKERS: '1',
          CLOSURE_TEST_LANE: 'heavy',
        };
        const args = [
          vitestEntry,
          'run',
          '--config',
          'vitest.config.ts',
          '--maxWorkers=1',
          'test/nativeAuthorProfileAutoProcess.test.ts',
          '-t',
          'auto-child-phase',
          '--reporter=json',
          '--outputFile',
          join(root, childPhase + '.vitest.json'),
        ];
        // Existing private bytes are captured before reopening or testing another registered producer.
        for (const file of [
          join(root, 'home', '.closure', 'author_profile.md'),
          join(root, 'home', '.closure', 'data', 'projects.db'),
          join(root, 'appdata', 'closure', 'author_profile.md'),
          join(root, 'localappdata', 'closure', 'data', 'projects.db'),
          ...['pi-durable.sqlite', 'pi-durable.sqlite-wal', 'pi-durable.sqlite-shm'].map((name) =>
            join(project, '.closure', 'runtime', name),
          ),
        ]) {
          if (existsSync(file)) {
            const destination = join(root, 'preimages', childPhase, file.replace(/[:\\/]/g, '_'));
            mkdirSync(join(root, 'preimages', childPhase), { recursive: true });
            writeFileSync(destination, readFileSync(file));
          }
        }
        writeFileSync(
          join(root, childPhase + '.pre-effect.json'),
          JSON.stringify({
            executable: process.execPath,
            args,
            cwd: process.cwd(),
            env,
            readRoots: [resolve(process.cwd(), '../../../..'), root, dirname(vitestPackagePath)],
            writeRoots: [
              root,
              resolve(process.cwd(), '../../../../cache-shell'),
              resolve(process.cwd(), '../../../../node_modules/.vite-temp'),
            ],
            network: 'inherited offline denial',
            credentials: 'cleared parent env; no provider; not OS sandbox',
            children: 'vitest fork/esbuild only; crash kills exact owned worker PID',
          }),
        );
        const result = spawnSync(process.execPath, args, {
          cwd: process.cwd(),
          env,
          encoding: 'utf8',
          timeout: 90_000,
          windowsHide: true,
        });
        writeFileSync(join(root, childPhase + '.stdout.log'), result.stdout ?? '');
        writeFileSync(join(root, childPhase + '.stderr.log'), result.stderr ?? '');
        runs.push({
          phase: childPhase,
          pid: result.pid,
          status: result.status,
          signal: result.signal,
        });
        writeFileSync(join(root, 'process-results.json'), JSON.stringify({ root, runs }));
        expect(result.error, `${childPhase}: ${result.stderr}`).toBeUndefined();
        if (childPhase === 'crash') {
          expect(result.status).not.toBe(0);
          expect(existsSync(join(root, 'crash.json'))).toBe(true);
        } else expect(result.status, `${childPhase}: ${result.stderr}\n${result.stdout}`).toBe(0);
      }
      const crash = JSON.parse(readFileSync(join(root, 'crash.json'), 'utf8'));
      const cold = JSON.parse(readFileSync(join(root, 'cold.json'), 'utf8'));
      const other = JSON.parse(readFileSync(join(root, 'other.json'), 'utf8'));
      expect(new Set([crash.pid, cold.pid, other.pid]).size).toBe(3);
      expect(crash.leaves).toHaveLength(1);
      expect(crash.leaves[0].status).toBe('dispatching');
      expect(cold.profile).toBe(crash.profile);
      expect(other.profile).toBe(crash.profile);
      expect(cold.calls).toBe(0);
      expect(cold.facts).toEqual(crash.facts);
      expect(other.originalFacts).toEqual(crash.facts);
      expect(other.otherEffectLeaves).toEqual([]);
      // CR 复审 2026-10-21（root 2026-10-21 指令）：诊断证据此前落 process.cwd()（= shell
      // 包根，历史上被当作 shipping 叶提交；root 已裁定该叶为非发运诊断，不得再进入源副
      // 本/评审输入）。统一写入本用例一次性夹具 root（与其余产物同址、随清理回收），不再
      // 向包根落新文件。已存在的包根历史诊断文件按指令原样保留、不读不删。
      writeFileSync(
        join(root, 'profile-auto-process-evidence.json'),
        JSON.stringify({ root, runs, crash, cold, other }),
      );
    },
    300_000,
  );
});
