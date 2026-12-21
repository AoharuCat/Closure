import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { loadProject } from '../main/sync';
import { fixture, genre, adds, budgetFacts, db } from './nativeGenericAuthorLifecycleFixture';
import { INSTALLED_ELECTRON_RUNTIME } from './helpers/installedElectronRuntime';
import { rmBestEffort } from './rmBestEffort';

const phase = process.env.NATIVE_AUTHOR_CHILD_MODE;
const project = process.env.NATIVE_AUTHOR_CHILD_PROJECT;
const output = process.env.NATIVE_AUTHOR_CHILD_OUTPUT;

describe.skipIf(phase === undefined)('prospective native author child process', () => {
  it('executes the selected finite phase', async () => {
    if (!project || !output) throw new Error('private child paths required');
    expect(process.versions.modules).toBe(INSTALLED_ELECTRON_RUNTIME.modules);
    expect(process.versions.electron).toBe(INSTALLED_ELECTRON_RUNTIME.electron);
    if (phase === 'produce') {
      const f = await fixture([genre, adds('Shen Yan', 'Luo Wei'), adds('Chen Xiao', 'Zhou Yan')], {
        project,
      });
      expect((await f.host.ports.runNativeTurn(f.turn(), f.execute)).status).toBe('completed');
      const p = (await f.pending()).find((candidate) =>
        candidate.proposal.targets.some((target) => target.targetId === 'world_setting'),
      )!.proposal;
      expect(
        await f.host.authorApplication!.reviseChoices({
          projectPath: project,
          sessionId: 'owner',
          proposalId: p.proposalId,
          proposalVersion: p.version,
          manifestHash: p.manifestHash,
          selectedTargetIds: ['creative_brief'],
        }),
      ).toMatchObject({ status: 'accepted', version: 2 });
      writeFileSync(
        output,
        JSON.stringify({
          pid: process.pid,
          candidates: await f.pending(),
          budget: budgetFacts(project),
          calls: f.calls.length,
          versions: process.versions,
        }),
      );
      return;
    }
    const f = await fixture([], {
      project,
      seed: false,
      ...(phase === 'crash'
        ? {
            preSettle: () => {
              writeFileSync(
                output,
                JSON.stringify({
                  pid: process.pid,
                  marker: 'after-canonical-effect-before-settle',
                  doc: loadProject(project),
                  budget: budgetFacts(project),
                  versions: process.versions,
                }),
              );
              process.kill(process.pid, 'SIGKILL');
            },
          }
        : {}),
    });
    const before = budgetFacts(project);
    const candidates = await f.pending();
    const assets = candidates.find((candidate) =>
      candidate.proposal.targets.some((target) => target.targetId === 'asset_cards'),
    )!;
    if (phase === 'crash') {
      expect(
        await f.host.authorApplication!.decide({
          projectPath: project,
          proposalId: assets.proposal.proposalId,
          proposalVersion: assets.proposal.version,
          actionKey: 'crash-assets',
          decision: 'approved',
          selectedTargetIds: ['asset_cards'],
        }),
      ).toMatchObject({ status: 'accepted' });
      await f.host.authorApplication!.apply({
        projectPath: project,
        proposalId: assets.proposal.proposalId,
        proposalVersion: assets.proposal.version,
        actionKey: 'crash-assets',
      });
      throw new Error('crash hook was not reached');
    }
    if (phase === 'read') {
      expect(candidates).toHaveLength(2);
      expect(
        candidates
          .find((candidate) =>
            candidate.proposal.targets.some((target) => target.targetId === 'world_setting'),
          )!
          .targets.find((target) => target.targetId === 'world_setting')?.selected,
      ).toBe(false);
      expect(assets.proposal.version).toBe(2);
      expect(assets.proposal.sourceRefs).toHaveLength(2);
    } else if (phase === 'recover') {
      expect(assets.targets[0]).toMatchObject({ state: 'reconciliation-waiting' });
      const bytes = readFileSync(join(project, 'project.yaml'));
      const result = await f.host.authorApplication!.apply({
        projectPath: project,
        proposalId: assets.proposal.proposalId,
        proposalVersion: assets.proposal.version,
        actionKey: 'crash-assets',
      });
      expect(result.status).toBe('reconciliation-waiting');
      expect(readFileSync(join(project, 'project.yaml'))).toEqual(bytes);
      expect(
        db(project, (connection) =>
          connection.prepare('SELECT status FROM closure_pi_occurrences').all(),
        ),
      ).toEqual([{ status: 'dispatching' }]);
    } else throw new Error('unknown child phase');
    expect(f.calls).toHaveLength(0);
    expect(budgetFacts(project)).toEqual(before);
    writeFileSync(
      output,
      JSON.stringify({
        pid: process.pid,
        candidates,
        budget: before,
        calls: f.calls.length,
        versions: process.versions,
      }),
    );
  });
});

describe.skipIf(phase !== undefined)('native author fresh-process qualification', () => {
  it('proves prospective publication, cold draft recovery and effect-before-settle waiting in distinct processes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'native-author-process-'));
    const projectPath = join(root, 'project');
    const receipts: unknown[] = [];
    const evidencePath = join(root, 'process-evidence.json');
    try {
      const run = async (role: string, crash = false) => {
        const environmentRoot = join(root, role);
        mkdirSync(environmentRoot, { recursive: true });
        const environment = {
          ...process.env,
          NATIVE_AUTHOR_CHILD_MODE: role,
          NATIVE_AUTHOR_CHILD_PROJECT: projectPath,
          NATIVE_AUTHOR_CHILD_OUTPUT: join(root, `${role}.json`),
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
          ['XDG_CACHE_HOME', 'cache'],
          ['XDG_CONFIG_HOME', 'appdata'],
          ['XDG_DATA_HOME', 'localappdata'],
        ]) {
          environment[name] = join(environmentRoot, folder);
          mkdirSync(environment[name]!, { recursive: true });
        }
        const child = spawn(
          process.execPath,
          [
            resolve(process.cwd(), '../../../../node_modules/vitest/vitest.mjs'),
            'run',
            'test/nativeGenericAuthorLifecycleProcess.test.ts',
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
        const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
          (resolve, reject) => {
            child.on('error', reject);
            const deadline = setTimeout(() => {
              child.kill('SIGKILL');
              reject(new Error(`private ${role} process exceeded deadline`));
            }, 90000);
            child.on('exit', (code, signal) => {
              clearTimeout(deadline);
              resolve({ code, signal });
            });
          },
        );
        writeFileSync(join(root, `${role}.stdout.log`), stdout);
        writeFileSync(join(root, `${role}.stderr.log`), stderr);
        const receipt = { role, pid: child.pid, ...exit, root, finished: true };
        receipts.push(receipt);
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
      expect(crashed.marker).toBe('after-canonical-effect-before-settle');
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
