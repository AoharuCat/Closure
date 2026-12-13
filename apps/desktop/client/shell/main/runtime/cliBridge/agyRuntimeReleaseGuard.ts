import { AsyncLocalStorage } from 'node:async_hooks';
import type { CliTurnCallbacks, CliTurnInput } from '@closure/shared-contracts';

interface Runtime {
  readonly directory: string;
  readonly executable: string;
  readonly executableDigest: string;
  readonly sourceExecutable: string;
  assertCurrent(signal?: AbortSignal): Promise<void>;
}
interface Pipe {
  readonly name: string;
  assertCurrent(): Promise<void>;
}
export interface AgyNativeReleasePermit {
  readonly signal: AbortSignal;
  readonly deadlineMs: number;
  readonly modelId?: string;
  readonly endpoint?: string;
  assertCurrent(): Promise<void>;
}
interface NativeInput {
  readonly executable: string;
  readonly sourceDigest: string;
  readonly cwd: string;
  readonly home: string;
  readonly args: readonly string[];
  readonly environment: Readonly<Record<string, string>>;
  readonly signal: AbortSignal;
  readonly deadlineMs: number;
  readonly generation?: true;
  readonly runtime?: Omit<Runtime, 'sourceExecutable'>;
  readonly pipe?: Pipe;
  assertCurrent(): Promise<void>;
}
type CallbackIdentity = readonly unknown[];
const callbackIdentity = (value: CliTurnCallbacks): CallbackIdentity => [
  value.onInputMediaAccess,
  value.onAssistant,
  value.onVisibleRound,
  value.onUsage,
  value.onDelta,
  value.onModelIdentity,
];
// No prompt, image or authentication bytes. This association never leaves main.
const physicalIdentity = (value: CliTurnInput) =>
  JSON.stringify({
    protocol: value.protocol,
    executable: value.executable,
    configRef: value.configRef,
    keyId: value.keyId,
    modelId: value.modelId,
    projectPath: value.projectPath,
    sessionId: value.sessionId,
    requestId: value.requestId,
    nativeReference: value.nativeReference,
    budget: value.budget,
    mode: value.mode,
    maxRounds: value.maxRounds,
    maxOutputTokens: value.maxOutputTokens,
    generation: value.generation,
    thinking: value.thinking,
    executionSource: value.executionSource,
    jsonCompletionAllowance: value.jsonCompletionAllowance,
    markdownOutputAllocation: value.markdownOutputAllocation,
  });
interface PermitBinding {
  readonly permit: AgyNativeReleasePermit;
  readonly physical: CliTurnInput;
  readonly callbacks: CliTurnCallbacks;
  readonly callbackIdentity: CallbackIdentity;
  readonly physicalIdentity: string;
  readonly physicalSignal: AbortSignal;
  readonly launch: object;
  readonly authentication: object;
  live: boolean;
}
interface RuntimeBinding {
  readonly value: Runtime;
  readonly underlying: Runtime;
  readonly owner: object;
  readonly descriptor: readonly unknown[];
  readonly underlyingAudit: Runtime['assertCurrent'];
  live: boolean;
}
interface PipeBinding {
  readonly value: Pipe;
  readonly owner: object;
  readonly name: string;
  readonly audit: Pipe['assertCurrent'];
  readonly check: () => void;
}
interface InputBinding {
  readonly input: NativeInput;
  readonly permit: PermitBinding;
  readonly runtime: RuntimeBinding;
  readonly identity: readonly unknown[];
  readonly postcheck: () => void;
  readonly mutableTail: boolean;
  live: boolean;
}
interface Gate {
  live: boolean;
  mustAudit: boolean;
  revision: number;
  pending: number;
  coverage?: { runtime: RuntimeBinding; revision: number };
}
const permits = new WeakMap<AgyNativeReleasePermit, PermitBinding>();
const runtimes = new WeakMap<object, RuntimeBinding>();
const runtimesByOwner = new WeakMap<object, Set<RuntimeBinding>>();
const pipes = new WeakMap<Pipe, PipeBinding>();
const inputs = new WeakMap<NativeInput, InputBinding>();
const scope = new AsyncLocalStorage<Gate>();
const fail = (): never => {
  throw new Error('cli-native-runtime-release-binding-mismatch');
};
const runtimeIdentity = (value: Runtime): readonly unknown[] => [
  value.directory,
  value.executable,
  value.executableDigest,
  value.sourceExecutable,
  value.assertCurrent,
];
const inputIdentity = (value: NativeInput): readonly unknown[] => [
  value.executable,
  value.sourceDigest,
  value.cwd,
  value.home,
  value.args,
  value.environment,
  value.signal,
  value.deadlineMs,
  value.generation,
  value.runtime,
  value.pipe,
  value.pipe?.name,
  value.pipe?.assertCurrent,
  value.assertCurrent,
];
const same = (left: readonly unknown[], right: readonly unknown[]) =>
  left.length === right.length && left.every((item, index) => item === right[index]);
function invalidate(gate = scope.getStore()) {
  if (gate?.live) {
    gate.revision++;
    gate.coverage = undefined;
  }
}
/** A real intervening source audit can only invalidate, never mint coverage. */
export function invalidateAgyRuntimeRelease(): void {
  invalidate();
}
/** An actual legacy callback cannot certify which source audit was final. */
export function requireAgyRuntimeReleaseAudit(): void {
  const gate = scope.getStore();
  if (gate?.live) {
    gate.mustAudit = true;
    invalidate(gate);
  }
}

/** Only D's real native construction calls this; registration proves no audit. */
export function createAgyNativeReleasePermit(
  value: AgyNativeReleasePermit,
  physical: CliTurnInput,
  callbacks: CliTurnCallbacks,
  launch: object,
  authentication: object,
): AgyNativeReleasePermit {
  if (
    physical.protocol !== 'antigravity-cli' ||
    value.deadlineMs !== physical.budget.deadlineMs ||
    value.modelId !== physical.modelId ||
    !callbacks.onInputMediaAccess
  )
    fail();
  const permit = Object.freeze({ ...value });
  permits.set(permit, {
    permit,
    physical,
    callbacks,
    callbackIdentity: callbackIdentity(callbacks),
    physicalIdentity: physicalIdentity(physical),
    physicalSignal: physical.signal,
    launch,
    authentication,
    live: true,
  });
  return permit;
}
export function retireAgyNativeReleasePermit(permit: AgyNativeReleasePermit | undefined): void {
  const binding = permit && permits.get(permit);
  if (binding) binding.live = false;
}

/** Factory for the actual synchronous captured-memory live pipe, not preflight. */
export function createAgyLiveReleasePipe(owner: object, name: string, check: () => void): Pipe {
  const synchronous = () => {
    const result: unknown = check();
    if (result !== undefined) fail();
  };
  const value = Object.freeze({
    name,
    async assertCurrent() {
      synchronous();
    },
  });
  pipes.set(value, { value, owner, name, audit: value.assertCurrent, check: synchronous });
  return value;
}

/** Wrap the real R body. There is deliberately no externally callable mark API.
 * L's body owns in-flight sharing; joining an earlier audit earns no coverage. */
export function createAgyRuntimeReleaseAudit<T extends Runtime>(
  underlying: T,
  owner: object,
  sourceExecutable: string,
  body: (
    signal: AbortSignal | undefined,
    audit: (signal?: AbortSignal) => Promise<void>,
  ) => Promise<void>,
): T {
  const fullAudit = underlying.assertCurrent;
  const value = Object.freeze({
    ...underlying,
    sourceExecutable,
    async assertCurrent(signal?: AbortSignal) {
      if (
        !binding.live ||
        underlying.assertCurrent !== fullAudit ||
        !same(binding.descriptor, runtimeIdentity(value))
      )
        fail();
      const gate = scope.getStore();
      invalidate(gate);
      if (gate?.live) gate.pending++;
      let callLive = true,
        succeeded = false;
      let actual: { gate: Gate; revision: number; complete: boolean } | undefined;
      try {
        await body(signal, async (extra) => {
          if (!callLive || !binding.live || underlying.assertCurrent !== fullAudit) fail();
          if (gate?.live && scope.getStore() === gate)
            actual = { gate, revision: gate.revision, complete: false };
          await fullAudit.call(underlying, extra);
          if (actual && gate?.live) actual.complete = true;
        });
        if (!binding.live || !same(binding.descriptor, runtimeIdentity(value))) fail();
        succeeded = true;
      } finally {
        callLive = false;
        if (gate?.live) {
          gate.pending--;
          const covered =
            !gate.mustAudit &&
            succeeded &&
            actual?.complete &&
            actual.gate === gate &&
            actual.revision === gate.revision;
          invalidate(gate);
          if (covered) gate.coverage = { runtime: binding, revision: gate.revision };
        }
      }
    },
  }) as T;
  const binding: RuntimeBinding = {
    value,
    underlying,
    owner,
    underlyingAudit: fullAudit,
    descriptor: runtimeIdentity(value),
    live: true,
  };
  runtimes.set(value, binding);
  const owned = runtimesByOwner.get(owner) ?? new Set<RuntimeBinding>();
  owned.add(binding);
  runtimesByOwner.set(owner, owned);
  return value;
}
export function retireAgyRuntimeReleaseAudits(owner: object): void {
  for (const binding of runtimesByOwner.get(owner) ?? []) binding.live = false;
  runtimesByOwner.delete(owner);
  invalidate();
}

/** L binds its actual N input, callback and runtime, never a projected tuple. */
export function bindAgyNativeRuntimeRelease(
  input: NativeInput,
  permit: AgyNativeReleasePermit,
  launch: object,
  postcheck: () => void,
  mutableTail: boolean,
): () => void {
  const native = permits.get(permit),
    runtime = input.runtime && runtimes.get(input.runtime);
  if (!native || !runtime) return () => undefined;
  if (
    !native.live ||
    native.launch !== launch ||
    runtime.owner !== launch ||
    (input.generation && input.deadlineMs !== permit.deadlineMs)
  )
    fail();
  const binding: InputBinding = {
    input,
    permit: native,
    runtime,
    identity: inputIdentity(input),
    postcheck,
    mutableTail,
    live: true,
  };
  if (inputs.has(input)) fail();
  inputs.set(input, binding);
  return () => {
    binding.live = false;
  };
}
function assertBinding(binding: InputBinding) {
  const { input, permit: native, runtime } = binding;
  if (
    !binding.live ||
    !native.live ||
    !runtime.live ||
    !same(binding.identity, inputIdentity(input)) ||
    runtime.value !== input.runtime ||
    native.launch !== runtime.owner ||
    !same(runtime.descriptor, runtimeIdentity(runtime.value)) ||
    runtime.underlying.assertCurrent !== runtime.underlyingAudit ||
    native.physical.signal !== native.physicalSignal ||
    native.physicalIdentity !== physicalIdentity(native.physical) ||
    !same(native.callbackIdentity, callbackIdentity(native.callbacks))
  )
    fail();
  native.permit.signal.throwIfAborted();
  native.physicalSignal.throwIfAborted();
  input.signal.throwIfAborted();
}
function livePipe(binding: InputBinding): PipeBinding | undefined {
  const pipe = binding.input.pipe,
    known = pipe && pipes.get(pipe);
  if (
    known &&
    (known.owner !== binding.permit.authentication ||
      known.value !== pipe ||
      known.name !== pipe!.name ||
      known.audit !== pipe!.assertCurrent)
  )
    fail();
  return known;
}

/** One release only. Unknown callers keep the old parallel gate verbatim. */
export async function assertAgyRestrictedRelease(
  input: NativeInput,
  check: () => void,
): Promise<void> {
  const parent = scope.getStore();
  invalidate(parent);
  const binding = inputs.get(input),
    gate: Gate = { live: Boolean(binding), mustAudit: false, revision: 0, pending: 0 };
  try {
    await scope.run(gate, async () => {
      try {
        check();
        if (!binding) {
          await Promise.all([input.assertCurrent(), input.runtime?.assertCurrent(input.signal)]);
          await input.pipe?.assertCurrent();
          check();
          return;
        }
        assertBinding(binding);
        const pipe = livePipe(binding);
        await input.assertCurrent();
        assertBinding(binding);
        check();
        await input.pipe?.assertCurrent();
        assertBinding(binding);
        check();
        const before: unknown = binding.postcheck();
        if (before !== undefined) fail();
        assertBinding(binding);
        check();
        const covered =
          !gate.mustAudit &&
          !binding.mutableTail &&
          (!input.pipe || pipe) &&
          gate.pending === 0 &&
          gate.coverage?.runtime === binding.runtime &&
          gate.coverage.revision === gate.revision;
        if (!covered) await input.runtime!.assertCurrent(input.signal);
        assertBinding(binding);
        check();
        const after: unknown = binding.postcheck();
        if (after !== undefined) fail();
        assertBinding(binding);
        check();
        pipe?.check();
        assertBinding(binding);
        check();
      } finally {
        gate.live = false;
        gate.coverage = undefined;
      }
    });
  } finally {
    invalidate(parent);
  }
}
