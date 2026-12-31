import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { CliTurnCallbacks, CliTurnInput } from '@closure/shared-contracts';
import type { AgyMcpRuntime } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityMcpRuntime';

const state = vi.hoisted(() => ({
  full: vi.fn(),
  snapshots: [] as number[],
  inputs: [] as unknown[],
  mutate: false,
}));
vi.mock('@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpQualification', () => ({
  qualifyInstalledAntigravityAcp: async (executable: string) => ({
    toolIsolation: 'verified' as const,
    executableVersion: '1.5.14',
    executableArtifacts: [executable],
  }),
}));
vi.mock('@closure/pi-runtime-host/runtime/cliBridge/antigravityMcpRuntime', () => ({
  prepareAgyMcpRuntime: async (source: string, home: string) => ({
    executable: path.join(home, 'bridge/runtime/closure-runtime.exe'),
    directory: path.join(home, 'bridge/runtime'),
    sourceExecutable: source,
    files: [],
    executableDigest: 'controlled-leaf',
    copiedBytes: 1,
    copyDurationMs: 0,
    assertCurrent: state.full,
  }),
}));
vi.mock('@closure/pi-runtime-host/runtime/cliBridge/antigravityRestrictedLaunch', async () => {
  const { assertAgyRestrictedRelease } = await import(
    '@closure/pi-runtime-host/runtime/cliBridge/agyRuntimeReleaseGuard'
  );
  return {
    attestAgyRuntimeAttributes: async () => {
      throw new Error('unit must not start native attributes');
    },
    initializeAgyRuntimeDirectory: async () => {
      throw new Error('unit must not run native creator');
    },
    // The three gate boundaries use the real composer and real L-created input.
    // Native Job/ACL/child execution is deliberately not claimed by this double.
    startAgyRestrictedProcess(input: Parameters<typeof assertAgyRestrictedRelease>[0]) {
      state.inputs.push(input);
      if (state.mutate) Object.assign(input, { deadlineMs: input.deadlineMs + 1 });
      let ended = false;
      const lines = new Set<(line: string) => void>(),
        errors = new Set<(line: string) => void>(),
        exits = new Set<(code: number) => void>();
      let resolveClosed!: () => void;
      const closed = new Promise<void>((resolve) => {
        resolveClosed = resolve;
      });
      const finish = () => {
        if (!ended) {
          ended = true;
          resolveClosed();
          for (const receive of exits) receive(0);
        }
      };
      const gate = async () => {
        const before = state.full.mock.calls.length;
        try {
          await assertAgyRestrictedRelease(input, () => input.signal.throwIfAborted());
        } finally {
          state.snapshots.push(state.full.mock.calls.length - before);
        }
      };
      const admitted = gate().then(gate);
      void admitted.catch(() => undefined);
      return {
        closed,
        child: {
          kill: finish,
          hasExited: () => ended,
          endStdin: finish,
          async writeLine() {
            await admitted;
            await gate();
            for (const receive of lines) receive('CLOSURE_AGY_NODE_SMOKE');
            for (const receive of errors) receive('CLOSURE_AGY_NODE_STDERR\n');
          },
          onStdoutLine: (receive: (line: string) => void) => {
            lines.add(receive);
          },
          onStderrData: (receive: (line: string) => void) => {
            errors.add(receive);
          },
          onExit: (receive: (code: number) => void) => {
            if (ended) receive(0);
            else exits.add(receive);
          },
        },
      };
    },
  };
});
import {
  prepareAgyLaunch,
  type AgyQualifiedLaunch,
} from '@closure/pi-runtime-host/runtime/cliBridge/antigravityLaunch';
import {
  assertAgyRestrictedRelease,
  createAgyNativeReleasePermit,
} from '@closure/pi-runtime-host/runtime/cliBridge/agyRuntimeReleaseGuard';

let root: string;
const launches: AgyQualifiedLaunch[] = [];
beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'owned-runtime-launch-')));
  state.full.mockReset();
  state.full.mockImplementation(async () => undefined);
  state.snapshots.length = 0;
  state.inputs.length = 0;
  state.mutate = false;
});
afterEach(async () => {
  while (launches.length) await launches.pop()!.close();
  const temporary = await fs.realpath(os.tmpdir());
  if (path.dirname(root) !== temporary || !path.basename(root).startsWith('owned-runtime-launch-'))
    throw new Error('owned cleanup');
  await fs.rm(root, { recursive: true, force: true });
});
async function fixture() {
  const executable = path.join(root, 'source.exe');
  await fs.writeFile(executable, 'PUBLIC SYNTHETIC FIXTURE; NEVER EXECUTED');
  const signal = new AbortController().signal,
    authentication = {};
  const launch = await prepareAgyLaunch(executable, signal);
  launches.push(launch);
  const retained: { runtime?: AgyMcpRuntime } = {};
  const physical: CliTurnInput = {
    protocol: 'antigravity-cli',
    executable,
    keyId: 'unit',
    modelId: 'unit',
    projectPath: root,
    sessionId: 'physical',
    requestId: 'original',
    nativeReference: {
      conversationId: '1',
      taskId: '2',
      attemptId: 'a',
      originalRequestId: 'original',
    },
    budget: {
      mode: 'cli-observed',
      deadlineMs: Date.now() + 10000,
      reservationTokens: 128,
      maxVisibleRounds: 3,
    },
    signal,
    mode: 'text-only',
    system: '',
    messages: [],
    tools: [],
    maxRounds: 3,
  };
  const callbacks: CliTurnCallbacks = {
    onInputMediaAccess: async () => undefined,
    onAssistant: async () => [],
    onDelta: () => undefined,
    onUsage: () => undefined,
    onVisibleRound: () => undefined,
  };
  const permit = createAgyNativeReleasePermit(
    {
      signal,
      deadlineMs: physical.budget.deadlineMs,
      modelId: physical.modelId,
      async assertCurrent() {
        await launch.assertCurrent(signal);
        await retained.runtime?.assertCurrent(signal);
      },
    },
    physical,
    callbacks,
    launch,
    authentication,
  );
  launch.configureNative(permit);
  retained.runtime = await launch.prepareRuntime(executable, root);
  return { launch, runtime: retained.runtime };
}
it('binds genuine D permit to the real L runtime wrapper and each exact N smoke release', async () => {
  const f = await fixture();
  await f.launch.registerProfile(root, undefined, f.runtime);
  expect(state.inputs).toHaveLength(1);
  expect(state.snapshots).toEqual([1, 1, 1]);
  const input = state.inputs[0] as Parameters<typeof assertAgyRestrictedRelease>[0];
  expect(input.runtime).toBe(f.runtime);
  const before = state.full.mock.calls.length;
  await expect(assertAgyRestrictedRelease(input, () => undefined)).rejects.toThrow(
    'binding-mismatch',
  );
  expect(state.full).toHaveBeenCalledTimes(before);
});
it('refuses a changed actual L-created N input before any smoke release or full leaf I/O', async () => {
  const f = await fixture();
  state.mutate = true;
  await expect(f.launch.registerProfile(root, undefined, f.runtime)).rejects.toThrow(
    'binding-mismatch',
  );
  expect(state.snapshots).toEqual([0]);
});
