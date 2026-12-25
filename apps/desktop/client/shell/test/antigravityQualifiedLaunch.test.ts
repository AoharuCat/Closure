import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';

const fixture = vi.hoisted(() => ({
  contract: vi.fn(),
  spawn: vi.fn(),
  exec: vi.fn(),
  runtime: vi.fn(),
  attest: vi.fn(),
}));
vi.mock('@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpQualification', () => ({
  qualifyInstalledAntigravityAcp: async (executable: string) => {
    fixture.contract();
    return {
      toolIsolation: 'verified' as const,
      executableVersion: '1.5.14',
      executableArtifacts: [executable],
    };
  },
}));
vi.mock('@closure/pi-runtime-host/runtime/cliBridge/antigravityMcpRuntime', () => ({
  prepareAgyMcpRuntime: fixture.runtime,
}));
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  spawn: fixture.spawn,
  execFile: fixture.exec,
}));
vi.mock('@closure/pi-runtime-host/runtime/cliBridge/antigravityRestrictedLaunch', async () => ({
  attestAgyRuntimeAttributes: fixture.attest,
  // Unit-level pool facade double. The native token/Job implementation is
  // exercised separately by antigravityRestrictedLaunch.test.ts.
  startAgyRestrictedProcess(input: {
    executable: string;
    args: string[];
    cwd: string;
    environment: Record<string, string>;
    assertCurrent(): Promise<void>;
  }) {
    const proc = fixture.spawn(input.executable, input.args, {
      cwd: input.cwd,
      env: input.environment,
      windowsHide: true,
    });
    const lines = new Set<(line: string) => void>(),
      errors = new Set<(text: string) => void>(),
      exits = new Set<(code: number | null) => void>();
    let ended = false,
      code: number | null = null,
      text = '';
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk: string) => {
      text += chunk;
      let at: number;
      while ((at = text.indexOf('\n')) !== -1) {
        const line = text.slice(0, at);
        text = text.slice(at + 1);
        for (const receive of lines) receive(line);
      }
    });
    proc.stdout.on('end', () => {
      if (text) for (const receive of lines) receive(text);
      text = '';
    });
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk: string) => {
      for (const receive of errors) receive(chunk);
    });
    const closed = new Promise<void>((resolve) =>
      proc.once('close', (value: number | null) => {
        ended = true;
        code = value;
        for (const receive of exits) receive(code);
        resolve();
      }),
    );
    return {
      closed,
      child: {
        kill: () => proc.kill(),
        endStdin: () => proc.stdin.end(),
        hasExited: () => ended,
        async writeLine(line: string) {
          await input.assertCurrent();
          proc.stdin.write(line.endsWith('\n') ? line : line + '\n');
        },
        onStdoutLine: (receive: (line: string) => void) => {
          lines.add(receive);
        },
        onStderrData: (receive: (text: string) => void) => {
          errors.add(receive);
        },
        onExit: (receive: (code: number | null) => void) => {
          if (ended) receive(code);
          else exits.add(receive);
        },
      },
    };
  },
}));
import { fakeAgyMetadataProcess } from './helpers/antigravityMetadataProcess';
import {
  agyOwnedEnvironment,
  prepareAgyLaunch,
  spawnQualifiedAgy,
  type AgyQualifiedLaunch,
} from '@closure/pi-runtime-host/runtime/cliBridge/antigravityLaunch';

let root: string, executable: string;
const leases: AgyQualifiedLaunch[] = [];
beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'closure-agy-launch-test-')));
  executable = path.join(root, 'agy.exe');
  await fs.writeFile(executable, `PUBLIC_SYNTHETIC_SOURCE_${root}`);
  executable = await fs.realpath(executable);
  fixture.contract.mockReset();
  fixture.exec.mockReset();
  fixture.spawn.mockReset();
  fixture.runtime.mockReset();
  fixture.attest.mockReset();
  fixture.spawn.mockImplementation((file: string, args: string[], options: unknown) =>
    fakeAgyMetadataProcess(file, args, options, (_file, _args, _options, reply) =>
      reply(null, '1.4.0'),
    ),
  );
});

it('captures the main-selected dev alias once, gives only its canonical App to the runtime leaf and rejects alias retargeting', async () => {
  const first = path.join(root, 'app-a'),
    second = path.join(root, 'app-b'),
    alias = path.join(root, 'dev-link');
  await fs.mkdir(first);
  await fs.mkdir(second);
  await fs.writeFile(path.join(first, 'electron.exe'), 'SYNTHETIC_APP_A');
  await fs.writeFile(path.join(second, 'electron.exe'), 'SYNTHETIC_APP_B');
  await fs.symlink(first, alias, 'junction');
  const selected = path.join(alias, 'electron.exe'),
    physical = new AbortController(),
    outer = new AbortController();
  const runtimeAssert = vi.fn(async (extra?: AbortSignal) => {
    extra?.throwIfAborted();
  });
  fixture.runtime.mockImplementation(async (canonical: string, home: string) => ({
    sourceExecutable: canonical,
    executable: path.join(home, 'bridge/runtime/closure-runtime.exe'),
    directory: path.join(home, 'bridge/runtime'),
    files: [],
    executableDigest: 'unit-only',
    copiedBytes: 1,
    copyDurationMs: 0,
    assertCurrent: runtimeAssert,
  }));
  const launch = await prepare(outer.signal);
  launch.configureNative({
    signal: physical.signal,
    deadlineMs: Date.now() + 10000,
    assertCurrent: () => launch.assertCurrent(physical.signal),
  });
  const runtime = await launch.prepareRuntime(selected, root);
  expect(fixture.runtime.mock.calls[0][0]).toBe(await fs.realpath(selected));
  expect(runtime.sourceExecutable).toBe(selected);
  await runtime.assertCurrent();
  // Successful physical-record lifetime does not poison the outer source anchor.
  physical.abort();
  await runtime.assertCurrent();
  expect(runtimeAssert).toHaveBeenCalledTimes(2);
  await fs.unlink(alias);
  await fs.symlink(second, alias, 'junction');
  await expect(runtime.assertCurrent()).rejects.toThrow('cli-native-launch-runtime-source-changed');
  expect(runtimeAssert).toHaveBeenCalledTimes(2);
  await fs.unlink(alias);
});

it('retains an unproved runtime directory after a failed creator instead of authorizing profile deletion', async () => {
  const launch = await prepare(),
    signal = new AbortController().signal;
  launch.configureNative({
    signal,
    deadlineMs: Date.now() + 10000,
    assertCurrent: () => launch.assertCurrent(signal),
  });
  fixture.runtime.mockImplementation(async (_executable, home) => {
    await fs.mkdir(path.join(home, 'bridge', 'runtime'), { recursive: true });
    throw new Error('SYNTHETIC_UNPROVED_CREATION');
  });
  await expect(launch.prepareRuntime(executable, root)).rejects.toThrow(
    'SYNTHETIC_UNPROVED_CREATION',
  );
  expect(() => launch.assertProfileCleanup(root)).toThrow(
    'cli-native-launch-runtime-creation-cleanup-unproved',
  );
  expect(fixture.spawn).not.toHaveBeenCalled();
});
afterEach(async () => {
  for (const lease of leases.splice(0)) await lease.close();
  vi.unstubAllEnvs();
  const canonical = await fs.realpath(root),
    temporary = await fs.realpath(os.tmpdir());
  if (
    path.dirname(canonical) !== temporary ||
    !path.basename(canonical).startsWith('closure-agy-launch-test-')
  )
    throw new Error('Owned fixture cleanup boundary');
  await fs.rm(canonical, { recursive: true, force: true });
});
async function prepare(signal?: AbortSignal) {
  const lease = await prepareAgyLaunch(executable, signal);
  leases.push(lease);
  return lease;
}

function auditGate() {
  let resolve!: () => void, reject!: (error: unknown) => void;
  const promise = new Promise<void>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
async function runtimeAuditFixture(
  audit: (signal?: AbortSignal) => Promise<void>,
  deadlineMs = Date.now() + 10000,
) {
  fixture.runtime.mockImplementation(async (canonical: string, home: string) => ({
    sourceExecutable: canonical,
    executable: path.join(home, 'bridge/runtime/closure-runtime.exe'),
    directory: path.join(home, 'bridge/runtime'),
    files: [],
    executableDigest: 'unit-only',
    copiedBytes: 1,
    copyDurationMs: 0,
    assertCurrent: audit,
  }));
  const launch = await prepare();
  launch.configureNative({
    signal: new AbortController().signal,
    deadlineMs,
    assertCurrent: () => launch.assertCurrent(),
  });
  return { launch, runtime: await launch.prepareRuntime(executable, root) };
}

it('joins only overlapping in-flight runtime audits; caller cancel detaches and sequential release audits afresh', async () => {
  const held = auditGate(),
    audit = vi.fn(async (signal?: AbortSignal) => {
      signal?.throwIfAborted();
      return held.promise;
    });
  const { runtime } = await runtimeAuditFixture(audit),
    caller = new AbortController();
  const cancelled = runtime.assertCurrent(caller.signal).catch((error) => error as unknown);
  const other = runtime.assertCurrent();
  await vi.waitFor(() => expect(audit).toHaveBeenCalledTimes(1));
  caller.abort(new DOMException('ONLY_THIS_CALLER', 'AbortError'));
  expect(await cancelled).toMatchObject({ name: 'AbortError', message: 'ONLY_THIS_CALLER' });
  expect(audit.mock.calls[0][0]?.aborted).toBe(false);
  held.resolve();
  await other;
  await runtime.assertCurrent();
  expect(audit).toHaveBeenCalledTimes(2);
});

it('fans an in-flight runtime audit failure out to every joiner and never resurrects that proof', async () => {
  const held = auditGate(),
    audit = vi.fn(async () => held.promise);
  const { runtime } = await runtimeAuditFixture(audit);
  const a = runtime.assertCurrent().catch((error) => error as unknown),
    b = runtime.assertCurrent().catch((error) => error as unknown);
  await vi.waitFor(() => expect(audit).toHaveBeenCalledTimes(1));
  const failure = new Error('EXACT_AUDIT_FAILURE');
  held.reject(failure);
  expect(await a).toBe(failure);
  expect(await b).toBe(failure);
  await expect(runtime.assertCurrent()).rejects.toBe(failure);
  expect(audit).toHaveBeenCalledTimes(1);
});

it('rechecks selected source for every in-flight runtime joiner after the shared audit', async () => {
  const held = auditGate(),
    audit = vi.fn(async () => held.promise);
  const { runtime } = await runtimeAuditFixture(audit);
  const a = runtime.assertCurrent().catch((error) => error as unknown),
    b = runtime.assertCurrent().catch((error) => error as unknown);
  await vi.waitFor(() => expect(audit).toHaveBeenCalledTimes(1));
  await fs.writeFile(executable, 'REPLACED_SELECTED_APP_SOURCE');
  held.resolve();
  expect(await a).toMatchObject({ message: 'cli-native-launch-source-changed' });
  expect(await b).toMatchObject({ message: 'cli-native-launch-source-changed' });
});

it('aborts and joins the in-flight runtime audit before outer close returns', async () => {
  const aborted = auditGate(),
    cleanup = auditGate();
  const audit = vi.fn(async (signal?: AbortSignal) => {
    await new Promise<void>((resolve) => {
      signal!.addEventListener(
        'abort',
        () => {
          aborted.resolve();
          resolve();
        },
        { once: true },
      );
    });
    await cleanup.promise;
    signal!.throwIfAborted();
  });
  const { launch, runtime } = await runtimeAuditFixture(audit);
  const pending = runtime.assertCurrent().catch((error) => error as unknown);
  await vi.waitFor(() => expect(audit).toHaveBeenCalledTimes(1));
  let closed = false;
  const closing = launch.close().then(
    () => {
      closed = true;
    },
    (error) => {
      closed = true;
      return error as unknown;
    },
  );
  await aborted.promise;
  expect(closed).toBe(false);
  cleanup.resolve();
  expect(await pending).toMatchObject({ name: 'AbortError' });
  expect(await closing).toMatchObject({ name: 'AbortError' });
  expect(closed).toBe(true);
  leases.splice(leases.indexOf(launch), 1); // Exact intentional close refusal already joined/asserted.
});

it('keeps an expired generation deadline observational while retaining the finite runtime audit timeout', async () => {
  let ended = false;
  const entered = auditGate();
  const audit = vi.fn(async (signal?: AbortSignal) => {
    entered.resolve();
    await new Promise<void>((resolve) =>
      signal!.addEventListener(
        'abort',
        () => {
          ended = true;
          resolve();
        },
        { once: true },
      ),
    );
    signal!.throwIfAborted();
  });
  const { runtime } = await runtimeAuditFixture(audit, Date.now() - 1);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const pending = runtime.assertCurrent();
    const rejected = expect(pending).rejects.toThrow('cli-native-launch-deadline-exceeded');
    await entered.promise;
    await vi.advanceTimersByTimeAsync(29_999);
    expect(ended).toBe(false);
    expect(audit.mock.calls[0][0]?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await rejected;
    expect(ended).toBe(true);
    expect(audit).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it('bounds runtime preparation independently of an expired observed generation deadline', async () => {
  const launch = await prepare(),
    signal = new AbortController().signal,
    entered = auditGate();
  launch.configureNative({
    signal,
    deadlineMs: Date.now() - 1,
    assertCurrent: () => launch.assertCurrent(signal),
  });
  let ended = false;
  fixture.runtime.mockImplementation(
    async (_executable: string, _home: string, operationSignal: AbortSignal) => {
      entered.resolve();
      await new Promise<void>((resolve) =>
        operationSignal.addEventListener(
          'abort',
          () => {
            ended = true;
            resolve();
          },
          { once: true },
        ),
      );
      operationSignal.throwIfAborted();
      throw new Error('preparation must terminate through its operation signal');
    },
  );
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const pending = launch.prepareRuntime(executable, root);
    const rejected = expect(pending).rejects.toThrow('cli-native-launch-deadline-exceeded');
    await entered.promise;
    await vi.advanceTimersByTimeAsync(119_999);
    expect(ended).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await rejected;
    expect(ended).toBe(true);
    expect(fixture.spawn).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it('excludes all ambient SSH selectors, provider credentials and user homes', () => {
  vi.stubEnv('SSH_CLIENT', 'ambient-client');
  vi.stubEnv('SSH_TTY', 'ambient-terminal');
  vi.stubEnv('SSH_CONNECTION', 'ambient-connection');
  vi.stubEnv('GEMINI_API_KEY', 'AMBIENT_MUST_NOT_ESCAPE');
  vi.stubEnv('HOME', 'foreign-home');
  const env = agyOwnedEnvironment(root);
  expect(env).not.toHaveProperty('SSH_CLIENT');
  expect(env.HOME).toBe(root);
  expect(env.USERPROFILE).toBe(root);
  for (const name of ['SSH_TTY', 'SSH_CONNECTION', 'GEMINI_API_KEY', 'GOOGLE_API_KEY'])
    expect(env).not.toHaveProperty(name);
});

it('refuses an incompatible public contract before the first --version or metadata home', async () => {
  fixture.contract.mockImplementation(() => {
    throw new Error('cli-native-unsupported-contract:storage-branch');
  });
  await expect(prepare()).rejects.toThrow('cli-native-unsupported-contract:storage-branch');
  expect(fixture.spawn).not.toHaveBeenCalled();
  expect(fixture.exec).not.toHaveBeenCalled();
});

it('qualifies offline first, then runs version with an empty owned metadata HOME and waits actual close', async () => {
  const launch = await prepare();
  expect(fixture.contract).toHaveBeenCalledTimes(1);
  expect(fixture.spawn).not.toHaveBeenCalled();
  let release!: () => void;
  fixture.spawn.mockImplementation((file: string, args: string[], options: unknown) => {
    const child = fakeAgyMetadataProcess(file, args, options, (_file, _args, _options, reply) =>
      reply(null, '1.4.0'),
    );
    const emit = child.emit.bind(child);
    child.emit = ((name: string | symbol, ...values: unknown[]) => {
      if (name === 'close') {
        release = () => emit(name, ...values);
        return true;
      }
      return emit(name, ...values);
    }) as typeof child.emit;
    return child;
  });
  let settled = false;
  const pending = launch
    .metadataCommand('--version', new AbortController().signal, Date.now() + 10000)
    .then((value) => {
      settled = true;
      return value;
    });
  await vi.waitFor(() => expect(release).toBeTypeOf('function'));
  expect(settled).toBe(false);
  const options = fixture.spawn.mock.calls[0][2] as {
    cwd: string;
    env: Record<string, string>;
    windowsHide: boolean;
  };
  expect(options.windowsHide).toBe(true);
  expect(options.cwd).toBe(options.env.HOME);
  expect(
    await fs
      .stat(path.join(options.cwd, '.gemini/antigravity-cli/antigravity-oauth-token'))
      .catch(() => undefined),
  ).toBeUndefined();
  release();
  expect(await pending).toBe('1.4.0\n');
  await launch.close();
  expect(await fs.stat(options.cwd).catch(() => undefined)).toBeUndefined();
});

it('invalidates source qualification on changed public bytes without a version/hash allowlist', async () => {
  const first = await prepare();
  await first.close();
  await fs.writeFile(executable, 'DIFFERENT_COMPATIBLE_PUBLIC_SOURCE');
  const second = await prepare();
  expect(fixture.contract).toHaveBeenCalledTimes(2);
  expect(
    await second.metadataCommand('--version', new AbortController().signal, Date.now() + 10000),
  ).toContain('1.4.0');
});

it('refuses catalog without an effective-auth proof and all unknown metadata commands before spawn', async () => {
  const launch = await prepare(),
    signal = new AbortController().signal;
  await expect(launch.metadataCommand('models', signal, Date.now() + 10000)).rejects.toThrow(
    'cli-native-launch-metadata-proof-required',
  );
  await expect(
    launch.metadataCommand('-p' as '--help', signal, Date.now() + 10000),
  ).rejects.toThrow('cli-native-launch-metadata-proof-required');
  expect(fixture.spawn).not.toHaveBeenCalled();
});

it('refuses cancellation, expired original deadline and source mutation before any process is created', async () => {
  const controller = new AbortController();
  controller.abort();
  await expect(prepare(controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
  expect(fixture.contract).not.toHaveBeenCalled();
  const launch = await prepare(),
    signal = new AbortController().signal;
  await expect(launch.metadataCommand('--version', signal, Date.now() - 1)).rejects.toThrow(
    'cli-native-launch-deadline-exceeded',
  );
  await fs.writeFile(executable, 'CHANGED_SOURCE');
  await expect(launch.metadataCommand('--version', signal, Date.now() + 10000)).rejects.toThrow(
    'cli-native-launch-source-changed',
  );
  expect(fixture.spawn).not.toHaveBeenCalled();
});

it('rejects foreign, reused and closed profile capabilities and a changed selected model before native spawn', async () => {
  const launch = await prepare(),
    signal = new AbortController().signal,
    home = path.join(root, 'epoch');
  await fs.mkdir(home);
  expect(() =>
    spawnQualifiedAgy(executable, [], {
      cwd: home,
      env: agyOwnedEnvironment(home),
      replaceEnv: true,
    }),
  ).toThrow('cli-native-launch-native-proof-required');
  launch.configureNative({
    signal,
    deadlineMs: Date.now() + 10000,
    modelId: 'selected-model',
    assertCurrent: () => launch.assertCurrent(signal),
  });
  await launch.registerProfile(home);
  expect(() =>
    spawnQualifiedAgy(executable, ['--model', 'foreign-model'], {
      cwd: home,
      env: agyOwnedEnvironment(home),
      replaceEnv: true,
    }),
  ).toThrow('cli-native-launch-model-proof-mismatch');
  expect(() =>
    spawnQualifiedAgy(executable, ['--model', 'selected-model'], {
      cwd: home,
      env: agyOwnedEnvironment(home),
      replaceEnv: true,
    }),
  ).toThrow('cli-native-launch-native-proof-required');
  await launch.close();
  expect(() =>
    spawnQualifiedAgy(executable, [], {
      cwd: home,
      env: agyOwnedEnvironment(home),
      replaceEnv: true,
    }),
  ).toThrow('cli-native-launch-native-proof-required');
  expect(fixture.spawn).not.toHaveBeenCalled();
});

it('waits for actual close before a completed authenticated metadata caller may remove its snapshot', async () => {
  const launch = await prepare();
  let child!: ChildProcessWithoutNullStreams;
  fixture.spawn.mockImplementation(
    (file: string, args: string[], options: unknown) =>
      (child = fakeAgyMetadataProcess(file, args, options, (_file, _args, _options, reply) =>
        reply(null, 'model\tOwned catalog'),
      )),
  );
  let active = true;
  const assertCurrent = vi.fn(async () => {
    expect(active).toBe(true);
  });
  expect(
    await launch.metadataCommand('models', new AbortController().signal, Date.now() + 10000, {
      home: root,
      assertCurrent,
    }),
  ).toContain('Owned catalog');
  expect(child.exitCode).toBe(0);
  expect(assertCurrent).toHaveBeenCalled();
  await launch.close();
  active = false;
});

it('preserves both qualified bootstrap/generation prefix slots while refusing foreign endpoints', async () => {
  const launch = await prepare(),
    signal = new AbortController().signal,
    endpoint = `http://127.0.0.1:23456/c/${'1'.repeat(64)}`;
  const home = path.join(root, 'current-epoch');
  await fs.mkdir(home);
  launch.configureNative({
    signal,
    deadlineMs: Date.now() + 10000,
    modelId: 'selected-model',
    endpoint,
    assertCurrent: () => launch.assertCurrent(signal),
  });
  await launch.registerProfile(home);
  const env = {
    ...agyOwnedEnvironment(home),
    CLOUD_CODE_URL: endpoint,
    JETSKI_SERVICE_ENDPOINT_URL: endpoint,
  };
  const child = spawnQualifiedAgy(executable, ['--model', 'selected-model'], {
    cwd: home,
    env,
    replaceEnv: true,
  });
  const actual = fixture.spawn.mock.calls[0][2] as { env: Record<string, string> };
  expect(actual.env.CLOUD_CODE_URL).toBe(endpoint);
  expect(actual.env.JETSKI_SERVICE_ENDPOINT_URL).toBe(endpoint);
  expect(await new Promise((resolve) => child.onExit(resolve))).toBe(0);
  const other = path.join(root, 'foreign-epoch');
  await fs.mkdir(other);
  await launch.registerProfile(other);
  expect(() =>
    spawnQualifiedAgy(executable, ['--model', 'selected-model'], {
      cwd: other,
      env: {
        ...agyOwnedEnvironment(other),
        CLOUD_CODE_URL: 'https://foreign.invalid',
        JETSKI_SERVICE_ENDPOINT_URL: endpoint,
      },
      replaceEnv: true,
    }),
  ).toThrow('cli-native-launch-environment-proof-mismatch');
  expect(fixture.spawn).toHaveBeenCalledTimes(1);
});
