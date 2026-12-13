import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createOwnedWindowsProcess,
  type OwnedWindowsProcess,
} from '../../main/runtime/ownedWindowsProcess';

const owners: OwnedWindowsProcess[] = [],
  roots: string[] = [];
const carrier = vi.hoisted(() => ({
  spawn: undefined as undefined | ((...args: unknown[]) => unknown),
}));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: (...args: unknown[]) =>
      carrier.spawn ? carrier.spawn(...args) : Reflect.apply(actual.spawn, actual, args),
  };
});
const actualPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const python = process.env.MINERU_CHECK_PYTHON,
  helper = process.env.MINERU_OWNED_JOB_HELPER;
const nativePrerequisites =
  process.platform === 'win32' &&
  [python, helper].every(
    (file) =>
      typeof file === 'string' &&
      path.isAbsolute(file) &&
      existsSync(file) &&
      statSync(file).isFile(),
  );
if (process.env.MINERU_REQUIRE_NATIVE_TESTS === '1' && !nativePrerequisites) {
  throw new Error(
    'Required MinerU Windows integration needs win32 plus explicit absolute MINERU_CHECK_PYTHON and MINERU_OWNED_JOB_HELPER files; no PATH discovery is performed.',
  );
}
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'mineru-real-job-'));
  roots.push(root);
  const owner = createOwnedWindowsProcess({
    python: python!,
    helper: helper!,
    cwd: root,
    environment: { ...process.env } as Record<string, string>,
  });
  owners.push(owner);
  return {
    owner,
    root,
    launch: (script: string) =>
      owner.start({
        executable: process.execPath,
        args: ['--no-global-search-paths', '-e', script],
        cwd: root,
        environment: { ...process.env } as Record<string, string>,
      }),
  };
}
afterEach(async () => {
  try {
    for (const owner of owners.splice(0)) {
      await owner.stop();
      expect(await owner.join(2000)).toEqual({ empty: true });
      await owner.close();
    }
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  } finally {
    carrier.spawn = undefined;
    Object.defineProperty(process, 'platform', actualPlatform);
  }
});
type Command = { id: number; op: string };
function controlledCarrier(
  onCommand?: (
    command: Command,
    reply: (value: Record<string, unknown>, ok?: boolean) => void,
  ) => void,
) {
  const child = new EventEmitter(),
    stdout = new PassThrough(),
    stderr = new PassThrough(),
    commands: Command[] = [];
  let ended = false;
  const finish = (code: number) => {
    if (!ended) {
      ended = true;
      stdout.end();
      stderr.end();
      child.emit('close', code);
    }
  };
  const stdin = new Writable({
    write(chunk, _encoding, done) {
      const command = JSON.parse(String(chunk)) as Command;
      commands.push(command);
      const reply = (value: Record<string, unknown>, ok = true) =>
        queueMicrotask(() =>
          stdout.write(
            JSON.stringify({ id: command.id, ok, ...(ok ? { value } : { error: value.error }) }) +
              '\n',
          ),
        );
      if (onCommand) onCommand(command, reply);
      else
        reply(
          command.op === 'start'
            ? { started: true }
            : command.op === 'stop'
              ? { sealed: true }
              : command.op === 'join'
                ? { empty: true, activeProcesses: 0, rootExited: true }
                : { closed: true },
        );
      done();
    },
    final(done) {
      done();
      queueMicrotask(() => finish(0));
    },
  });
  return {
    child: Object.assign(child, { stdin, stdout, stderr, kill: vi.fn(() => false) }),
    commands,
    finish,
    ready: () => stdout.write(JSON.stringify({ event: 'ready' }) + '\n'),
  };
}
describe('portable controller contract with explicit controlled Windows semantics', () => {
  beforeEach(() => {
    Object.defineProperty(process, 'platform', { configurable: true, value: 'win32' });
  });
  it('seals silent pre-ready launch and waits for the retained helper exit rather than the kill return', async () => {
    const control = controlledCarrier();
    carrier.spawn = () => control.child;
    const root = mkdtempSync(path.join(tmpdir(), 'mineru-controlled-owner-'));
    roots.push(root);
    const owner = createOwnedWindowsProcess({
      python: path.join(root, 'controlled-python'),
      helper: path.join(root, 'controlled-helper'),
      cwd: root,
      environment: {},
    });
    owners.push(owner);
    const starting = owner.start({
      executable: path.join(root, 'must-not-launch'),
      args: [],
      cwd: root,
      environment: {},
    });
    const rejected = expect(starting).rejects.toThrow('launch-sealed');
    let stopped = false;
    const stop = owner.stop().then(() => {
      stopped = true;
    });
    await rejected;
    expect(control.child.kill).toHaveBeenCalledOnce();
    expect(stopped).toBe(false);
    expect(control.commands).toEqual([]);
    control.finish(1);
    await stop;
    expect(await owner.join(2000)).toEqual({ empty: true });
    await owner.close();
    expect(control.commands).toEqual([]);
  });

  it('shares an empty-tree close flight and allows only explicit retry after a live helper rejects the operation', async () => {
    let closeAttempts = 0;
    const control = controlledCarrier((command, reply) => {
      if (command.op === 'close' && ++closeAttempts === 1) {
        reply({ error: 'controlled-recoverable-close-rejection' }, false);
        return;
      }
      reply(
        command.op === 'start'
          ? { started: true }
          : command.op === 'stop'
            ? { sealed: true }
            : command.op === 'join'
              ? { empty: true, activeProcesses: 0, rootExited: true }
              : { closed: true },
      );
    });
    carrier.spawn = () => control.child;
    const root = mkdtempSync(path.join(tmpdir(), 'mineru-controlled-close-'));
    roots.push(root);
    const owner = createOwnedWindowsProcess({
      python: path.join(root, 'controlled-python'),
      helper: path.join(root, 'controlled-helper'),
      cwd: root,
      environment: {},
    });
    owners.push(owner);
    control.ready();
    await owner.start({
      executable: path.join(root, 'controlled-target'),
      args: [],
      cwd: root,
      environment: {},
    });
    await owner.stop();
    expect(await owner.join(2000)).toEqual({ empty: true });
    const first = owner.close(),
      concurrent = owner.close();
    expect(first).toBe(concurrent);
    await expect(first).rejects.toThrow('recoverable-close-rejection');
    await expect(concurrent).rejects.toThrow('recoverable-close-rejection');
    expect(closeAttempts).toBe(1);
    await owner.close();
    await owner.close();
    expect(closeAttempts).toBe(2);
    expect(control.child.kill).not.toHaveBeenCalled();
  });
});

// Ordinary cross-platform test runs disclose these native skips. The admitted
// Windows runner sets MINERU_REQUIRE_NATIVE_TESTS=1 and must execute every case.
describe.skipIf(!nativePrerequisites)(
  'real retained Windows Job: requires explicit private Python/helper prerequisites',
  () => {
    it('joins a living root and its descendant through actual Job accounting before helper exit', async () => {
      const { owner, root, launch } = fixture(),
        marker = path.join(root, 'child.txt');
      const child = `require('node:fs').writeFileSync(${JSON.stringify(marker)},'ready');setInterval(()=>{},1000)`;
      await launch(
        `require('node:child_process').spawn(process.execPath,['--no-global-search-paths','-e',${JSON.stringify(child)}],{stdio:'ignore',windowsHide:true,shell:false});setInterval(()=>{},1000)`,
      );
      await vi.waitFor(() => expect(existsSync(marker)).toBe(true), { timeout: 3000 });
      expect(owner.isRunning()).toBe(true);
      await expect(owner.close()).rejects.toThrow('before-empty');
      await owner.stop();
      expect(await owner.join(2000)).toEqual({ empty: true });
      await owner.close();
      expect(owner.isRunning()).toBe(false);
    });

    it('retains a descendant that outlives its root and proves the whole Job empty on stop and join', async () => {
      const { owner, root } = fixture(),
        marker = path.join(root, 'heartbeat.txt');
      const child = `import time\nwhile True:\n with open(${JSON.stringify(marker)},'a') as f: f.write('x')\n time.sleep(0.03)`;
      const script = `import sys,subprocess,pathlib,time\nsubprocess.Popen([sys.executable,'-I','-S','-B','-c',${JSON.stringify(child)}],stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,close_fds=True,creationflags=0x08000000)\nwhile not pathlib.Path(${JSON.stringify(marker)}).exists(): time.sleep(0.01)`;
      await owner.start({
        executable: python!,
        args: ['-I', '-S', '-B', '-c', script],
        cwd: root,
        environment: { ...process.env } as Record<string, string>,
      });
      await vi.waitFor(() => expect(owner.isRunning()).toBe(false), { timeout: 3000 });
      await vi.waitFor(() => expect(existsSync(marker)).toBe(true), { timeout: 3000 });
      const before = readFileSync(marker).length;
      await vi.waitFor(() => expect(readFileSync(marker).length).toBeGreaterThan(before), {
        timeout: 2000,
      });
      // Only the descendant can produce these bytes after exact root-exit evidence.
      await owner.stop();
      expect(await owner.join(2000)).toEqual({ empty: true });
      await owner.close();
    });

    it('seals a launch racing helper readiness and cleans a confirmed failed target creation', async () => {
      const first = fixture(),
        marker = path.join(first.root, 'must-not-launch');
      const start = first.launch(
        `require('node:fs').writeFileSync(${JSON.stringify(marker)},'bad')`,
      );
      const stop = first.owner.stop();
      const outcome = await Promise.allSettled([start, stop]);
      expect(outcome[0].status).toBe('rejected');
      expect(outcome[1].status).toBe('fulfilled');
      expect(await first.owner.join(2000)).toEqual({ empty: true });
      await first.owner.close();
      expect(existsSync(marker)).toBe(false);
      const second = fixture();
      await expect(
        second.owner.start({
          executable: path.join(second.root, 'absent.exe'),
          args: [],
          cwd: second.root,
          environment: { ...process.env } as Record<string, string>,
        }),
      ).rejects.toThrow('owned-operation-failed');
      await second.owner.stop();
      expect(await second.owner.join(2000)).toEqual({ empty: true });
      await second.owner.close();
    });

    it('joins a failed helper before any launch command can create a target', async () => {
      const root = mkdtempSync(path.join(tmpdir(), 'mineru-missing-helper-'));
      roots.push(root);
      const owner = createOwnedWindowsProcess({
        python: python!,
        helper: path.join(root, 'absent.py'),
        cwd: root,
        environment: { ...process.env } as Record<string, string>,
      });
      owners.push(owner);
      await expect(owner.ready).rejects.toThrow('owner-exited');
      await owner.stop();
      expect(await owner.join(2000)).toEqual({ empty: true });
      await owner.close();
    });

    it('terminates and positively joins a self-created silent helper before any target command can be dispatched', async () => {
      const root = mkdtempSync(path.join(tmpdir(), 'mineru-silent-helper-'));
      roots.push(root);
      const silent = fileURLToPath(new URL('./fixtures/mineruSilentHelper.py', import.meta.url));
      const owner = createOwnedWindowsProcess({
        python: python!,
        helper: silent,
        cwd: root,
        environment: { ...process.env } as Record<string, string>,
      });
      owners.push(owner);
      const target = path.join(root, 'must-not-launch');
      const starting = owner.start({
        executable: process.execPath,
        args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(target)},'bad')`],
        cwd: root,
        environment: { ...process.env } as Record<string, string>,
      });
      const rejected = expect(starting).rejects.toThrow('launch-sealed');
      await vi.waitFor(() => expect(existsSync(path.join(root, 'helper-entered'))).toBe(true), {
        timeout: 3000,
      });
      await owner.stop();
      await rejected;
      expect(await owner.join(2000)).toEqual({ empty: true });
      await owner.close();
      expect(existsSync(target)).toBe(false);
    });
  },
);
