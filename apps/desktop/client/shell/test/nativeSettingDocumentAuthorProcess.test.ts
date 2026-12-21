import { describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import {
  fixture,
  budgetFacts,
  db,
  settingRound,
  settingTools,
  authorInput,
} from './nativeSettingDocumentAuthorFixture';
import { INSTALLED_ELECTRON_RUNTIME } from './helpers/installedElectronRuntime';
import { rmBestEffort } from './rmBestEffort';

const phase = process.env.NATIVE_SETTING_CHILD_PHASE;
const project = process.env.NATIVE_SETTING_CHILD_PROJECT;
const output = process.env.NATIVE_SETTING_CHILD_OUTPUT;

describe.skipIf(phase === undefined)('native setting child', () => {
  it('performs the declared phase with exact original publications', async () => {
    if (!project || !output) throw new Error('private child paths required');
    expect(process.versions.modules).toBe(INSTALLED_ELECTRON_RUNTIME.modules);
    expect(process.versions.electron).toBe(INSTALLED_ELECTRON_RUNTIME.electron);
    const ids = ['approved-rules', 'declined-rules', 'crash-rules'];
    const rounds = ids.map((id) => ({
      ...settingRound,
      args: { ...settingRound.args, settingId: id },
      callId: 'repeated-provider-call',
    }));
    const f = await fixture(phase === 'produce' ? rounds : [], {
      project,
      seed: phase === 'produce',
      ...(phase === 'crash'
        ? {
            preSettle: () => {
              writeFileSync(
                output,
                JSON.stringify({
                  marker: 'file-written-before-settle',
                  pid: process.pid,
                  budget: budgetFacts(project),
                  bytes: readFileSync(join(project, 'settings/crash-rules.md'), 'utf8'),
                  versions: process.versions,
                }),
              );
              process.kill(process.pid, 'SIGKILL');
            },
          }
        : {}),
    });
    if (phase === 'produce') {
      expect(
        (await f.host.ports.runNativeTurn(f.turn({ tools: settingTools }), f.execute)).status,
      ).toBe('completed');
      const lane = f.host.authorApplication!;
      const candidates = await f.pending();
      expect(candidates).toHaveLength(3);
      const approved = candidates.find(
        (candidate) => candidate.proposal.targets[0].targetId === ids[0],
      )!;
      const declined = candidates.find(
        (candidate) => candidate.proposal.targets[0].targetId === ids[1],
      )!;
      const input = authorInput(f, approved, 'approved-file');
      expect(
        await lane.decide({ ...input, decision: 'approved', selectedTargetIds: [ids[0]] }),
      ).toMatchObject({ status: 'accepted' });
      expect(await lane.apply(input)).toMatchObject({ status: 'applied' });
      expect(
        await lane.decide({
          ...authorInput(f, declined, 'declined-file'),
          decision: 'rejected',
          selectedTargetIds: [ids[1]],
        }),
      ).toMatchObject({ status: 'accepted' });
    }
    const lane = f.host.authorApplication!;
    const before = budgetFacts(project);
    const candidates = await f.pending();
    expect(candidates).toHaveLength(1);
    const crash = candidates[0];
    expect(crash.proposal.targets[0].targetId).toBe(ids[2]);
    if (phase === 'crash') {
      const input = authorInput(f, crash, 'crash-file');
      expect(
        await lane.decide({ ...input, decision: 'approved', selectedTargetIds: [ids[2]] }),
      ).toMatchObject({ status: 'accepted' });
      await lane.apply(input);
      throw new Error('crash hook was not reached');
    }
    if (phase === 'recover') {
      expect(crash.targets[0]).toMatchObject({ state: 'reconciliation-waiting' });
      const file = join(project, 'settings/crash-rules.md');
      const bytes = readFileSync(file);
      expect(await lane.apply(authorInput(f, crash, 'crash-file'))).toMatchObject({
        status: 'reconciliation-waiting',
      });
      expect(
        await lane.decide({
          ...authorInput(f, crash, 'renamed-retry'),
          decision: 'approved',
          selectedTargetIds: [ids[2]],
        }),
      ).toMatchObject({ status: 'rejected' });
      expect(readFileSync(file)).toEqual(bytes);
      expect(
        db(project, (connection) =>
          connection
            .prepare(
              "SELECT status FROM closure_pi_occurrences WHERE occurrence_key LIKE '%crash-rules%'",
            )
            .all(),
        ),
      ).toEqual([{ status: 'dispatching' }]);
    } else expect(existsSync(join(project, 'settings/crash-rules.md'))).toBe(false);
    expect(existsSync(join(project, 'settings/declined-rules.md'))).toBe(false);
    const rows = db(project, (connection) =>
      connection
        .prepare('SELECT proposal_id, targets_json FROM closure_research_author_proposals')
        .all(),
    ) as { proposal_id: string; targets_json: string }[];
    const details = await Promise.all(rows.map((row) => lane.detail(project, row.proposal_id)));
    expect(
      details.find(
        (detail) =>
          detail.status === 'accepted' && detail.view.versions[0].targets[0].targetId === ids[1],
      ),
    ).toMatchObject({ status: 'accepted', view: { decisions: [{ decision: 'rejected' }] } });
    expect(
      details.find(
        (detail) =>
          detail.status === 'accepted' && detail.view.versions[0].targets[0].targetId === ids[0],
      ),
    ).toMatchObject({ status: 'accepted', view: { receipts: [{ status: 'applied' }] } });
    expect(budgetFacts(project)).toEqual(before);
    if (phase !== 'produce') expect(f.calls).toHaveLength(0);
    writeFileSync(
      output,
      JSON.stringify({
        pid: process.pid,
        budget: before,
        candidates,
        details,
        calls: f.calls.length,
        versions: process.versions,
      }),
    );
  });
});

describe.skipIf(phase !== undefined)('native setting fresh-process recovery', () => {
  it('recovers pending/declined/applied publications and an unsettled file effect without re-drive', async () => {
    const root = mkdtempSync(join(tmpdir(), 'native-setting-process-'));
    const projectPath = join(root, 'project');
    const receipts: unknown[] = [];
    const evidencePath = join(root, 'process-evidence.json');
    try {
      const run = async (role: string, crash = false) => {
        const environmentRoot = join(root, role);
        const env = {
          ...process.env,
          NATIVE_SETTING_CHILD_PHASE: role,
          NATIVE_SETTING_CHILD_PROJECT: projectPath,
          NATIVE_SETTING_CHILD_OUTPUT: join(root, `${role}.json`),
          ELECTRON_RUN_AS_NODE: '1',
          VITEST_MAX_WORKERS: '1',
          CLOSURE_TEST_LANE: 'heavy',
        } as NodeJS.ProcessEnv;
        for (const [name, folder] of [
          ['HOME', 'home'],
          ['USERPROFILE', 'home'],
          ['APPDATA', 'appdata'],
          ['LOCALAPPDATA', 'localappdata'],
          ['TEMP', 'temp'],
          ['TMP', 'temp'],
          ['TMPDIR', 'temp'],
          ['XDG_CACHE_HOME', 'cache'],
          ['XDG_CONFIG_HOME', 'appdata'],
          ['XDG_DATA_HOME', 'localappdata'],
        ]) {
          env[name] = join(environmentRoot, folder);
          mkdirSync(env[name]!, { recursive: true });
        }
        const argv = [
          resolve(process.cwd(), '../../../../node_modules/vitest/vitest.mjs'),
          'run',
          'test/nativeSettingDocumentAuthorProcess.test.ts',
          '--config',
          'vitest.config.ts',
          '--maxWorkers=1',
        ];
        const child = spawn(process.execPath, argv, { cwd: process.cwd(), env, windowsHide: true });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk) => {
          stdout += String(chunk);
        });
        child.stderr.on('data', (chunk) => {
          stderr += String(chunk);
        });
        const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
          (resolve, reject) => {
            const deadline = setTimeout(() => {
              child.kill('SIGKILL');
              reject(new Error(`private ${role} exceeded deadline`));
            }, 90000);
            child.on('error', (error) => {
              clearTimeout(deadline);
              reject(error);
            });
            child.on('exit', (code, signal) => {
              clearTimeout(deadline);
              resolve({ code, signal });
            });
          },
        );
        writeFileSync(join(root, `${role}.stdout.log`), stdout);
        writeFileSync(join(root, `${role}.stderr.log`), stderr);
        receipts.push({
          role,
          pid: child.pid,
          exe: process.execPath,
          argv,
          cwd: process.cwd(),
          environmentRoot,
          ...exit,
          root,
          finished: true,
        });
        writeFileSync(evidencePath, JSON.stringify(receipts));
        if (crash) expect(exit.code).not.toBe(0);
        else expect(exit.code, `${stdout}\n${stderr}`).toBe(0);
        return JSON.parse(readFileSync(join(root, `${role}.json`), 'utf8')) as {
          pid: number;
          budget: unknown;
          candidates: unknown;
          marker?: string;
        };
      };
      const produced = await run('produce');
      const cold = await run('read');
      expect(cold.pid).not.toBe(produced.pid);
      expect(cold.budget).toEqual(produced.budget);
      expect(cold.candidates).toEqual(produced.candidates);
      const crashed = await run('crash', true);
      expect(crashed.marker).toBe('file-written-before-settle');
      const recovered = await run('recover');
      expect(recovered.pid).not.toBe(crashed.pid);
      expect(recovered.budget).toEqual(crashed.budget);
    } finally {
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        rmBestEffort(root);
      }
    }
  }, 300_000);
});
