import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { AsyncResource } from 'node:async_hooks';
import type { CliTurnCallbacks, CliTurnInput } from '@closure/shared-contracts';
import {
  assertAgyRestrictedRelease,
  bindAgyNativeRuntimeRelease,
  createAgyLiveReleasePipe,
  createAgyNativeReleasePermit,
  createAgyRuntimeReleaseAudit,
  invalidateAgyRuntimeRelease,
  requireAgyRuntimeReleaseAudit,
  retireAgyNativeReleasePermit,
  retireAgyRuntimeReleaseAudits,
} from '@closure/pi-runtime-host/runtime/cliBridge/agyRuntimeReleaseGuard';

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) {
    if (
      dirname(root) !== tmpdir() ||
      !root.split(/[\\/]/).at(-1)!.startsWith('owned-runtime-gate-')
    )
      throw new Error('owned cleanup');
    rmSync(root, { recursive: true, force: true });
  }
});
function deferred() {
  let resolve!: () => void;
  return {
    promise: new Promise<void>((done) => {
      resolve = done;
    }),
    resolve: () => resolve(),
  };
}
function fixture() {
  const launch = {},
    authentication = {},
    controller = new AbortController();
  const physical: CliTurnInput = {
    protocol: 'antigravity-cli',
    keyId: 'unit',
    modelId: 'finite',
    executable: 'unit-entry',
    projectPath: 'owned-project',
    sessionId: 'physical',
    requestId: 'original',
    system: '',
    messages: [],
    tools: [],
    mode: 'text-only',
    nativeReference: {
      conversationId: '1',
      taskId: '2',
      attemptId: 'a1',
      originalRequestId: 'original',
    },
    budget: {
      mode: 'cli-observed',
      deadlineMs: Date.now() + 10000,
      reservationTokens: 128,
      maxVisibleRounds: 3,
    },
    maxRounds: 3,
    signal: controller.signal,
  };
  const callbacks: CliTurnCallbacks = {
    onInputMediaAccess: async () => undefined,
    onAssistant: async () => [],
    onDelta: () => undefined,
    onUsage: () => undefined,
    onVisibleRound: () => undefined,
  };
  const audit = vi.fn(async (signal?: AbortSignal) => {
    signal?.throwIfAborted();
  });
  const underlying = {
    directory: 'owned-runtime',
    executable: 'owned-runtime/exe',
    executableDigest: 'unit-hash',
    sourceExecutable: 'source-exe',
    assertCurrent: audit,
  };
  let inFlight: Promise<void> | undefined;
  const post = vi.fn(() => controller.signal.throwIfAborted());
  const runtime = createAgyRuntimeReleaseAudit(
    underlying,
    launch,
    'source-exe',
    async (signal, full) => {
      signal?.throwIfAborted();
      inFlight ??= full(signal).finally(() => {
        inFlight = undefined;
      });
      await inFlight;
      signal?.throwIfAborted();
      post();
    },
  );
  const current = vi.fn(async () => {
    await runtime.assertCurrent(controller.signal);
  });
  const permit = createAgyNativeReleasePermit(
    {
      signal: controller.signal,
      deadlineMs: physical.budget.deadlineMs,
      modelId: physical.modelId,
      assertCurrent: current,
    },
    physical,
    callbacks,
    launch,
    authentication,
  );
  const pipeCheck = vi.fn(() => undefined),
    pipe = createAgyLiveReleasePipe(authentication, 'owned-pipe', pipeCheck);
  const input = {
    executable: 'native-exe',
    sourceDigest: 'source-hash',
    cwd: 'home',
    home: 'home',
    args: [],
    environment: {},
    runtime,
    pipe,
    signal: controller.signal,
    deadlineMs: permit.deadlineMs,
    assertCurrent: async () => permit.assertCurrent(),
  };
  const final = vi.fn(() => controller.signal.throwIfAborted());
  const retire = bindAgyNativeRuntimeRelease(input, permit, launch, final, false);
  const check = () => controller.signal.throwIfAborted();
  return {
    launch,
    authentication,
    controller,
    physical,
    callbacks,
    audit,
    underlying,
    runtime,
    current,
    permit,
    pipeCheck,
    pipe,
    input,
    final,
    retire,
    check,
    gate: () => assertAgyRestrictedRelease(input, check),
  };
}

it('audits once per exact release, preserving the native callback and final live-pipe/source checks', async () => {
  const f = fixture();
  await f.gate();
  await f.gate();
  expect(f.audit).toHaveBeenCalledTimes(2);
  expect(f.current).toHaveBeenCalledTimes(2);
  expect(f.pipeCheck).toHaveBeenCalledTimes(4);
  expect(f.final).toHaveBeenCalledTimes(4);
});
it('retains the original parallel gate for unknown input and never adopts a clone', async () => {
  const f = fixture(),
    entered = deferred(),
    released = deferred();
  const input = {
    ...f.input,
    assertCurrent: async () => {
      entered.resolve();
      await released.promise;
      await f.runtime.assertCurrent();
    },
  };
  const running = assertAgyRestrictedRelease(input, f.check);
  await entered.promise;
  await vi.waitFor(() => expect(f.audit).toHaveBeenCalledTimes(1));
  released.resolve();
  await running;
  expect(f.audit).toHaveBeenCalledTimes(2);
});
it.each([
  'runtime',
  'callback',
  'signal',
  'deadline',
  'source',
  'physical',
  'budget',
  'model',
  'physicalSignal',
  'nativeCallback',
  'retired',
] as const)('refuses a changed %s association without a legacy escape', async (fault) => {
  const f = fixture();
  if (fault === 'runtime') Object.assign(f.input, { runtime: { ...f.runtime } });
  if (fault === 'callback') f.input.assertCurrent = async () => undefined;
  if (fault === 'signal') f.input.signal = new AbortController().signal;
  if (fault === 'deadline') f.input.deadlineMs++;
  if (fault === 'source') f.input.sourceDigest = 'foreign';
  if (fault === 'physical') Object.assign(f.physical.nativeReference, { taskId: 'foreign' });
  if (fault === 'budget') Object.assign(f.physical.budget, { maxVisibleRounds: 10 });
  if (fault === 'model') Object.assign(f.physical, { modelId: 'foreign' });
  if (fault === 'physicalSignal')
    Object.assign(f.physical, { signal: new AbortController().signal });
  if (fault === 'nativeCallback')
    Object.assign(f.callbacks, { onInputMediaAccess: async () => undefined });
  if (fault === 'retired') retireAgyNativeReleasePermit(f.permit);
  await expect(f.gate()).rejects.toThrow('runtime-release-binding-mismatch');
  expect(f.audit).not.toHaveBeenCalled();
});
it('rejects a same-tuple runtime from a foreign source owner and a foreign live-pipe owner', async () => {
  const f = fixture();
  expect(() => bindAgyNativeRuntimeRelease({ ...f.input }, f.permit, {}, f.final, false)).toThrow(
    'binding-mismatch',
  );
  const input = { ...f.input, pipe: createAgyLiveReleasePipe({}, f.pipe.name, () => undefined) };
  bindAgyNativeRuntimeRelease(input, f.permit, f.launch, f.final, false);
  await expect(assertAgyRestrictedRelease(input, f.check)).rejects.toThrow('binding-mismatch');
});
it('retains a distinct anchor, and falls back when that anchor is audited after the selected runtime', async () => {
  const f = fixture(),
    anchorAudit = vi.fn(async () => undefined);
  const anchor = createAgyRuntimeReleaseAudit(
    { ...f.underlying, assertCurrent: anchorAudit },
    {},
    'source-exe',
    async (_, audit) => audit(),
  );
  f.current.mockImplementation(async () => {
    await anchor.assertCurrent();
    await f.runtime.assertCurrent();
  });
  await f.gate();
  expect(f.audit).toHaveBeenCalledTimes(1);
  expect(anchorAudit).toHaveBeenCalledTimes(1);
  f.current.mockImplementation(async () => {
    await f.runtime.assertCurrent();
    await anchor.assertCurrent();
  });
  await f.gate();
  expect(f.audit).toHaveBeenCalledTimes(3);
  expect(anchorAudit).toHaveBeenCalledTimes(2);
});
it('does not borrow an audit already running outside the gate', async () => {
  const f = fixture(),
    held = deferred(),
    entered = deferred();
  f.audit.mockImplementationOnce(async () => {
    entered.resolve();
    await held.promise;
  });
  const foreign = f.runtime.assertCurrent();
  await entered.promise;
  const running = f.gate();
  await vi.waitFor(() => expect(f.current).toHaveBeenCalledTimes(1));
  held.resolve();
  await Promise.all([foreign, running]);
  expect(f.audit).toHaveBeenCalledTimes(2);
});
it('keeps full N verification when a legacy final A joins foreign work after an earlier same-gate R', async () => {
  const f = fixture(),
    root = mkdtempSync(join(tmpdir(), 'owned-runtime-gate-'));
  roots.push(root);
  const file = join(root, 'owned-copy');
  writeFileSync(file, 'original');
  f.audit.mockImplementation(async () => {
    if (readFileSync(file, 'utf8') !== 'original') throw new Error('legacy changed bytes');
  });
  // Created outside N's ALS scope: a pending auth verifier may finish in this
  // resource while the final A waits for it. This is a finite source-check
  // characterization, not an installed authentication/CLI qualification.
  const foreign = new AsyncResource('owned-foreign-auth-check'),
    checked = deferred(),
    released = deferred();
  f.current.mockImplementation(async () => {
    requireAgyRuntimeReleaseAudit();
    await f.runtime.assertCurrent();
    const pendingAuth = foreign.runInAsyncScope(async () => {
      await f.runtime.assertCurrent();
      checked.resolve();
      await released.promise;
    });
    await checked.promise;
    writeFileSync(file, 'changed');
    released.resolve();
    await pendingAuth;
  });
  try {
    await expect(f.gate()).rejects.toThrow('legacy changed bytes');
    expect(f.audit).toHaveBeenCalledTimes(3);
  } finally {
    released.resolve();
    foreign.emitDestroy();
  }
});
it('does not grant coverage to concurrent joiners in the same gate', async () => {
  const f = fixture();
  f.current.mockImplementation(async () => {
    await Promise.all([f.runtime.assertCurrent(), f.runtime.assertCurrent()]);
  });
  await f.gate();
  expect(f.audit).toHaveBeenCalledTimes(2);
});
it('isolates nested gates and cannot use the nested audit for the outer release', async () => {
  const f = fixture();
  const inner = {
    ...f.input,
    assertCurrent: async () => {
      await f.runtime.assertCurrent();
    },
  };
  bindAgyNativeRuntimeRelease(inner, f.permit, f.launch, f.final, false);
  f.current.mockImplementation(async () => {
    await f.runtime.assertCurrent();
    await assertAgyRestrictedRelease(inner, f.check);
  });
  await f.gate();
  expect(f.audit).toHaveBeenCalledTimes(3);
});
it('ignores a late ALS descendant after scope close and starts the next release empty', async () => {
  const f = fixture(),
    released = deferred();
  let late: Promise<void> | undefined;
  f.current.mockImplementationOnce(async () => {
    await f.runtime.assertCurrent();
    late = released.promise.then(() => f.runtime.assertCurrent());
  });
  await f.gate();
  released.resolve();
  await late;
  f.current.mockImplementation(async () => undefined);
  await f.gate();
  expect(f.audit).toHaveBeenCalledTimes(3);
});
it('never permits a saved full-audit callback to run after its wrapper call', async () => {
  const f = fixture();
  let saved!: (signal?: AbortSignal) => Promise<void>;
  const runtime = createAgyRuntimeReleaseAudit(f.underlying, {}, 'source-exe', async (_, audit) => {
    saved = audit;
    await audit();
  });
  await runtime.assertCurrent();
  await expect(saved()).rejects.toThrow('binding-mismatch');
  expect(f.audit).toHaveBeenCalledTimes(1);
});
it.each(['cwd', 'preflight'] as const)(
  'rechecks full bytes after an unclassified %s tail and refuses mutation',
  async (tail) => {
    const f = fixture(),
      root = mkdtempSync(join(tmpdir(), 'owned-runtime-gate-'));
    roots.push(root);
    const file = join(root, 'owned-copy');
    writeFileSync(file, 'original');
    f.audit.mockImplementation(async () => {
      if (readFileSync(file, 'utf8') !== 'original') throw new Error('owned bytes changed');
    });
    const input = {
      ...f.input,
      ...(tail === 'preflight'
        ? {
            pipe: {
              name: f.pipe.name,
              async assertCurrent() {
                writeFileSync(file, 'changed');
              },
            },
          }
        : {}),
      assertCurrent: async () => {
        await f.runtime.assertCurrent();
        if (tail === 'cwd') writeFileSync(file, 'changed');
      },
    };
    bindAgyNativeRuntimeRelease(input, f.permit, f.launch, f.final, tail === 'cwd');
    await expect(assertAgyRestrictedRelease(input, f.check)).rejects.toThrow('owned bytes changed');
    expect(f.audit).toHaveBeenCalledTimes(2);
  },
);
it('a source-audit boundary after runtime verification forces a new full R', async () => {
  const f = fixture();
  f.current.mockImplementation(async () => {
    await f.runtime.assertCurrent();
    invalidateAgyRuntimeRelease();
  });
  await f.gate();
  expect(f.audit).toHaveBeenCalledTimes(2);
});
it('does not treat a live-pipe clone as the constructor-issued synchronous callback', async () => {
  const f = fixture(),
    input = { ...f.input, pipe: { ...f.pipe } };
  bindAgyNativeRuntimeRelease(input, f.permit, f.launch, f.final, false);
  await assertAgyRestrictedRelease(input, f.check);
  expect(f.audit).toHaveBeenCalledTimes(2);
});
it('refuses an async callback disguised by a void-return type instead of issuing pure coverage', async () => {
  const f = fixture(),
    input = {
      ...f.input,
      pipe: createAgyLiveReleasePipe(f.authentication, 'async', async () => undefined),
    };
  bindAgyNativeRuntimeRelease(input, f.permit, f.launch, f.final, false);
  await expect(assertAgyRestrictedRelease(input, f.check)).rejects.toThrow('binding-mismatch');
});
it.each(['cancel', 'owner', 'registration'] as const)(
  'refuses %s during the audit without a successor release',
  async (fault) => {
    const f = fixture();
    f.audit.mockImplementationOnce(async () => {
      if (fault === 'cancel') f.controller.abort(new Error('actual cancel'));
      if (fault === 'owner') retireAgyRuntimeReleaseAudits(f.launch);
      if (fault === 'registration') f.retire();
    });
    await expect(f.gate()).rejects.toThrow();
    expect(f.audit).toHaveBeenCalledTimes(1);
  },
);
it('continues the exact source audit after its observed generation deadline', async () => {
  const f = fixture();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(f.input.deadlineMs + 1);
  try {
    await f.gate();
    expect(f.audit).toHaveBeenCalledOnce();
  } finally {
    clock.mockRestore();
  }
});
it('preserves an actual audit failure and refuses changed underlying function identity', async () => {
  const f = fixture(),
    failure = new Error('exact audit failure');
  f.audit.mockRejectedValueOnce(failure);
  await expect(f.gate()).rejects.toBe(failure);
  expect(f.audit).toHaveBeenCalledTimes(1);
  f.underlying.assertCurrent = vi.fn(async () => undefined);
  await expect(f.gate()).rejects.toThrow('binding-mismatch');
  expect(f.underlying.assertCurrent).not.toHaveBeenCalled();
});
