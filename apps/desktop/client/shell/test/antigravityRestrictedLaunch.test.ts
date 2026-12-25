import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createServer, type Socket } from 'node:net';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { agyOwnedEnvironment, prepareAgyLaunch } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityLaunch';
import {
  agyRestrictedInvocationDeadline,
  attestAgyRuntimeAttributes,
  initializeAgyRuntimeDirectory,
  MAX_RESTRICTED_STDOUT_LINE_CHARS,
  resolveAgyRestrictedHelper,
  startAgyRestrictedProcess,
} from '@closure/pi-runtime-host/runtime/cliBridge/antigravityRestrictedLaunch';
import { prepareAgyMcpRuntime } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityMcpRuntime';

const isWin32X64 = process.platform === 'win32' && process.arch === 'x64';
const proofs: unknown[] = [];
const parse = JSON.parse.bind(JSON);
beforeAll(() => {
  vi.spyOn(JSON, 'parse').mockImplementation((...args: Parameters<typeof JSON.parse>) => {
    const value = parse(...args) as unknown;
    if (
      value &&
      typeof value === 'object' &&
      ['ready', 'closed', 'attributes', 'restore-failed'].includes(
        String((value as { type?: unknown }).type),
      )
    )
      proofs.push(value);
    return value;
  });
});
afterAll(async () => {
  vi.restoreAllMocks();
  const receipt = process.env.CLOSURE_AGY_RESTRICTED_RECEIPT;
  if (receipt) {
    if (
      !receipt
        .replace(/\\/g, '/')
        .includes(
          '/.trellis/tasks/10-11-cli-bridge-core-agy/production-restricted-backend-20261017/',
        )
    )
      throw new Error('Owned receipt root required');
    await fs.writeFile(receipt, JSON.stringify({ workerPid: process.pid, proofs }, null, 2), {
      flag: 'wx',
    });
  }
});

it('ships a verified app-owned x64 helper and clears ambient SSH selectors', async () => {
  if (isWin32X64) {
    expect(path.basename(await resolveAgyRestrictedHelper())).toBe('closure-agy-launch.exe');
  } else {
    await expect(resolveAgyRestrictedHelper()).rejects.toThrow(
      'cli-native-restricted-platform-unqualified',
    );
  }
  expect(agyOwnedEnvironment('C:\\owned')).not.toHaveProperty('SSH_CLIENT');
  expect(agyOwnedEnvironment('C:\\owned')).not.toHaveProperty('SSH_TTY');
  expect(agyOwnedEnvironment('C:\\owned')).not.toHaveProperty('SSH_CONNECTION');
});

// Credential-free installed/public-copy control is opt-in: this never searches
// a user's auth/profile or executes an arbitrary discovered real CLI by default.
it.runIf(!!process.env.CLOSURE_AGY_RESTRICTED_SOURCE)(
  'runs unmodified public version/help only through the native token Job backend',
  async () => {
    const source = await fs.realpath(process.env.CLOSURE_AGY_RESTRICTED_SOURCE!);
    const signal = new AbortController().signal;
    const launch = await prepareAgyLaunch(source, signal);
    try {
      const version = await launch.metadataCommand('--version', signal, Date.now() + 10000);
      expect(version).toMatch(/^\d+\.\d+\.\d+\r?\n$/);
      const help = await launch.metadataCommand('--help', signal, Date.now() + 30000);
      expect(help).toContain('Usage of agy.exe:');
    } finally {
      await launch.close();
    }
  },
  60000,
);

it('refuses cancellation before creating an executable or owned metadata directory', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'closure-agy-restricted-negative-'));
  const controller = new AbortController();
  controller.abort();
  try {
    await expect(
      prepareAgyLaunch(path.join(directory, 'absent.exe'), controller.signal),
    ).rejects.toMatchObject({ name: 'AbortError' });
  } finally {
    await fs.rmdir(directory);
  }
});

it.runIf(isWin32X64)(
  'refuses nonclosed fixed MCP preflight envelopes before any native launch or ACL lease',
  async () => {
    const home = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'closure-agy-preflight-negative-')),
    );
    const directory = path.join(home, 'bridge', 'runtime');
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(
      path.join(home, 'marker.json'),
      JSON.stringify({ pid: process.pid, marker: randomUUID() }),
    );
    const runtime = {
      directory,
      executable: path.join(directory, 'closure-runtime.exe'),
      executableDigest: '0'.repeat(64),
      assertCurrent: async () => {},
    };
    const name = '\\\\.\\pipe\\closure-agy-bridge-preflight-synthetic-unit';
    const input: Parameters<typeof startAgyRestrictedProcess>[0] = {
      executable: runtime.executable,
      sourceDigest: runtime.executableDigest,
      args: [],
      cwd: home,
      home,
      signal: new AbortController().signal,
      deadlineMs: Date.now() + 10000,
      runtime,
      pipe: { name, assertCurrent: async () => {} },
      mcpPreflight: true,
      assertCurrent: async () => {},
      environment: {
        ...agyOwnedEnvironment(home),
        ELECTRON_RUN_AS_NODE: '1',
        CLOSURE_BRIDGE_NATIVE_ONLY: '1',
        CLOSURE_BRIDGE_PIPE: name,
        CLOSURE_BRIDGE_TOKEN: 'a'.repeat(64),
      },
    };
    const mutations = [
      { runtimeSmoke: true },
      { args: ['untrusted-script.mjs'] },
      { runtime: undefined },
      { environment: { ...input.environment, CLOSURE_BRIDGE_PIPE: `${name}-foreign` } },
      { environment: { ...input.environment, CLOSURE_BRIDGE_TOOLS_JSON: 'untrusted-face.json' } },
    ];
    const before = proofs.length;
    try {
      for (const mutation of mutations) {
        const run = startAgyRestrictedProcess({ ...input, ...mutation });
        await expect(run.closed).rejects.toThrow(/runtime-smoke-proof|mcp-preflight-proof/);
        expect(run.child.hasExited()).toBe(true);
      }
      expect(proofs).toHaveLength(before);
      expect(await fs.readdir(directory)).toEqual([]);
    } finally {
      await fs.unlink(path.join(home, 'marker.json'));
      await fs.rmdir(directory);
      await fs.rmdir(path.dirname(directory));
      await fs.rmdir(home);
    }
  },
);

it.runIf(isWin32X64)(
  'attests actual regular/directory/missing/reparse attributes through the readonly app-helper and closes before returning',
  async () => {
    const root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'closure-agy-attributes-test-')),
    );
    const folder = path.join(root, 'owned'),
      file = path.join(folder, 'marker.txt'),
      link = path.join(root, 'owned-junction');
    await fs.mkdir(folder);
    await fs.writeFile(file, 'READONLY_ATTRIBUTE_FIXTURE');
    await fs.symlink(folder, link, 'junction');
    try {
      const rows = await attestAgyRuntimeAttributes(
        [root, file, path.join(root, 'missing'), link],
        new AbortController().signal,
        Date.now() + 10000,
      );
      expect(rows).toHaveLength(4);
      expect(rows[0].error).toBe(0);
      expect(rows[0].attributes & 0x10).toBe(0x10);
      expect(rows[1].error).toBe(0);
      expect(rows[1].attributes & 0x400).toBe(0);
      expect(rows[2]).toEqual({ attributes: 0xffffffff, error: 2 });
      expect(rows[3].error).toBe(0);
      expect(rows[3].attributes & 0x400).toBe(0x400);
      expect(await fs.readFile(file, 'utf8')).toBe('READONLY_ATTRIBUTE_FIXTURE');
    } finally {
      await fs.unlink(link);
      await fs.unlink(file);
      await fs.rmdir(folder);
      await fs.rmdir(root);
    }
  },
  15000,
);

it('refuses an expired/cancelled or noncanonical attributes request before any helper execution', async () => {
  const controller = new AbortController();
  controller.abort(new Error('ORIGINAL_ATTRIBUTE_CANCEL'));
  await expect(
    attestAgyRuntimeAttributes(['C:\\owned'], controller.signal, Date.now() + 10000),
  ).rejects.toThrow('ORIGINAL_ATTRIBUTE_CANCEL');
  await expect(
    attestAgyRuntimeAttributes(['C:\\owned'], new AbortController().signal, Date.now() - 1),
  ).rejects.toThrow('attributes-deadline');
  await expect(
    attestAgyRuntimeAttributes(
      ['\\\\foreign\\share'],
      new AbortController().signal,
      Date.now() + 10000,
    ),
  ).rejects.toThrow('attributes-paths');
});

it.runIf(isWin32X64)(
  'attests exact owned files beyond MAX_PATH without changing global path settings or canonical witnesses',
  async () => {
    const root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'closure-agy-long-path-test-')),
    );
    const directory = path.join(root, 'a'.repeat(100), 'b'.repeat(100)),
      file = path.join(directory, 'marker.json');
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(file, 'OWNED_LONG_PATH');
    try {
      expect(file.length).toBeGreaterThan(260);
      const rows = await attestAgyRuntimeAttributes(
        [directory, file],
        new AbortController().signal,
        Date.now() + 10000,
      );
      expect(rows.map((row) => row.error)).toEqual([0, 0]);
      expect(rows[0].attributes & 0x10).toBe(0x10);
      expect(rows[1].attributes & 0x10).toBe(0);
    } finally {
      await fs.unlink(file);
      await fs.rmdir(directory);
      await fs.rmdir(path.dirname(directory));
      await fs.rmdir(root);
    }
  },
);

it.runIf(isWin32X64)(
  'atomically creates only an absent owned runtime with a private initial descriptor and refuses reuse or cancellation',
  async () => {
    const root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'closure-agy-runtime-create-test-')),
    );
    await fs.mkdir(path.join(root, 'bridge'));
    await fs.writeFile(
      path.join(root, 'marker.json'),
      JSON.stringify({ pid: process.pid, marker: randomUUID() }),
    );
    const signal = new AbortController().signal,
      current = vi.fn(async () => {});
    let creationProved = false;
    try {
      const created = await initializeAgyRuntimeDirectory(
        root,
        signal,
        Date.now() + 10000,
        current,
      );
      creationProved = true;
      const stat = await fs.lstat(created.directory, { bigint: true });
      expect(created).toEqual({
        created: true,
        directory: path.join(root, 'bridge', 'runtime'),
        dev: String(stat.dev),
        ino: String(stat.ino),
      });
      expect(await fs.readdir(created.directory)).toEqual([]);
      await expect(
        initializeAgyRuntimeDirectory(root, signal, Date.now() + 10000, current),
      ).rejects.toThrow('runtime-initialization-existing');
      await fs.writeFile(path.join(created.directory, 'owned.txt'), 'UNCHANGED_ON_REFUSAL');
      const controller = new AbortController();
      controller.abort(new Error('ORIGINAL_CREATION_CANCEL'));
      await expect(
        initializeAgyRuntimeDirectory(root, controller.signal, Date.now() + 10000, current),
      ).rejects.toThrow('ORIGINAL_CREATION_CANCEL');
      expect(await fs.readFile(path.join(created.directory, 'owned.txt'), 'utf8')).toBe(
        'UNCHANGED_ON_REFUSAL',
      );
      await fs.unlink(path.join(created.directory, 'owned.txt'));
      await fs.rmdir(created.directory);
    } finally {
      if (creationProved) {
        await fs.unlink(path.join(root, 'marker.json'));
        await fs.rmdir(path.join(root, 'bridge'));
        await fs.rmdir(root);
      }
    }
  },
);

it.runIf(isWin32X64)(
  'closes real fixed runtime and authenticated MCP children with exact ACL restoration',
  async () => {
    const home = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'closure-agy-fixed-lifetime-')),
    );
    const owner = JSON.stringify({ pid: process.pid, marker: randomUUID() });
    await fs.mkdir(path.join(home, 'bridge'));
    await fs.mkdir(path.join(home, 'temp'));
    await fs.writeFile(path.join(home, 'marker.json'), owner);
    const signal = new AbortController().signal,
      deadlineMs = Date.now() + 75000;
    const current = async () => {
      signal.throwIfAborted();
      expect(await fs.readFile(path.join(home, 'marker.json'), 'utf8')).toBe(owner);
    };
    const runtime = await prepareAgyMcpRuntime(
      process.execPath,
      home,
      signal,
      (paths) => attestAgyRuntimeAttributes(paths, signal, deadlineMs),
      () => initializeAgyRuntimeDirectory(home, signal, deadlineMs, current),
    );
    const acl = async (): Promise<readonly string[]> => {
      const { stdout } = await promisify(execFile)(
        path.join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          '$ErrorActionPreference = "Stop"; $env:CLOSURE_ACL_INSPECT_PATHS | ConvertFrom-Json | ForEach-Object { (Get-Acl -LiteralPath $_ -ErrorAction Stop).Sddl } | ConvertTo-Json -Compress',
        ],
        {
          windowsHide: true,
          timeout: 10000,
          env: {
            SystemDrive: process.env.SystemDrive,
            SystemRoot: process.env.SystemRoot,
            WINDIR: process.env.WINDIR,
            TEMP: path.join(home, 'temp'),
            TMP: path.join(home, 'temp'),
            HOME: home,
            USERPROFILE: home,
            CLOSURE_ACL_INSPECT_PATHS: JSON.stringify([home, runtime.directory]),
          },
        },
      );
      const values: unknown = JSON.parse(stdout);
      if (
        !Array.isArray(values) ||
        values.length !== 2 ||
        !values.every(
          (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0,
        )
      ) {
        throw new Error('Expected exactly two nonempty ACL SDDL strings');
      }
      return values;
    };
    const before = await acl(),
      proofStart = proofs.length;
    // The existing fixed mode2 preflight uses a separate 64-hex hello token, not
    // a business Registry UUID. This server verifies only that hello; all MCP
    // initialize/list/EOF handling runs in the real original resource process.
    const name = `\\\\.\\pipe\\closure-agy-bridge-preflight-${randomUUID()}`,
      token = randomBytes(32).toString('hex');
    let greeted = false,
      protocolFailure: Error | undefined;
    const sockets = new Set<Socket>();
    const server = createServer((socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('error', (error) => {
        protocolFailure ??= error;
      });
      let text = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk) => {
        text += chunk;
        if (text.length > 256 || greeted) {
          protocolFailure ??= new Error('Unexpected fixed preflight data');
          socket.destroy();
          return;
        }
        if (!text.endsWith('\n')) return;
        if (text !== JSON.stringify({ op: 'hello', token }) + '\n') {
          protocolFailure ??= new Error('Unexpected fixed preflight hello');
          socket.destroy();
          return;
        }
        greeted = true;
        text = '';
        socket.write('{"op":"welcome","ok":true}\n');
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(name, resolve);
    });
    const runs: ReturnType<typeof startAgyRestrictedProcess>[] = [];
    let lifetimeProved = false;
    const removeOwnedHome = async () => {
      if (
        path.dirname(await fs.realpath(home)) !== (await fs.realpath(os.tmpdir())) ||
        !path.basename(home).startsWith('closure-agy-fixed-lifetime-')
      )
        throw new Error('Fixed lifetime cleanup boundary');
      await fs.rm(home, { recursive: true, force: true });
    };
    try {
      const mode1 = startAgyRestrictedProcess({
        executable: runtime.executable,
        sourceDigest: runtime.executableDigest,
        args: [],
        cwd: home,
        home,
        environment: { ...agyOwnedEnvironment(home), ELECTRON_RUN_AS_NODE: '1' },
        signal,
        deadlineMs,
        runtime,
        runtimeSmoke: true,
        assertCurrent: current,
      });
      runs.push(mode1);
      const output: string[] = [],
        errors: string[] = [];
      mode1.child.onStdoutLine((line) => output.push(line));
      mode1.child.onStderrData((text) => errors.push(text));
      await mode1.child.writeLine('CLOSURE_AGY_SMOKE');
      mode1.child.endStdin();
      await mode1.closed;
      expect(output).toEqual(['CLOSURE_AGY_NODE_SMOKE']);
      expect(errors.join('')).toBe('CLOSURE_AGY_NODE_STDERR\n');
      expect(await acl()).toEqual(before);
      await fs.copyFile(
        fileURLToPath(new URL('../resources/agy-bridge/mcpServer.mjs', import.meta.url)),
        path.join(home, 'bridge/mcpServer.mjs'),
      );
      const mode2 = startAgyRestrictedProcess({
        executable: runtime.executable,
        sourceDigest: runtime.executableDigest,
        args: [],
        cwd: home,
        home,
        signal,
        deadlineMs,
        runtime,
        mcpPreflight: true,
        assertCurrent: current,
        pipe: {
          name,
          async assertCurrent() {
            if (protocolFailure) throw protocolFailure;
            if (!server.listening) throw new Error('Owned preflight server changed');
          },
        },
        environment: {
          ...agyOwnedEnvironment(home),
          ELECTRON_RUN_AS_NODE: '1',
          CLOSURE_BRIDGE_NATIVE_ONLY: '1',
          CLOSURE_BRIDGE_PIPE: name,
          CLOSURE_BRIDGE_TOKEN: token,
        },
      });
      runs.push(mode2);
      const frames: Record<string, unknown>[] = [];
      let receive: ((value: Record<string, unknown>) => void) | undefined;
      mode2.child.onStdoutLine((line) => {
        const frame = JSON.parse(line) as Record<string, unknown>;
        if (receive) {
          const deliver = receive;
          receive = undefined;
          deliver(frame);
        } else frames.push(frame);
      });
      const next = () =>
        frames.length
          ? Promise.resolve(frames.shift()!)
          : Promise.race([
              new Promise<Record<string, unknown>>((resolve) => {
                receive = resolve;
              }),
              mode2.closed.then(() => {
                throw new Error('Fixed MCP ended before its response');
              }),
            ]);
      await mode2.child.writeLine(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-11-25', capabilities: {} },
        }),
      );
      expect(await next()).toMatchObject({ id: 1, result: { protocolVersion: '2025-11-25' } });
      await mode2.child.writeLine(
        JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      );
      await mode2.child.writeLine(
        JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      );
      expect(await next()).toMatchObject({ id: 2, result: { tools: [] } });
      mode2.child.endStdin();
      await mode2.closed;
      expect(await acl()).toEqual(before);
      expect(greeted).toBe(true);
      expect(protocolFailure).toBeUndefined();
      const observed = proofs.slice(proofStart) as Array<Record<string, unknown>>;
      expect(observed.filter((frame) => frame.type === 'ready')).toMatchObject([
        { denyOnly: true, job: true, runtimeRx: true },
        { denyOnly: true, job: true, runtimeRx: true },
      ]);
      expect(observed.filter((frame) => frame.type === 'closed')).toMatchObject([
        { ok: true, resumed: true, jobEmpty: true, restored: true, childExit: 0 },
        { ok: true, resumed: true, jobEmpty: true, restored: true, childExit: 0 },
      ]);
      expect(observed.some((frame) => frame.type === 'restore-failed')).toBe(false);
      lifetimeProved = true;
    } finally {
      for (const run of runs) {
        run.child.kill();
        await run.closed.catch(() => {});
      }
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      // A failed physical proof retains its owned files and ACL witnesses.
      if (lifetimeProved) await removeOwnedHome();
    }
  },
  100000,
);

it.runIf(!!process.env.CLOSURE_AGY_RESTRICTED_SOURCE)(
  'runs the exact owned App runtime with restricted RX and fixed stdio smoke before a native profile is usable',
  async () => {
    const home = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'closure-agy-runtime-smoke-test-')),
    );
    await fs.mkdir(path.join(home, 'bridge'));
    await fs.mkdir(path.join(home, 'temp'));
    await fs.writeFile(
      path.join(home, 'marker.json'),
      JSON.stringify({ pid: process.pid, marker: randomUUID() }),
    );
    const launch = await prepareAgyLaunch(process.env.CLOSURE_AGY_RESTRICTED_SOURCE!);
    const controller = new AbortController(),
      deadlineMs = Date.now() + 90000;
    launch.configureNative({
      signal: controller.signal,
      deadlineMs,
      assertCurrent: () => launch.assertCurrent(controller.signal),
    });
    let failure: unknown;
    try {
      const runtime = await launch.prepareRuntime(process.execPath, home);
      await launch.registerProfile(home, undefined, runtime);
      expect(runtime.copiedBytes).toBeGreaterThan(100 * 1024 * 1024);
      expect(runtime.files[0].sha256).toBe(runtime.executableDigest);
      await runtime.assertCurrent(controller.signal);
      await launch.finishProcesses();
      await launch.assertCurrent();
    } catch (error) {
      failure = error;
    }
    try {
      await launch.close();
      // Only after exact helper close/Job-empty/ACL restoration succeeded.
      const canonical = await fs.realpath(home),
        temporary = await fs.realpath(os.tmpdir());
      if (
        path.dirname(canonical) !== temporary ||
        !path.basename(canonical).startsWith('closure-agy-runtime-smoke-test-')
      )
        throw new Error('Owned runtime smoke cleanup boundary');
      await fs.rm(canonical, { recursive: true, force: true });
    } catch (error) {
      failure ??= error;
    }
    if (failure) throw failure;
  },
  100000,
);

it.runIf(!!process.env.CLOSURE_AGY_SYNTHETIC_CHILD)(
  'enforces deny-only Credential Manager refusal and drains actual descendant Job and stdio',
  async () => {
    const source = await fs.realpath(process.env.CLOSURE_AGY_SYNTHETIC_CHILD!);
    const directory = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'closure-agy-token-test-')),
    );
    const home = path.join(directory, 'home'),
      denied = path.join(directory, 'denied');
    await fs.mkdir(home);
    await fs.mkdir(denied);
    await fs.writeFile(
      path.join(home, 'marker.json'),
      JSON.stringify({ pid: process.pid, marker: randomUUID() }),
    );
    await fs.writeFile(path.join(home, 'marker.txt'), 'OWNED_SYNTHETIC_MARKER');
    const controller = new AbortController();
    const environment = {
      SystemRoot: process.env.SystemRoot!,
      WINDIR: process.env.WINDIR!,
      HOME: home,
      USERPROFILE: home,
      APPDATA: path.join(home, 'appdata'),
      LOCALAPPDATA: path.join(home, 'local'),
      TEMP: path.join(home, 'temp'),
      TMP: path.join(home, 'temp'),
      CLOSURE_BOUNDARY_MARKER: 'SYNTHETIC_ONLY',
    };
    const launched = startAgyRestrictedProcess({
      executable: source,
      sourceDigest: createHash('sha256')
        .update(await fs.readFile(source))
        .digest('hex'),
      args: [home, denied, `Closure-Nonexistent-Probe-${randomUUID()}`, 'hold'],
      cwd: home,
      home,
      environment,
      signal: controller.signal,
      deadlineMs: Date.now() + 10000,
      assertCurrent: async () => {
        if (controller.signal.aborted) throw controller.signal.reason;
      },
    });
    const lines: string[] = [];
    launched.child.onStdoutLine((line) => lines.push(line));
    try {
      await launched.child.writeLine('OWNED_STDIN');
      const frame = await new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error('Synthetic child observation deadline')),
          9000,
        );
        const receive = (line: string) => {
          clearTimeout(timer);
          resolve(JSON.parse(line) as Record<string, unknown>);
        };
        if (lines.length) receive(lines[0]);
        else launched.child.onStdoutLine(receive);
      });
      expect(frame).toMatchObject({
        userDenyOnly: true,
        logonSidEnabled: true,
        credentialOk: false,
        credentialError: 5,
        credentialContentRead: false,
        ownedMarkerRead: true,
        ownedWriteRead: true,
        ownedDelete: true,
        stdinMatches: true,
        unexpectedEnv: 0,
        descendantError: 0,
      });
      expect(frame.descendantPid).toBeGreaterThan(0);
      launched.child.kill();
      await launched.closed;
      expect(launched.child.hasExited()).toBe(true);
    } finally {
      launched.child.kill();
      await launched.closed.catch(() => {});
      // Only the exact files this fixture created; a failed boundary is retained.
      if (launched.child.hasExited()) {
        await fs.unlink(path.join(home, 'marker.txt'));
        await fs.unlink(path.join(home, 'marker.json'));
        await fs.rmdir(home);
        await fs.rmdir(denied);
        await fs.rmdir(directory);
      }
    }
  },
  20000,
);

it('encodes no generation deadline only for the private mode0 permit; fixed modes and metadata stay finite', async () => {
  const deadlineMs = Date.now() + 30_000;
  expect(agyRestrictedInvocationDeadline({ deadlineMs: Date.now() - 1, generation: true })).toBe(0);
  expect(agyRestrictedInvocationDeadline({ deadlineMs })).toBe(deadlineMs);
  expect(agyRestrictedInvocationDeadline({ deadlineMs, runtimeSmoke: true })).toBe(deadlineMs);
  expect(agyRestrictedInvocationDeadline({ deadlineMs, mcpPreflight: true })).toBe(deadlineMs);
  expect(() =>
    agyRestrictedInvocationDeadline({ deadlineMs, generation: true, runtimeSmoke: true }),
  ).toThrow('generation-mode');
  expect(() =>
    agyRestrictedInvocationDeadline({ deadlineMs, generation: true, mcpPreflight: true }),
  ).toThrow('generation-mode');
  expect(() => agyRestrictedInvocationDeadline({ deadlineMs: Date.now() - 1 })).toThrow(
    'deadline-exceeded',
  );
  const native = await fs.readFile(
    path.join(process.cwd(), 'native/agyRestrictedLaunch/entry.c'),
    'utf8',
  );
  expect(native).toContain('generationWithoutDeadline=deadline==0');
  expect(native).toContain('if(mode!=0)goto done;deadline=now_ms()+60000');
  expect(native).toContain('resumed=TRUE;if(generationWithoutDeadline)deadline=0');
  expect(native).toContain('(deadline&&now_ms()>=deadline)');
  expect(native).toContain('WaitForSingleObject(parent,0)!=WAIT_TIMEOUT');
});

it.runIf(isWin32X64)(
  'retries transient Windows EPERM/EBUSY locks during post-proof restricted directory cleanup without turning exit code 0 into null',
  async () => {
    const home = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'closure-agy-cleanup-retry-test-')),
    );
    await fs.mkdir(path.join(home, 'temp'));
    await fs.writeFile(
      path.join(home, 'marker.json'),
      JSON.stringify({ pid: process.pid, marker: randomUUID() }),
    );
    const realUnlink = fs.unlink.bind(fs);
    const realRmdir = fs.rmdir.bind(fs);
    let transientUnlink = false;
    let transientRmdir = false;
    const unlinkSpy = vi.spyOn(fs, 'unlink').mockImplementation(async (target) => {
      if (
        !transientUnlink &&
        String(target).endsWith(`${path.sep}agy.exe`) &&
        String(target).includes('closure-agy-restricted-')
      ) {
        transientUnlink = true;
        throw Object.assign(new Error('EPERM: operation not permitted, unlink'), { code: 'EPERM' });
      }
      return realUnlink(target);
    });
    const rmdirSpy = vi.spyOn(fs, 'rmdir').mockImplementation(async (target) => {
      if (!transientRmdir && path.basename(String(target)).startsWith('closure-agy-restricted-')) {
        transientRmdir = true;
        throw Object.assign(new Error('EBUSY: resource busy or locked, rmdir'), { code: 'EBUSY' });
      }
      return realRmdir(target);
    });
    try {
      const source = await fs.realpath(
        path.join(process.env.SystemRoot!, 'System32', 'hostname.exe'),
      );
      const digest = createHash('sha256')
        .update(await fs.readFile(source))
        .digest('hex');
      const exitCodes: Array<number | null> = [];
      const launched = startAgyRestrictedProcess({
        executable: source,
        sourceDigest: digest,
        args: [],
        cwd: home,
        home,
        environment: agyOwnedEnvironment(home),
        signal: new AbortController().signal,
        deadlineMs: Date.now() + 30_000,
        assertCurrent: async () => {},
      });
      launched.child.onExit((code) => exitCodes.push(code));
      await launched.closed;
      expect(transientUnlink).toBe(true);
      expect(transientRmdir).toBe(true);
      expect(exitCodes).toEqual([0]);
    } finally {
      unlinkSpy.mockRestore();
      rmdirSpy.mockRestore();
      await fs.unlink(path.join(home, 'marker.json')).catch(() => {});
      await fs.rmdir(path.join(home, 'temp')).catch(() => {});
      await fs.rmdir(home).catch(() => {});
    }
  },
  45_000,
);

it.runIf(isWin32X64)(
  'admits a 5-hour generation deadline in mode0 and kills oversized unterminated stdout streams with cli-native-restricted-stdout-line-limit',
  async () => {
    const home = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'closure-agy-stdout-limit-test-')),
    );
    await fs.mkdir(path.join(home, 'temp'));
    await fs.writeFile(
      path.join(home, 'marker.json'),
      JSON.stringify({ pid: process.pid, marker: randomUUID() }),
    );
    try {
      const source = await fs.realpath(path.join(process.env.SystemRoot!, 'System32', 'cmd.exe'));
      const digest = createHash('sha256')
        .update(await fs.readFile(source))
        .digest('hex');
      const payloadFile = path.join(home, 'overflow.txt');
      const runnerCmd = path.join(home, 'overflow.cmd');
      await fs.writeFile(
        payloadFile,
        `${'a'.repeat(MAX_RESTRICTED_STDOUT_LINE_CHARS + 256)}\ntrailing-after-overflow\n`,
      );
      await fs.writeFile(runnerCmd, '@type overflow.txt\r\n');
      const deliveredLines: string[] = [];
      const launched = startAgyRestrictedProcess({
        executable: source,
        sourceDigest: digest,
        args: ['/d', '/c', 'overflow.cmd'],
        cwd: home,
        home,
        environment: agyOwnedEnvironment(home),
        signal: new AbortController().signal,
        deadlineMs: Date.now() + 5 * 60 * 60_000,
        generation: true,
        assertCurrent: async () => {},
      });
      launched.child.onStdoutLine((line) => deliveredLines.push(line));
      await expect(launched.closed).rejects.toThrow('cli-native-restricted-stdout-line-limit');
      expect(deliveredLines).toEqual([]);
    } finally {
      await fs.unlink(path.join(home, 'overflow.cmd')).catch(() => {});
      await fs.unlink(path.join(home, 'overflow.txt')).catch(() => {});
      await fs.unlink(path.join(home, 'marker.json')).catch(() => {});
      await fs.rmdir(path.join(home, 'temp')).catch(() => {});
      await fs.rmdir(home).catch(() => {});
    }
  },
  45_000,
);

it.runIf(isWin32X64)(
  'reuses cached Win32 restricted binary slots without re-copying, isolates concurrent slots, and prunes beyond 2 digests',
  async () => {
    const scratch = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'closure-agy-slot-pool-test-')),
    );
    const homeA = path.join(scratch, 'home-a');
    const homeB = path.join(scratch, 'home-b');
    await fs.mkdir(path.join(homeA, 'temp'), { recursive: true });
    await fs.mkdir(path.join(homeB, 'temp'), { recursive: true });
    await fs.writeFile(
      path.join(homeA, 'marker.json'),
      JSON.stringify({ pid: process.pid, marker: randomUUID() }),
    );
    await fs.writeFile(
      path.join(homeB, 'marker.json'),
      JSON.stringify({ pid: process.pid, marker: randomUUID() }),
    );

    const cacheRoot = path.join(await fs.realpath(os.tmpdir()), 'closure-agy-bin-cache');
    const syntheticDigests: string[] = [];
    try {
      const heldExe = await fs.realpath(path.join(process.env.SystemRoot!, 'System32', 'cmd.exe'));
      const baseHostname = await fs.readFile(
        await fs.realpath(path.join(process.env.SystemRoot!, 'System32', 'hostname.exe')),
      );
      const makeVariant = async (tag: string) => {
        const bytes = Buffer.concat([
          baseHostname,
          Buffer.from(`CLOSURE_SLOT_TEST_${tag}_${randomUUID()}`),
        ]);
        const digest = createHash('sha256').update(bytes).digest('hex');
        const exeFile = path.join(scratch, `synthetic-${tag}.exe`);
        await fs.writeFile(exeFile, bytes);
        syntheticDigests.push(digest);
        return { exeFile, digest };
      };
      const v1 = await makeVariant('v1');
      const v2 = await makeVariant('v2');
      const v3 = await makeVariant('v3');

      // 1. First launch populates slot-0/agy.exe and cleans marker.json + acl-*.sddl on exit
      const run1 = startAgyRestrictedProcess({
        executable: v1.exeFile,
        sourceDigest: v1.digest,
        args: [],
        cwd: homeA,
        home: homeA,
        environment: agyOwnedEnvironment(homeA),
        signal: new AbortController().signal,
        deadlineMs: Date.now() + 30_000,
        reuseRestrictedBinaryCache: true,
        assertCurrent: async () => {},
      });
      await run1.closed;
      const v1Slot0 = path.join(cacheRoot, v1.digest, 'slot-0');
      expect(await fs.readdir(v1Slot0)).toEqual(['agy.exe']);
      expect(
        (await fs.readdir(path.join(cacheRoot, v1.digest))).some((name) => name.endsWith('.lock')),
      ).toBe(false);

      // 2. Second launch with same digest reuses slot-0/agy.exe with zero fs.copyFile calls
      const copySpy = vi.spyOn(fs, 'copyFile');
      try {
        const run2 = startAgyRestrictedProcess({
          executable: v1.exeFile,
          sourceDigest: v1.digest,
          args: [],
          cwd: homeA,
          home: homeA,
          environment: agyOwnedEnvironment(homeA),
          signal: new AbortController().signal,
          deadlineMs: Date.now() + 30_000,
          reuseRestrictedBinaryCache: true,
          assertCurrent: async () => {},
        });
        await run2.closed;
        expect(copySpy).not.toHaveBeenCalled();
      } finally {
        copySpy.mockRestore();
      }

      // 3. Concurrent launches check out distinct slot-0 and slot-1 without collision
      const nodeDigest = createHash('sha256')
        .update(await fs.readFile(heldExe))
        .digest('hex');
      syntheticDigests.push(nodeDigest);
      await fs.writeFile(path.join(homeA, 'hold.cmd'), '@echo SLOT_READY\r\n@set /p x=\r\n');
      await fs.writeFile(path.join(homeB, 'hold.cmd'), '@echo SLOT_READY\r\n@set /p x=\r\n');
      const startHeldNode = (home: string) => {
        let markReady!: () => void;
        const ready = new Promise<void>((resolve) => {
          markReady = resolve;
        });
        const proc = startAgyRestrictedProcess({
          executable: heldExe,
          sourceDigest: nodeDigest,
          args: ['/d', '/c', 'hold.cmd'],
          cwd: home,
          home,
          environment: agyOwnedEnvironment(home),
          signal: new AbortController().signal,
          deadlineMs: Date.now() + 45_000,
          generation: true,
          reuseRestrictedBinaryCache: true,
          assertCurrent: async () => {},
        });
        proc.child.onStdoutLine((line) => {
          if (line.trim() === 'SLOT_READY') markReady();
        });
        return { proc, ready };
      };
      const c1 = startHeldNode(homeA);
      const c2 = startHeldNode(homeB);
      try {
        await Promise.all([c1.ready, c2.ready]);
        const nodeDigestEntries = await fs.readdir(path.join(cacheRoot, nodeDigest));
        expect(nodeDigestEntries).toEqual(
          expect.arrayContaining(['slot-0', 'slot-1', 'slot-0.lock', 'slot-1.lock']),
        );
        c1.proc.child.endStdin();
        c2.proc.child.endStdin();
        await Promise.all([c1.proc.closed, c2.proc.closed]);
      } finally {
        c1.proc.child.kill();
        c2.proc.child.kill();
        await Promise.allSettled([c1.proc.closed, c2.proc.closed]);
      }

      // 4. Launching v2 then v3 prunes older non-busy digest directories down to <= 2
      await new Promise((resolve) => setTimeout(resolve, 25));
      const runV2 = startAgyRestrictedProcess({
        executable: v2.exeFile,
        sourceDigest: v2.digest,
        args: [],
        cwd: homeA,
        home: homeA,
        environment: agyOwnedEnvironment(homeA),
        signal: new AbortController().signal,
        deadlineMs: Date.now() + 30_000,
        reuseRestrictedBinaryCache: true,
        assertCurrent: async () => {},
      });
      await runV2.closed;
      await new Promise((resolve) => setTimeout(resolve, 25));
      const runV3 = startAgyRestrictedProcess({
        executable: v3.exeFile,
        sourceDigest: v3.digest,
        args: [],
        cwd: homeA,
        home: homeA,
        environment: agyOwnedEnvironment(homeA),
        signal: new AbortController().signal,
        deadlineMs: Date.now() + 30_000,
        reuseRestrictedBinaryCache: true,
        assertCurrent: async () => {},
      });
      await runV3.closed;
      const remainingDigests = (await fs.readdir(cacheRoot)).filter(
        (name) => /^[a-f0-9]{64}$/.test(name) && syntheticDigests.includes(name),
      );
      expect(remainingDigests.length).toBeLessThanOrEqual(2);
      expect(remainingDigests).toEqual(expect.arrayContaining([v2.digest, v3.digest]));
      expect(remainingDigests).not.toContain(v1.digest);
      expect(remainingDigests).not.toContain(nodeDigest);
    } finally {
      for (const digest of syntheticDigests) {
        await fs.rm(path.join(cacheRoot, digest), { recursive: true, force: true }).catch(() => {});
      }
      await fs.rm(scratch, { recursive: true, force: true }).catch(() => {});
    }
  },
  90_000,
);

it.runIf(isWin32X64)(
  'reclaims orphan .lock left by a dead PID when marker.json is absent, while preserving locks with active marker.json or live PID',
  async () => {
    const scratch = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'closure-agy-dead-lock-test-')),
    );
    const home = path.join(scratch, 'home');
    await fs.mkdir(path.join(home, 'temp'), { recursive: true });
    await fs.writeFile(
      path.join(home, 'marker.json'),
      JSON.stringify({ pid: process.pid, marker: randomUUID() }),
    );

    const cacheRoot = path.join(await fs.realpath(os.tmpdir()), 'closure-agy-bin-cache');
    let digest = '';
    try {
      const hostnameExe = await fs.realpath(
        path.join(process.env.SystemRoot!, 'System32', 'hostname.exe'),
      );
      // Spawn a short-lived process and wait for exit so we hold a genuinely dead PID (ESRCH).
      const { spawn } = await import('node:child_process');
      const deadPid = await new Promise<number>((resolve, reject) => {
        const child = spawn(hostnameExe, [], { windowsHide: true, stdio: 'ignore' });
        child.once('error', reject);
        child.once('close', () => {
          if (!child.pid) reject(new Error('missing child pid'));
          else resolve(child.pid);
        });
      });
      expect(() => process.kill(deadPid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));

      const baseBytes = await fs.readFile(hostnameExe);
      const variantBytes = Buffer.concat([
        baseBytes,
        Buffer.from(`CLOSURE_DEAD_LOCK_${randomUUID()}`),
      ]);
      digest = createHash('sha256').update(variantBytes).digest('hex');
      const exeFile = path.join(scratch, 'synthetic-dead-lock.exe');
      await fs.writeFile(exeFile, variantBytes);

      // 1. Seed slot-0/agy.exe cleanly so marker.json is removed on exit.
      const seedRun = startAgyRestrictedProcess({
        executable: exeFile,
        sourceDigest: digest,
        args: [],
        cwd: home,
        home,
        environment: agyOwnedEnvironment(home),
        signal: new AbortController().signal,
        deadlineMs: Date.now() + 30_000,
        reuseRestrictedBinaryCache: true,
        assertCurrent: async () => {},
      });
      await seedRun.closed;

      const digestDir = path.join(cacheRoot, digest);
      const slot0Dir = path.join(digestDir, 'slot-0');
      const slot0Lock = path.join(digestDir, 'slot-0.lock');
      expect(await fs.readdir(slot0Dir)).toEqual(['agy.exe']);

      // 2. Plant orphan slot-0.lock with deadPid (no marker.json in slot-0) -> reclaimed & slot-0 reused with 0 copies!
      await fs.writeFile(
        slot0Lock,
        JSON.stringify({ pid: deadPid, nonce: 'orphan-crashed-lock' }),
        {
          flag: 'wx',
        },
      );
      const copySpy = vi.spyOn(fs, 'copyFile');
      try {
        const reclaimRun = startAgyRestrictedProcess({
          executable: exeFile,
          sourceDigest: digest,
          args: [],
          cwd: home,
          home,
          environment: agyOwnedEnvironment(home),
          signal: new AbortController().signal,
          deadlineMs: Date.now() + 30_000,
          reuseRestrictedBinaryCache: true,
          assertCurrent: async () => {},
        });
        await reclaimRun.closed;
        expect(copySpy).not.toHaveBeenCalled();
      } finally {
        copySpy.mockRestore();
      }
      expect(await fs.readdir(digestDir)).toEqual(['slot-0']);

      // 3. Guard: when marker.json IS present alongside deadPid lock, slot-0 is NOT reclaimed and falls through to slot-1.
      await fs.writeFile(
        slot0Lock,
        JSON.stringify({ pid: deadPid, nonce: 'unrestored-acl-marker' }),
        { flag: 'wx' },
      );
      await fs.writeFile(
        path.join(slot0Dir, 'marker.json'),
        JSON.stringify({ pid: deadPid, marker: 'dirty' }),
        { flag: 'wx' },
      );
      const fallbackRun = startAgyRestrictedProcess({
        executable: exeFile,
        sourceDigest: digest,
        args: [],
        cwd: home,
        home,
        environment: agyOwnedEnvironment(home),
        signal: new AbortController().signal,
        deadlineMs: Date.now() + 30_000,
        reuseRestrictedBinaryCache: true,
        assertCurrent: async () => {},
      });
      await fallbackRun.closed;
      expect(await fs.readdir(digestDir)).toEqual(
        expect.arrayContaining(['slot-0', 'slot-0.lock', 'slot-1']),
      );
      expect(JSON.parse(await fs.readFile(slot0Lock, 'utf8'))).toMatchObject({
        nonce: 'unrestored-acl-marker',
      });
    } finally {
      if (digest) {
        await fs.rm(path.join(cacheRoot, digest), { recursive: true, force: true }).catch(() => {});
      }
      await fs.rm(scratch, { recursive: true, force: true }).catch(() => {});
    }
  },
  60_000,
);
