import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { ProtocolHttpError } from '@closure/model-protocols';
import type {
  CliPreparedTurn,
  CliProtocol,
  CliProviderAdapter,
  CliTurnCallbacks,
  CliTurnCompletion,
  CliTurnInput,
  ModelConfig,
  PiNativeTurnInput,
} from '@closure/shared-contracts';
import { cliExecutionSourceSchema } from '@closure/shared-contracts';
const { handlers, log, home } = vi.hoisted(() => ({
  home: { value: `${process.cwd()}/test-owned-auto-home` },
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  log: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('electron', () => ({
  ipcMain: {
    handle: (name: string, callback: (...args: unknown[]) => unknown) =>
      handlers.set(name, callback),
  },
  safeStorage: {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (text: string) => Buffer.from(text, 'utf8'),
    decryptString: (buf: Buffer) => buf.toString('utf8'),
  },
  app: { getPath: () => join(process.cwd(), 'test-owned-auto-user-data') },
}));
vi.mock('../../main/logger', () => ({ getLogger: () => log }));
vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:os')>()),
  homedir: () => home.value,
}));
import {
  _setModelConfigDirForTest,
  readModelConfigFromDisk,
  registerConfigIpc,
} from '../../main/ipc/configIpc';
import { resolveModel } from '../../main/ipc/modelGatewayIpc';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { nativeDialoguePorts } from '../../main/runtime/piDurable/dialogueHostRegistry';
import { createGatewayModels } from '../../main/runtime/piDurable/modelsGateway';
import {
  assertCliExecutionFiles,
  qualifyCliExecution,
  registerCliProviderAdapter,
} from '../../main/runtime/cliBridge/providerRegistry';
import { setCliBridgeConsent } from '../../main/runtime/cliBridge/consent';
import type { NativeExternalTurn } from '../../main/runtime/cliBridge/nativeExternalTurn';
import { rmBestEffort } from './piDurableFixture';

const protocols = ['antigravity-cli', 'claude-code-cli'] as const;
const automaticCases = protocols.flatMap((protocol) =>
  [undefined, 'owned-explicit-config'].map((configRef) => [protocol, configRef] as const),
);
const roots: string[] = [],
  hosts: ClosureDialogueHost[] = [],
  unregister: (() => void)[] = [];
const capabilities = {
  text: true,
  closureTools: true,
  streaming: true,
  structuredOutput: false,
  vision: true,
  toolIsolation: 'verified' as const,
  dynamicTools: 'live' as const,
  roundLimit: 'provider' as const,
  usage: 'turn' as const,
  exactResume: false,
};
async function fixture(
  protocol: CliProtocol,
  configRef?: string,
  explicit = false,
  research = false,
) {
  const projectPath = await realpath(mkdtempSync(join(tmpdir(), 'closure-cli-auto-')));
  roots.push(projectPath);
  home.value = join(projectPath, 'owned-home');
  mkdirSync(home.value);
  const modelDir = join(projectPath, 'owned-config');
  _setModelConfigDirForTest(modelDir);
  handlers.clear();
  registerConfigIpc();
  const executable = join(projectPath, 'install-v1.exe'),
    nextExecutable = join(projectPath, 'install-v2.exe');
  writeFileSync(executable, 'owned synthetic executable-v1');
  writeFileSync(nextExecutable, 'owned synthetic executable-v2');
  const key = {
    id: 'selected-cli',
    name: 'owned fixture',
    protocol,
    apiKey: '',
    ...(configRef === undefined ? {} : { cliConfigRef: configRef }),
    ...(explicit ? { cliExecutable: executable } : {}),
    models: [
      { id: 'fixture-model', alias: 'owned model', capability: 'text' as const, enabled: true },
    ],
  };
  let config: ModelConfig = {
    keys: [key],
    taskModels: { dialogue: { keyId: key.id, modelId: 'fixture-model' } },
  };
  const mainFrame = {};
  const mainFrameEvent = {
    sender: { id: 1, mainFrame, isDestroyed: () => false },
    senderFrame: mainFrame,
  };
  const save = async (updated = config) => {
    await handlers.get('config:save-model')!(mainFrameEvent, updated);
    config = updated;
  };
  await save();
  let automatic = executable,
    version = 'fixture-v1';
  let onQualify: (() => void | Promise<void>) | undefined;
  let onAssert: (() => void | Promise<void>) | undefined;
  let closeFailure: Error | undefined;
  const authFile = join(projectPath, 'owned-selected-auth.json'),
    otherAuthFile = join(projectPath, 'owned-other-auth.json');
  writeFileSync(
    authFile,
    JSON.stringify({
      token: 'synthetic-private-material',
      endpoint: 'https://owned.invalid',
      route: 'fixture',
    }),
  );
  writeFileSync(otherAuthFile, JSON.stringify({ token: 'synthetic-other-material' }));
  let selectedAuthFile = authFile;
  const leases: Array<{
    raw: CliPreparedTurn;
    snapshot: string;
    closed: boolean;
    close: ReturnType<typeof vi.fn>;
  }> = [];
  let run: (input: CliTurnInput, callbacks: CliTurnCallbacks) => Promise<CliTurnCompletion> =
    async (_input, callbacks) => {
      callbacks.onVisibleRound('one-observed-response');
      return {
        text: 'native automatic answer',
        usage: { promptTokens: 4, completionTokens: 3, totalTokens: 7 },
        usageComplete: false,
      };
    };
  const adapter: CliProviderAdapter = {
    protocol,
    capabilities,
    discover: vi.fn(async () => ({
      protocol,
      status: 'catalog' as const,
      checkedAt: Date.now(),
      models: [],
    })),
    resolveExecutable: vi.fn(async (input) => {
      const selected = input.executable ?? automatic;
      if (!existsSync(selected)) throw new Error('fixture-explicit-executable-not-found');
      return selected;
    }),
    qualifyTurn: vi.fn(async () => {
      await onQualify?.();
      return { ...capabilities, executableVersion: version };
    }),
    runTurn: vi.fn((input, callbacks) => run(input, callbacks)),
    cancel: vi.fn(),
  };
  const preparedRun = adapter.runTurn;
  adapter.prepareTurn = vi.fn(async (selection, signal) => {
    const source = await realpath(selectedAuthFile),
      snapshot = readFileSync(source, 'utf8');
    const qualification = await adapter.qualifyTurn!(selection, signal);
    let closed = false;
    const close = vi.fn(async () => {
      closed = true;
      if (closeFailure) throw closeFailure;
    });
    const raw: CliPreparedTurn = {
      qualification,
      close,
      assertCurrent: vi.fn(async (current) => {
        await onAssert?.();
        if (current.aborted) throw current.reason;
        if (closed) throw new Error('fixture-configuration-closed');
        if (
          (await realpath(selectedAuthFile)) !== source ||
          readFileSync(source, 'utf8') !== snapshot
        )
          throw new Error('cli-native-effective-configuration-changed');
      }),
      run: (value, callbacks) => preparedRun(value, callbacks),
    };
    leases.push({
      raw,
      snapshot,
      get closed() {
        return closed;
      },
      close,
    });
    return raw;
  });
  unregister.push(registerCliProviderAdapter(adapter));
  const gateway = createGatewayModels({
    gatewayDispatch: vi.fn(async () => {
      throw new Error('unexpected HTTP request');
    }),
  });
  const host = await openClosureDialogueHost({
    projectPath,
    gateway,
    ...(research ? { research: true } : {}),
    runBudgetPlans: {
      resolve: (id) => (id === 'owned-plan' ? { ceilingTokens: 1_000_000 } : undefined),
    },
  });
  hosts.push(host);
  const input: PiNativeTurnInput = {
    projectPath,
    sessionId: 'business-auto',
    requestId: 'auto-original',
    userContent: 'owned author request',
    modelRef: { keyId: key.id, modelId: 'fixture-model' },
    permissionMode: 'readonly',
    tools: [],
    maxRounds: 3,
    runPlan: { planId: 'owned-plan' },
    abort: new AbortController().signal,
    onEvent: () => {},
  };
  const dbRead = <T>(sql: string): T[] => {
    const db = new Database(join(projectPath, '.closure/runtime/pi-durable.sqlite'), {
      readonly: true,
    });
    try {
      return db.prepare(sql).all() as T[];
    } finally {
      db.close();
    }
  };
  return {
    host,
    adapter,
    input,
    projectPath,
    modelDir,
    executable,
    nextExecutable,
    save,
    gateway,
    dbRead,
    leases,
    authFile,
    otherAuthFile,
    preparedRun,
    scope: {
      projectPath,
      sessionId: input.sessionId,
      requestId: input.requestId,
      conversationId: 'direct-scope',
    },
    config: () => config,
    setAutomatic: (path: string, v = version) => {
      automatic = path;
      version = v;
    },
    setQualify: (fn: typeof onQualify) => {
      onQualify = fn;
    },
    setRun: (fn: typeof run) => {
      run = fn;
    },
    setAssert: (fn: typeof onAssert) => {
      onAssert = fn;
    },
    setCloseFailure: (error: Error) => {
      closeFailure = error;
    },
    setAuthSource: (file: string) => {
      selectedAuthFile = file;
    },
  };
}
afterEach(async () => {
  while (hosts.length) await hosts.pop()!.close();
  while (unregister.length) unregister.pop()!();
  _setModelConfigDirForTest(null);
  while (roots.length) rmBestEffort(roots.pop()!);
  handlers.clear();
  home.value = `${process.cwd()}/test-owned-auto-home`;
});

async function directLease(fx: Awaited<ReturnType<typeof fixture>>, signal = fx.input.abort) {
  const qualified = await qualifyCliExecution(
    fx.adapter,
    resolveModel(fx.input.modelRef!),
    signal,
    undefined,
    { scope: fx.scope },
  );
  const input: CliTurnInput = {
    protocol: fx.adapter.protocol,
    executable: fx.executable,
    configRef: resolveModel(fx.input.modelRef!).cliConfigRef,
    keyId: fx.input.modelRef!.keyId,
    modelId: fx.input.modelRef!.modelId,
    projectPath: fx.projectPath,
    sessionId: fx.scope.sessionId,
    requestId: fx.scope.requestId,
    mode: 'text-only',
    system: '',
    messages: [],
    tools: [],
    maxRounds: 3,
    signal,
    budget: {
      mode: 'cli-observed',
      deadlineMs: Date.now() + 60_000,
      maxVisibleRounds: 3,
      reservationTokens: 100,
    },
    nativeReference: {
      conversationId: fx.scope.conversationId,
      originalRequestId: fx.scope.requestId,
      taskId: 'direct-task',
      attemptId: 'direct-attempt',
    },
  };
  const callbacks: CliTurnCallbacks = {
    onVisibleRound: () => {},
    onUsage: () => {},
    onDelta: () => {},
    onAssistant: async () => [],
  };
  return { lease: qualified.prepared!, input, callbacks };
}

// Read only the exact real owner's resources; never manufacture an owner/grant.
function ownerResources(owner: NativeExternalTurn) {
  return owner as unknown as {
    closed: boolean;
    onAbort: () => void;
    deadline?: ReturnType<typeof setTimeout>;
    originalDeadline?: ReturnType<typeof setTimeout>;
  };
}

describe('main-owned prepared configuration consumer', () => {
  it.each([false, true])(
    'closes the exact unbound owner and preserves its binding error (cleanup fails=%s)',
    async (cleanupFails) => {
      const fx = await fixture('claude-code-cli');
      const primary = new Error('owned-binding-primary'),
        secondary = new Error('owned-binding-cleanup');
      if (cleanupFails) fx.setCloseFailure(secondary);
      let owner: NativeExternalTurn | undefined;
      const signal = fx.input.abort,
        remove = vi.spyOn(signal, 'removeEventListener'),
        clear = vi.spyOn(globalThis, 'clearTimeout');
      const bind = fx.gateway.bindExternalTurn!;
      fx.gateway.bindExternalTurn = (_conversationId, actual) => {
        owner = actual;
        throw primary;
      };
      let rejected: unknown;
      try {
        try {
          await fx.host.ports.runNativeTurn(fx.input, async () => {
            throw new Error('no effect');
          });
        } catch (error) {
          rejected = error;
        }
        expect(owner).toBeDefined();
        const resources = ownerResources(owner!);
        expect(resources.closed).toBe(true);
        expect(remove).toHaveBeenCalledWith('abort', resources.onAbort);
        // No CLI enable/absolute domain timer has occurred at this bind seam.
        expect(resources.deadline).toBeUndefined();
        expect(resources.originalDeadline).toBeUndefined();
        expect(fx.leases).toHaveLength(1);
        expect(fx.leases[0].close).toHaveBeenCalledTimes(1);
        expect(fx.preparedRun).not.toHaveBeenCalled();
        expect(rows(fx)).toEqual([]);
        if (cleanupFails) {
          expect(rejected).toBeInstanceOf(AggregateError);
          expect((rejected as AggregateError).message).toBe(primary.message);
          expect((rejected as AggregateError).cause).toBe(primary);
          expect((rejected as AggregateError).errors).toEqual([primary, secondary]);
          await expect(owner!.close()).rejects.toBe(secondary);
        } else {
          expect(rejected).toBe(primary);
          await owner!.close();
        }
        expect(fx.leases[0].close).toHaveBeenCalledTimes(1);
      } finally {
        fx.gateway.bindExternalTurn = bind;
        remove.mockRestore();
        clear.mockRestore();
      }
    },
  );

  it('closes only the newly prepared busy owner while the real held gateway owner remains usable', async () => {
    const fx = await fixture('claude-code-cli');
    const projectB = await realpath(mkdtempSync(join(tmpdir(), 'closure-cli-auto-busy-')));
    roots.push(projectB);
    const hostB = await openClosureDialogueHost({
      projectPath: projectB,
      gateway: fx.gateway,
      runBudgetPlans: {
        resolve: (id) => (id === 'owned-plan' ? { ceilingTokens: 1_000_000 } : undefined),
      },
    });
    hosts.push(hostB);
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>((resolve) => {
        enter = resolve;
      }),
      held = new Promise<void>((resolve) => {
        release = resolve;
      });
    fx.setRun(async (input) => {
      if (input.projectPath !== fx.projectPath)
        throw new Error('busy new owner unexpectedly released a provider');
      enter();
      await held;
      return {
        text: 'original held owner completed',
        usage: { totalTokens: 7 },
        usageComplete: false,
      };
    });
    const captures: Array<{ conversationId: string; owner: NativeExternalTurn }> = [];
    const bind = fx.gateway.bindExternalTurn!;
    fx.gateway.bindExternalTurn = (conversationId, owner) => {
      captures.push({ conversationId, owner });
      return bind(conversationId, owner);
    };
    const stop = new AbortController();
    const running = fx.host.ports.runNativeTurn({ ...fx.input, abort: stop.signal }, async () => ({
      output: 'unused',
    }));
    const observed = running.then(
      (result) => ({ result }),
      (error) => ({ error }),
    );
    try {
      await Promise.race([
        entered,
        observed.then(() => {
          throw new Error('original owner ended before the held provider boundary');
        }),
      ]);
      const originalFacts = rows(fx);
      expect(fx.leases).toHaveLength(1);
      expect(fx.leases[0].closed).toBe(false);
      const bSignal = new AbortController().signal,
        remove = vi.spyOn(bSignal, 'removeEventListener');
      try {
        await expect(
          hostB.ports.runNativeTurn(
            {
              ...fx.input,
              projectPath: projectB,
              sessionId: 'owned-busy-B',
              requestId: 'owned-busy-B-request',
              abort: bSignal,
            },
            async () => {
              throw new Error('busy new owner has no effect');
            },
          ),
        ).rejects.toThrow('cli-native-conversation-busy');
        expect(captures).toHaveLength(2);
        expect(captures[1].conversationId).toBe(captures[0].conversationId);
        expect(captures[1].owner).not.toBe(captures[0].owner);
        expect(ownerResources(captures[1].owner).closed).toBe(true);
        expect(remove).toHaveBeenCalledWith('abort', ownerResources(captures[1].owner).onAbort);
        expect(ownerResources(captures[0].owner).closed).toBe(false);
        expect(captures[0].owner.signal.aborted).toBe(false);
        expect(fx.leases).toHaveLength(2);
        expect(fx.leases[1].close).toHaveBeenCalledTimes(1);
        expect(fx.leases[0].close).not.toHaveBeenCalled();
        expect(fx.preparedRun).toHaveBeenCalledTimes(1);
        expect(rows(fx)).toEqual(originalFacts);
        const bDb = new Database(join(projectB, '.closure/runtime/pi-durable.sqlite'), {
          readonly: true,
        });
        try {
          expect(bDb.prepare('SELECT attempt_id FROM closure_pi_attempts').all()).toEqual([]);
        } finally {
          bDb.close();
        }
      } finally {
        remove.mockRestore();
      }
      release();
      const outcome = await observed;
      expect(outcome).toMatchObject({ result: { status: 'completed' } });
      if (!('result' in outcome)) throw outcome.error;
      if (outcome.result.status !== 'completed')
        throw new Error(`held original owner failed: ${JSON.stringify(outcome.result)}`);
      expect(outcome.result.answerEntryId).toMatch(/^[1-9][0-9]*$/);
      expect(Number.isSafeInteger(Number(outcome.result.answerEntryId))).toBe(true);
      const answer = fx.dbRead<{ record: string }>(
        `SELECT record FROM entries WHERE id=${Number(outcome.result.answerEntryId)}`,
      );
      expect(answer).toHaveLength(1);
      expect(JSON.parse(answer[0].record)).toMatchObject({
        kind: 'pi.assistant',
        model: [
          { role: 'assistant', content: [{ type: 'text', text: 'original held owner completed' }] },
        ],
      });
      expect(fx.leases.map((lease) => lease.close.mock.calls.length)).toEqual([1, 1]);
      expect(rows(fx)).toHaveLength(1);
      expect(JSON.parse(rows(fx)[0].usage_json!)).toMatchObject({ totalTokens: 7 });
    } finally {
      release();
      stop.abort();
      await observed;
      fx.gateway.bindExternalTurn = bind;
    }
  });

  it('closes the bound owner and its actual timers/listener after preparation fails before provider release', async () => {
    const fx = await fixture('claude-code-cli'),
      failure = new Error('owned-bound-preparation-failed');
    let owner: NativeExternalTurn | undefined, cliTimer: ReturnType<typeof setTimeout> | undefined;
    const signal = fx.input.abort,
      remove = vi.spyOn(signal, 'removeEventListener'),
      clear = vi.spyOn(globalThis, 'clearTimeout');
    const bind = fx.gateway.bindExternalTurn!;
    fx.gateway.bindExternalTurn = (conversationId, actual) => {
      owner = actual;
      const release = bind(conversationId, actual);
      fx.setAssert(() => {
        cliTimer ??= ownerResources(actual).deadline;
        throw failure;
      });
      return release;
    };
    try {
      const result = await fx.host.ports.runNativeTurn(fx.input, async () => {
        throw new Error('no effect');
      });
      expect(result).toMatchObject({
        status: 'error',
        error: expect.stringContaining(failure.message),
      });
      expect(ownerResources(owner!).closed).toBe(true);
      expect(remove).toHaveBeenCalledWith('abort', ownerResources(owner!).onAbort);
      expect(cliTimer).toBeUndefined();
      expect(fx.leases).toHaveLength(1);
      expect(fx.leases[0].close).toHaveBeenCalledTimes(1);
      expect(fx.preparedRun).not.toHaveBeenCalled();
      for (const row of rows(fx)) {
        expect(row.status).not.toBe('settled');
        expect(JSON.parse(row.outcome_json).runBudget.settledTokens).toBeUndefined();
      }
      await owner!.close();
      expect(fx.leases[0].close).toHaveBeenCalledTimes(1);
    } finally {
      fx.gateway.bindExternalTurn = bind;
      remove.mockRestore();
      clear.mockRestore();
    }
  });

  it.each(protocols)(
    'uses the same prepared %s profile and never serializes its private material',
    async (protocol) => {
      const fx = await fixture(protocol);
      fx.adapter.runTurn = vi.fn(async () => {
        throw new Error('independent profile path must not execute');
      });
      const result = await fx.host.ports.runNativeTurn(fx.input, async () => ({
        output: 'unused',
      }));
      expect(result, JSON.stringify(result)).toMatchObject({ status: 'completed' });
      expect(fx.adapter.prepareTurn).toHaveBeenCalledTimes(1);
      expect(fx.preparedRun).toHaveBeenCalledTimes(1);
      expect(fx.adapter.runTurn).not.toHaveBeenCalled();
      expect(fx.leases).toHaveLength(1);
      expect(fx.leases[0].close).toHaveBeenCalledTimes(1);
      const persisted =
        JSON.stringify(fx.dbRead('SELECT binding_json FROM closure_pi_bindings')) +
        JSON.stringify(rows(fx));
      expect(persisted).not.toContain('synthetic-private-material');
      expect(persisted).not.toContain('prepared');
      expect(rows(fx)[0].status).toBe('unknown');
      expect(JSON.parse(rows(fx)[0].usage_json!)).toMatchObject({ totalTokens: 7 });
    },
  );

  it.each(['same-file', 'canonical-source', 'route'] as const)(
    'rejects %s replacement between qualification and invocation, closing the unused profile',
    async (change) => {
      const fx = await fixture('claude-code-cli');
      fx.setQualify(() => {
        if (change === 'canonical-source') fx.setAuthSource(fx.otherAuthFile);
        else
          writeFileSync(
            fx.authFile,
            JSON.stringify(
              change === 'route'
                ? { token: 'synthetic-private-material', endpoint: 'https://other.invalid' }
                : { token: 'changed-synthetic-token' },
            ),
          );
      });
      await expect(
        fx.host.ports.runNativeTurn(fx.input, async () => {
          throw new Error('effect forbidden');
        }),
      ).rejects.toThrow('effective-configuration-changed');
      expect(rows(fx)).toHaveLength(0);
      expect(fx.preparedRun).not.toHaveBeenCalled();
      expect(fx.leases[0].close).toHaveBeenCalledTimes(1);
    },
  );

  it('checks again before physical admission after a valid qualification', async () => {
    const fx = await fixture('claude-code-cli');
    let assertions = 0;
    fx.setAssert(() => {
      if (++assertions === 2) writeFileSync(fx.authFile, '{"token":"replaced-before-admission"}');
    });
    const result = await fx.host.ports.runNativeTurn(fx.input, async () => ({ output: 'unused' }));
    expect(result.status).toBe('error');
    expect(JSON.stringify(result)).toContain('effective-configuration-changed');
    expect(rows(fx)).toHaveLength(0);
    expect(fx.preparedRun).not.toHaveBeenCalled();
    expect(fx.leases[0].close).toHaveBeenCalledTimes(1);
  });

  it.each(['live', 'rebuild'] as const)(
    'withholds the %s tool reply after source replacement, retaining the native result and partial hold',
    async (dynamicTools) => {
      const fx = await fixture('claude-code-cli');
      setCliBridgeConsent('claude-code-cli', 'granted');
      let released = 0;
      fx.adapter.qualifyTurn = async () => ({
        ...capabilities,
        dynamicTools,
        executableVersion: 'fixture-v1',
      });
      fx.setRun(async (_input, callbacks) => {
        callbacks.onUsage({ totalTokens: 5 }, 'partial-before-committed-read');
        await callbacks.onAssistant({
          id: 'prepared-read',
          boundary: 'assistant-round',
          text: '',
          toolCalls: [{ id: 'prepared-read-call', name: 'read_note', arguments: {} }],
        });
        ++released;
        return { text: 'forbidden successor' };
      });
      const effect = vi.fn(async () => {
        writeFileSync(fx.authFile, '{"token":"changed-after-read"}');
        return { output: 'committed prepared native read' };
      });
      const result = await fx.host.ports.runNativeTurn(
        {
          ...fx.input,
          externalMode: 'closure-tools',
          tools: [
            {
              id: 'read_note',
              description: 'Read note',
              parametersJson: { type: 'object', properties: {} },
            },
          ],
        },
        effect,
      );
      expect(result.status).not.toBe('completed');
      expect(
        JSON.stringify(result),
        JSON.stringify({ result, effectCalls: effect.mock.calls.length, released }),
      ).toContain('effective-configuration-changed');
      expect(effect).toHaveBeenCalledTimes(1);
      expect(released).toBe(0);
      expect(fx.leases[0].close).toHaveBeenCalledTimes(1);
      expect(rows(fx)).toHaveLength(1);
      expect(rows(fx)[0].status).not.toBe('settled');
      expect(JSON.parse(rows(fx)[0].usage_json!)).toMatchObject({ totalTokens: 5 });
      expect(
        fx
          .dbRead<{ record: string }>('SELECT record FROM entries')
          .some((row) => row.record.includes('committed prepared native read')),
      ).toBe(true);
    },
  );

  it('retains the first source failure at a returned terminal response without granting completion or losing actual usage', async () => {
    const fx = await fixture('claude-code-cli');
    fx.setRun(async () => {
      writeFileSync(fx.authFile, '{"token":"changed-at-terminal"}');
      return { text: 'must not be released', usage: { totalTokens: 11 }, usageComplete: false };
    });
    const result = await fx.host.ports.runNativeTurn(fx.input, async () => {
      throw new Error('no effects');
    });
    expect(result).toMatchObject({
      status: 'error',
      error: expect.stringContaining('effective-configuration-changed'),
    });
    expect(fx.preparedRun).toHaveBeenCalledTimes(1);
    expect(fx.leases[0].close).toHaveBeenCalledTimes(1);
    expect(rows(fx)).toHaveLength(1);
    expect(rows(fx)[0].status).not.toBe('settled');
    expect(JSON.parse(rows(fx)[0].usage_json!)).toMatchObject({ totalTokens: 11 });
    const hold = JSON.parse(rows(fx)[0].outcome_json!).runBudget;
    expect(hold.reservedTokens).toBeGreaterThan(0);
    expect(hold.settledTokens).toBeUndefined();
  });

  it('preserves a real caller Stop even when the same committed effect also changes the source', async () => {
    const fx = await fixture('claude-code-cli');
    setCliBridgeConsent('claude-code-cli', 'granted');
    const stop = new AbortController();
    let released = false;
    fx.setRun(async (_input, callbacks) => {
      callbacks.onUsage({ totalTokens: 5 }, 'before-real-stop');
      await callbacks.onAssistant({
        id: 'stop-source-batch',
        boundary: 'assistant-round',
        text: '',
        toolCalls: [{ id: 'stop-source-call', name: 'read_note', arguments: {} }],
      });
      released = true;
      return { text: 'must not run' };
    });
    const effect = vi.fn(async () => {
      writeFileSync(fx.authFile, '{"token":"changed-with-real-stop"}');
      stop.abort();
      return { output: 'committed before Stop' };
    });
    const result = await fx.host.ports.runNativeTurn(
      {
        ...fx.input,
        abort: stop.signal,
        externalMode: 'closure-tools',
        tools: [
          {
            id: 'read_note',
            description: 'Read note',
            parametersJson: { type: 'object', properties: {} },
          },
        ],
      },
      effect,
    );
    expect(result).toEqual({ status: 'aborted' });
    expect(effect).toHaveBeenCalledTimes(1);
    expect(released).toBe(false);
    expect(fx.leases[0].close).toHaveBeenCalledTimes(1);
    expect(rows(fx)).toHaveLength(1);
    expect(JSON.parse(rows(fx)[0].usage_json!)).toMatchObject({ totalTokens: 5 });
    expect(JSON.parse(rows(fx)[0].outcome_json!).runBudget.settledTokens).toBeUndefined();
  });

  it('withholds input-media release after a source change with observed usage intact', async () => {
    const fx = await fixture('claude-code-cli');
    let released = false;
    fx.setRun(async (_input, callbacks) => {
      callbacks.onUsage({ totalTokens: 3 }, 'partial-before-media');
      writeFileSync(fx.authFile, '{"token":"changed-before-media"}');
      await callbacks.onInputMediaAccess!();
      released = true;
      return { text: 'forbidden media continuation' };
    });
    const result = await fx.host.ports.runNativeTurn(fx.input, async () => ({ output: 'unused' }));
    expect(result.status).not.toBe('completed');
    expect(released).toBe(false);
    expect(JSON.parse(rows(fx)[0].usage_json!)).toMatchObject({ totalTokens: 3 });
    expect(rows(fx)[0].status).not.toBe('settled');
    expect(fx.leases[0].close).toHaveBeenCalledTimes(1);
  });

  it('refuses a source-changed tool batch before any native tool effect', async () => {
    const fx = await fixture('claude-code-cli');
    setCliBridgeConsent('claude-code-cli', 'granted');
    fx.setRun(async (_input, callbacks) => {
      callbacks.onUsage({ totalTokens: 3 }, 'before-refused-tool');
      writeFileSync(fx.authFile, '{"token":"changed-before-tool"}');
      await callbacks.onAssistant({
        id: 'must-refuse-batch',
        boundary: 'assistant-round',
        text: '',
        toolCalls: [{ id: 'must-refuse-call', name: 'read_note', arguments: {} }],
      });
      return { text: 'forbidden' };
    });
    const execute = vi.fn(async () => ({ output: 'forbidden effect' }));
    const result = await fx.host.ports.runNativeTurn(
      {
        ...fx.input,
        externalMode: 'closure-tools',
        tools: [
          {
            id: 'read_note',
            description: 'Read note',
            parametersJson: { type: 'object', properties: {} },
          },
        ],
      },
      execute,
    );
    expect(result.status).not.toBe('completed');
    expect(execute).not.toHaveBeenCalled();
    expect(rows(fx)).toHaveLength(1);
    expect(JSON.parse(rows(fx)[0].usage_json!)).toMatchObject({ totalTokens: 3 });
    expect(fx.leases[0].close).toHaveBeenCalledTimes(1);
  });

  it('requires production preparation while metadata never creates a configuration lease', async () => {
    const fx = await fixture('claude-code-cli');
    fx.adapter.prepareTurn = undefined;
    expect(await fx.host.ports.supportsExternalModel!(fx.input.modelRef)).toBe(true);
    await expect(
      fx.host.ports.runNativeTurn(fx.input, async () => ({ output: 'unused' })),
    ).rejects.toThrow('configuration-preparation-required');
    expect(rows(fx)).toHaveLength(0);
    expect(fx.preparedRun).not.toHaveBeenCalled();
  });

  it('refuses a sparse owned entry above the 512MiB bound before preparing credentials or dispatching', async () => {
    const fx = await fixture('claude-code-cli');
    const oversized = join(fx.projectPath, 'owned-over-limit.exe');
    writeFileSync(oversized, '');
    truncateSync(oversized, 512 * 1024 * 1024 + 1);
    await fx.save({ ...fx.config(), keys: [{ ...fx.config().keys[0], cliExecutable: oversized }] });
    await expect(
      fx.host.ports.runNativeTurn(fx.input, async () => ({ output: 'unused' })),
    ).rejects.toThrow('executable-unavailable');
    expect(fx.adapter.prepareTurn).not.toHaveBeenCalled();
    expect(fx.preparedRun).not.toHaveBeenCalled();
    expect(rows(fx)).toHaveLength(0);
  });

  it('closes a qualified but unsupported invocation before dispatch', async () => {
    const fx = await fixture('claude-code-cli');
    const result = await fx.host.ports.runNativeTurn(
      { ...fx.input, thinkingLevel: 'high' },
      async () => ({ output: 'unused' }),
    );
    expect(result).toMatchObject({ status: 'error', error: 'cli-native-thinking-unsupported' });
    expect(rows(fx)).toHaveLength(0);
    expect(fx.preparedRun).not.toHaveBeenCalled();
    expect(fx.leases[0].close).toHaveBeenCalledTimes(1);
  });

  it('preserves the primary provider error and partial usage when configuration cleanup also fails', async () => {
    const fx = await fixture('claude-code-cli');
    fx.setCloseFailure(new Error('fixture-secondary-cleanup'));
    fx.setRun(async (_input, callbacks) => {
      callbacks.onUsage({ totalTokens: 5 }, 'failed-observation');
      throw new Error('fixture-primary-provider-error');
    });
    const result = await fx.host.ports.runNativeTurn(fx.input, async () => ({ output: 'unused' }));
    expect(JSON.stringify(result)).toContain('fixture-primary-provider-error');
    expect(JSON.stringify(result)).not.toContain('secondary-cleanup');
    expect(JSON.parse(rows(fx)[0].usage_json!)).toMatchObject({ totalTokens: 5 });
    expect(rows(fx)[0].status).not.toBe('settled');
    expect(fx.leases[0].close).toHaveBeenCalledTimes(1);
  });

  it.each([
    'projectPath',
    'sessionId',
    'requestId',
    'keyId',
    'modelId',
    'executable',
    'configRef',
  ] as const)('cannot borrow a lease with foreign %s', async (field) => {
    const fx = await fixture('claude-code-cli');
    const { lease, input, callbacks } = await directLease(fx);
    await expect(lease.run({ ...input, [field]: 'foreign' }, callbacks)).rejects.toThrow(
      'lease-scope-mismatch',
    );
    expect(fx.preparedRun).not.toHaveBeenCalled();
    expect(await lease.run(input, callbacks)).toMatchObject({ text: 'native automatic answer' });
    await expect(lease.run(input, callbacks)).rejects.toThrow('lease-consumed');
    await lease.close();
    await lease.close();
    expect(fx.leases[0].close).toHaveBeenCalledTimes(1);
    await expect(lease.run(input, callbacks)).rejects.toThrow('lease-consumed');
  });

  it('detaches its scope and rejects a foreign native conversation anchor', async () => {
    const fx = await fixture('claude-code-cli');
    const owner = await directLease(fx);
    fx.scope.projectPath = 'reassigned-after-capture';
    await expect(
      owner.lease.run(
        {
          ...owner.input,
          nativeReference: {
            ...owner.input.nativeReference,
            conversationId: 'foreign-conversation',
          },
        },
        owner.callbacks,
      ),
    ).rejects.toThrow('lease-scope-mismatch');
    await expect(
      owner.lease.run({ ...owner.input, projectPath: fx.scope.projectPath }, owner.callbacks),
    ).rejects.toThrow('lease-scope-mismatch');
    await owner.lease.run(owner.input, owner.callbacks);
    await owner.lease.close();
    expect(fx.preparedRun).toHaveBeenCalledTimes(1);
  });

  it('denies a lost cold configuration witness without changing an old unknown hold, then accepts a fresh author request', async () => {
    const fx = await fixture('claude-code-cli');
    fx.setRun(async (_input, callbacks) => {
      callbacks.onUsage({ totalTokens: 5 }, 'old-failed-observation');
      throw new Error('fixture-old-provider-failure');
    });
    const failed = await fx.host.ports.runNativeTurn(fx.input, async () => ({ output: 'unused' }));
    expect(failed.status).not.toBe('completed');
    const original = rows(fx)[0];
    expect(original.status).not.toBe('settled');
    await fx.host.close();
    hosts.splice(hosts.indexOf(fx.host), 1);
    fx.setRun(async (_input, callbacks) => {
      callbacks.onVisibleRound('fresh-author-response');
      return { text: 'fresh author answer', usage: { totalTokens: 7 }, usageComplete: false };
    });
    const reopened = await openClosureDialogueHost({
      projectPath: fx.projectPath,
      gateway: createGatewayModels({
        gatewayDispatch: async () => {
          throw new Error('unexpected cold HTTP');
        },
      }),
      runBudgetPlans: {
        resolve: (id) => (id === 'owned-plan' ? { ceilingTokens: 1_000_000 } : undefined),
      },
    });
    hosts.push(reopened);
    const replay = await reopened.ports.runNativeTurn(fx.input, async () => {
      throw new Error('unknown effect replay');
    });
    expect(replay).toMatchObject({
      status: 'error',
      error: 'cli-native-configuration-witness-unavailable',
    });
    expect(fx.adapter.prepareTurn).toHaveBeenCalledTimes(1);
    expect(rows(fx)).toEqual([original]);
    const retry = await reopened.ports.runNativeTurn(
      { ...fx.input, requestId: 'new-explicit-author-request' },
      async () => ({ output: 'unused' }),
    );
    expect(retry, JSON.stringify(retry)).toMatchObject({ status: 'completed' });
    expect(fx.adapter.prepareTurn).toHaveBeenCalledTimes(2);
    expect(rows(fx)[0]).toEqual(original);
  });

  it('rejects reuse of the same provider lease by another preparation without closing its rightful owner', async () => {
    const fx = await fixture('claude-code-cli');
    const owner = await directLease(fx);
    fx.adapter.prepareTurn = async () => fx.leases[0].raw;
    await expect(
      qualifyCliExecution(fx.adapter, resolveModel(fx.input.modelRef!), fx.input.abort, undefined, {
        scope: { ...fx.scope, requestId: 'foreign' },
      }),
    ).rejects.toThrow('lease-already-owned');
    expect(fx.leases[0].close).not.toHaveBeenCalled();
    await owner.lease.run(owner.input, owner.callbacks);
    await owner.lease.close();
    expect(fx.leases[0].close).toHaveBeenCalledTimes(1);
  });

  it('cannot release a delayed assertion after close or cancellation', async () => {
    const fx = await fixture('claude-code-cli');
    const controller = new AbortController();
    const owner = await directLease(fx, controller.signal);
    let release!: () => void, entered!: () => void;
    const entering = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    fx.setAssert(async () => {
      entered();
      await barrier;
    });
    const running = owner.lease.run(owner.input, owner.callbacks);
    await entering;
    controller.abort(new Error('owned-cancel'));
    await owner.lease.close();
    release();
    await expect(running).rejects.toThrow(/owned-cancel|closed|witness-unavailable/);
    expect(fx.preparedRun).not.toHaveBeenCalled();
    expect(fx.leases[0].close).toHaveBeenCalledTimes(1);
  });

  it('consumes a prepared configuration with observational deadline without resetting or leaking the lease', async () => {
    const fx = await fixture('claude-code-cli');
    const owner = await directLease(fx);
    const out = await owner.lease.run(
      { ...owner.input, budget: { ...owner.input.budget, deadlineMs: Date.now() - 1 } },
      owner.callbacks,
    );
    expect(out.text).toBe('native automatic answer');
    expect(fx.preparedRun).toHaveBeenCalledTimes(1);
    await owner.lease.close();
    expect(fx.leases[0].close).toHaveBeenCalledTimes(1);
  });

  it('closes each selected fallback lease on the same original domain without dropping unknown reservations', async () => {
    const fx = await fixture('claude-code-cli');
    await fx.save({
      ...fx.config(),
      keys: [...fx.config().keys, { ...fx.config().keys[0], id: 'second-route' }],
    });
    fx.setRun(async (input, callbacks) => {
      callbacks.onUsage(
        { totalTokens: input.keyId === 'selected-cli' ? 2 : 7 },
        'target-observation',
      );
      if (input.keyId === 'selected-cli')
        throw new ProtocolHttpError('owned primary unavailable', 503, 'fixture');
      callbacks.onVisibleRound('fallback-response');
      return { text: 'prepared fallback answer', usage: { totalTokens: 7 }, usageComplete: false };
    });
    const result = await fx.host.ports.runNativeTurn(
      { ...fx.input, fallbacks: [{ ref: { keyId: 'second-route', modelId: 'fixture-model' } }] },
      async () => ({ output: 'unused' }),
    );
    expect(result, JSON.stringify(result)).toMatchObject({ status: 'completed' });
    expect(fx.leases).toHaveLength(2);
    expect(fx.leases.map((lease) => lease.close.mock.calls.length)).toEqual([1, 1]);
    const attempts = rows(fx);
    expect(attempts.map((row) => row.status)).toEqual(['unknown', 'unknown']);
    expect(JSON.parse(attempts[0].outcome_json).runBudget.budgetRef).toBe(
      JSON.parse(attempts[1].outcome_json).runBudget.budgetRef,
    );
  });

  it('closes a prepared successor rejected by its frozen controls without admitting or executing it', async () => {
    const fx = await fixture('claude-code-cli');
    await fx.save({
      ...fx.config(),
      keys: [...fx.config().keys, { ...fx.config().keys[0], id: 'unsupported-successor' }],
    });
    fx.setRun(async (_input, callbacks) => {
      callbacks.onUsage({ totalTokens: 2 }, 'retired-observation');
      throw new ProtocolHttpError('owned primary unavailable', 503, 'fixture');
    });
    const result = await fx.host.ports.runNativeTurn(
      {
        ...fx.input,
        fallbacks: [
          {
            ref: { keyId: 'unsupported-successor', modelId: 'fixture-model' },
            thinking: { level: 'high' },
          },
        ],
      },
      async () => ({ output: 'unused' }),
    );
    expect(result.status).not.toBe('completed');
    expect(fx.preparedRun).toHaveBeenCalledTimes(1);
    expect(fx.leases).toHaveLength(2);
    expect(fx.leases.map((lease) => lease.close.mock.calls.length)).toEqual([1, 1]);
    expect(rows(fx)).toHaveLength(1);
    expect(rows(fx)[0].status).toBe('unknown');
    expect(JSON.parse(rows(fx)[0].usage_json!)).toMatchObject({ totalTokens: 2 });
  });

  it.each([3, 4])(
    'does not treat local configuration-check %s as provider health eligible for fallback',
    async (failingCheck) => {
      const fx = await fixture('claude-code-cli');
      let checks = 0;
      await fx.save({
        ...fx.config(),
        keys: [...fx.config().keys, { ...fx.config().keys[0], id: 'must-not-fallback' }],
      });
      fx.setAssert(() => {
        if (++checks === failingCheck)
          throw new ProtocolHttpError(
            'owned configuration observer failed',
            503,
            'fixture-local-source',
          );
      });
      const result = await fx.host.ports.runNativeTurn(
        {
          ...fx.input,
          fallbacks: [{ ref: { keyId: 'must-not-fallback', modelId: 'fixture-model' } }],
        },
        async () => ({ output: 'unused' }),
      );
      expect(result.status).not.toBe('completed');
      expect(fx.adapter.prepareTurn).toHaveBeenCalledTimes(1);
      expect(fx.preparedRun).not.toHaveBeenCalled();
      expect(rows(fx)).toHaveLength(1);
      expect(rows(fx)[0].status).not.toBe('settled');
    },
  );
});
function rows(fx: Awaited<ReturnType<typeof fixture>>) {
  return fx.dbRead<{ status: string; usage_json: string | null; outcome_json: string }>(
    'SELECT status,usage_json,outcome_json FROM closure_pi_attempts',
  );
}
function controls(fx: Awaited<ReturnType<typeof fixture>>) {
  return fx
    .dbRead<{ binding_json: string }>('SELECT binding_json FROM closure_pi_bindings')
    .map((row) =>
      JSON.parse(JSON.parse(row.binding_json).authority.revisions['closure.turn-controls']),
    );
}

describe('actual saved CLI auto configuration and admitted native execution', () => {
  it.each(automaticCases)(
    'saves/reloads auto %s with independent config %s, then freezes the exact native source',
    async (protocol, configRef) => {
      const fx = await fixture(protocol, configRef);
      const loaded = readModelConfigFromDisk();
      expect(loaded.keys[0].cliExecutable).toBeUndefined();
      expect(loaded.keys[0].cliConfigRef).toBe(configRef);
      expect(readFileSync(join(fx.modelDir, 'keys', 'selected-cli.yaml'), 'utf8')).not.toContain(
        'cliExecutable',
      );
      expect(resolveModel(fx.input.modelRef!)).toMatchObject({ protocol, baseUrl: '', apiKey: '' });
      // Metadata capability queries are not execution grants; each uses its own fixed source.
      expect(await fx.host.ports.supportsExternalModel!(fx.input.modelRef)).toBe(true);
      expect(await nativeDialoguePorts.supportsExternalModel!(fx.input.modelRef)).toBe(true);
      vi.mocked(fx.adapter.resolveExecutable!).mockClear();
      vi.mocked(fx.adapter.qualifyTurn!).mockClear();
      // Installation directory changes after selection do not silently change this invocation.
      fx.setQualify(() => fx.setAutomatic(fx.nextExecutable));
      const result = await fx.host.ports.runNativeTurn(fx.input, async () => {
        throw new Error('unexpected tool effect');
      });
      expect(result, JSON.stringify(result)).toMatchObject({ status: 'completed' });
      expect(fx.adapter.resolveExecutable).toHaveBeenCalledTimes(1);
      expect(fx.adapter.discover).not.toHaveBeenCalled();
      expect(fx.adapter.runTurn).toHaveBeenCalledWith(
        expect.objectContaining({
          executable: fx.executable,
          ...(configRef === undefined ? {} : { configRef }),
          executionSource: expect.objectContaining({
            selection: 'auto',
            executable: fx.executable,
            executableVersion: 'fixture-v1',
          }),
        }),
        expect.anything(),
      );
      const source = cliExecutionSourceSchema.parse(controls(fx)[0].cliExecutionSource);
      expect(source.artifacts).toHaveLength(1);
      expect(source.artifacts[0].sha256).toMatch(/^[a-f0-9]{64}$/);
      const first = rows(fx)[0];
      expect(first.status).toBe('unknown');
      expect(JSON.parse(first.usage_json!)).toEqual({ input: 4, output: 3, totalTokens: 7 });
      expect(JSON.parse(first.outcome_json).cliInvocation.target.executionSource).toEqual(source);
      expect(JSON.parse(first.outcome_json).runBudget).toMatchObject({ ceilingTokens: 1_000_000 });
      // Same completed request reuses committed native answer; it does not re-detect or change its fact.
      const replay = await fx.host.ports.runNativeTurn(fx.input, async () => {
        throw new Error('effect replay');
      });
      expect(replay).toEqual(result);
      expect(fx.adapter.runTurn).toHaveBeenCalledTimes(1);
      expect(rows(fx)).toEqual([first]);
      fx.setQualify(undefined);
      fx.setAutomatic(fx.nextExecutable, 'fixture-v2');
      const next = await fx.host.ports.runNativeTurn(
        { ...fx.input, requestId: 'fresh-automatic-source' },
        async () => ({ output: 'unused' }),
      );
      expect(next, JSON.stringify(next)).toMatchObject({ status: 'completed' });
      expect(controls(fx)[1].cliExecutionSource).toMatchObject({
        executable: fx.nextExecutable,
        executableVersion: 'fixture-v2',
        selection: 'auto',
      });
      expect(rows(fx)[0]).toEqual(first);
      expect(readModelConfigFromDisk().keys[0].cliExecutable).toBeUndefined();
    },
  );

  it.each(protocols)(
    'keeps a saved explicit %s override fixed despite a different automatic installation',
    async (protocol) => {
      const fx = await fixture(protocol, 'explicit-config', true);
      fx.setAutomatic(fx.nextExecutable);
      const result = await fx.host.ports.runNativeTurn(fx.input, async () => ({
        output: 'unused',
      }));
      expect(result, JSON.stringify(result)).toMatchObject({ status: 'completed' });
      expect(fx.adapter.resolveExecutable).toHaveBeenCalledWith(
        { protocol, executable: fx.executable, configRef: 'explicit-config' },
        expect.any(AbortSignal),
      );
      expect(controls(fx)[0].cliExecutionSource).toMatchObject({
        selection: 'explicit',
        configuredExecutable: fx.executable,
        executable: fx.executable,
      });
      expect(readModelConfigFromDisk().keys[0].cliExecutable).toBe(fx.executable);
    },
  );
  it.each(protocols)(
    'refuses a missing explicit %s source without selecting automatic or dispatching',
    async (protocol) => {
      const fx = await fixture(protocol);
      const missing = join(fx.projectPath, 'missing-pinned.exe');
      await fx.save({ ...fx.config(), keys: [{ ...fx.config().keys[0], cliExecutable: missing }] });
      await expect(
        fx.host.ports.runNativeTurn(fx.input, async () => {
          throw new Error('unexpected effect');
        }),
      ).rejects.toThrow('fixture-explicit-executable-not-found');
      expect(fx.adapter.runTurn).not.toHaveBeenCalled();
      expect(fx.adapter.qualifyTurn).not.toHaveBeenCalled();
      expect(rows(fx)).toEqual([]);
      expect(readModelConfigFromDisk().keys[0].cliExecutable).toBe(missing);
    },
  );
  it.each(['file', 'configuration'] as const)(
    'rejects %s drift between qualification and actual dispatch',
    async (change) => {
      const fx = await fixture('claude-code-cli', 'original-config');
      fx.setQualify(async () => {
        if (change === 'file') writeFileSync(fx.executable, 'changed owned source');
        else
          await fx.save({
            ...fx.config(),
            keys: [{ ...fx.config().keys[0], cliConfigRef: 'foreign-config' }],
          });
      });
      await expect(
        fx.host.ports.runNativeTurn(fx.input, async () => {
          throw new Error('unexpected effect');
        }),
      ).rejects.toThrow(
        change === 'file' ? 'executable-source-changed' : 'execution-configuration-changed',
      );
      expect(fx.adapter.runTurn).not.toHaveBeenCalled();
      expect(rows(fx)).toEqual([]);
    },
  );
  it('refuses recreating an unfinished configuration witness, rather than selecting same-path credentials again', async () => {
    const fx = await fixture('claude-code-cli', 'original-config');
    const original = await qualifyCliExecution(
      fx.adapter,
      resolveModel(fx.input.modelRef!),
      fx.input.abort,
      undefined,
      { scope: fx.scope },
    );
    vi.mocked(fx.adapter.resolveExecutable!).mockClear();
    fx.setAutomatic(fx.nextExecutable);
    await expect(
      qualifyCliExecution(
        fx.adapter,
        resolveModel(fx.input.modelRef!),
        fx.input.abort,
        original.source,
      ),
    ).rejects.toThrow('configuration-witness-unavailable');
    expect(fx.adapter.resolveExecutable).not.toHaveBeenCalled();
    fx.setAutomatic(fx.nextExecutable, 'new-version');
    await expect(
      qualifyCliExecution(
        fx.adapter,
        resolveModel(fx.input.modelRef!),
        fx.input.abort,
        original.source,
      ),
    ).rejects.toThrow('configuration-witness-unavailable');
    fx.setAutomatic(fx.nextExecutable, 'fixture-v1');
    await expect(
      qualifyCliExecution(
        fx.adapter,
        { ...resolveModel(fx.input.modelRef!), cliConfigRef: 'other' },
        fx.input.abort,
        original.source,
      ),
    ).rejects.toThrow('execution-configuration-changed');
    writeFileSync(fx.executable, 'changed original source');
    await expect(
      qualifyCliExecution(
        fx.adapter,
        resolveModel(fx.input.modelRef!),
        fx.input.abort,
        original.source,
      ),
    ).rejects.toThrow('configuration-witness-unavailable');
    await original.prepared!.close();
    expect(fx.adapter.runTurn).not.toHaveBeenCalled();
  });
  it('honors cancellation before resolving or dispatching the selected automatic source', async () => {
    const fx = await fixture('claude-code-cli');
    const controller = new AbortController();
    controller.abort();
    expect(
      await fx.host.ports.runNativeTurn({ ...fx.input, abort: controller.signal }, async () => ({
        output: 'unused',
      })),
    ).toEqual({ status: 'aborted' });
    expect(fx.adapter.resolveExecutable).not.toHaveBeenCalled();
    expect(fx.adapter.runTurn).not.toHaveBeenCalled();
  });
  it('freezes and accounts an automatically resolved CLI fallback on the same original domain', async () => {
    const fx = await fixture('antigravity-cli', 'selected-config');
    const secondExecutable = join(fx.projectPath, 'successor.exe');
    writeFileSync(secondExecutable, 'owned successor');
    const successor: CliProviderAdapter = {
      protocol: 'claude-code-cli',
      capabilities,
      discover: fx.adapter.discover,
      resolveExecutable: vi.fn(async (input) => {
        expect(input.configRef).toBe('successor-config');
        expect(input.executable).toBeUndefined();
        return secondExecutable;
      }),
      qualifyTurn: vi.fn(async () => ({ ...capabilities, executableVersion: 'successor-v1' })),
      runTurn: vi.fn(async (input, callbacks) => {
        expect(input.executable).toBe(secondExecutable);
        callbacks.onVisibleRound('successor');
        return { text: 'successor answer', usage: { totalTokens: 11 }, usageComplete: false };
      }),
    };
    successor.prepareTurn = async (selection, signal) => ({
      qualification: await successor.qualifyTurn!(selection, signal),
      assertCurrent: async () => {},
      run: successor.runTurn,
      close: async () => {},
    });
    unregister.push(registerCliProviderAdapter(successor));
    await fx.save({
      ...fx.config(),
      keys: [
        ...fx.config().keys,
        {
          ...fx.config().keys[0],
          id: 'successor',
          protocol: 'claude-code-cli',
          cliConfigRef: 'successor-config',
        },
      ],
    });
    fx.setRun(async (_input, callbacks) => {
      callbacks.onUsage({ totalTokens: 2 }, 'retired-known-observation');
      throw new ProtocolHttpError('owned primary unavailable', 503, 'fixture');
    });
    const result = await fx.host.ports.runNativeTurn(
      { ...fx.input, fallbacks: [{ ref: { keyId: 'successor', modelId: 'fixture-model' } }] },
      async () => ({ output: 'unused' }),
    );
    expect(result, JSON.stringify(result)).toMatchObject({ status: 'completed' });
    const attempts = rows(fx);
    expect(attempts).toHaveLength(2);
    expect(attempts.map((row) => row.status)).toEqual(['unknown', 'unknown']);
    const facts = attempts.map((row) => JSON.parse(row.outcome_json));
    expect(facts[0].runBudget.budgetRef).toBe(facts[1].runBudget.budgetRef);
    expect(facts[1].cliInvocation.target).toMatchObject({
      fallbackIndex: 1,
      modelRef: { keyId: 'successor', modelId: 'fixture-model' },
      executionSource: {
        selection: 'auto',
        executable: secondExecutable,
        configRef: 'successor-config',
        executableVersion: 'successor-v1',
      },
    });
    expect(successor.resolveExecutable).toHaveBeenCalledTimes(1);
    expect(attempts.map((row) => JSON.parse(row.usage_json!))).toEqual([
      { totalTokens: 2 },
      { totalTokens: 11 },
    ]);
  });

  it('preserves a completed frozen source and its unknown hold across actual cold native reopen', async () => {
    const fx = await fixture('claude-code-cli', 'exact-config');
    const first = await fx.host.ports.runNativeTurn(fx.input, async () => ({ output: 'unused' }));
    expect(first.status).toBe('completed');
    const before = rows(fx),
      originalControls = controls(fx);
    await fx.host.close();
    hosts.splice(hosts.indexOf(fx.host), 1);
    fx.setAutomatic(fx.nextExecutable, 'fixture-v2');
    const reopened = await openClosureDialogueHost({
      projectPath: fx.projectPath,
      gateway: createGatewayModels({
        gatewayDispatch: async () => {
          throw new Error('cold HTTP dispatch');
        },
      }),
      runBudgetPlans: {
        resolve: (id) => (id === 'owned-plan' ? { ceilingTokens: 1_000_000 } : undefined),
      },
    });
    hosts.push(reopened);
    const replay = await reopened.ports.runNativeTurn(fx.input, async () => {
      throw new Error('cold effect replay');
    });
    expect(replay, JSON.stringify(replay)).toEqual(first);
    expect(fx.adapter.runTurn).toHaveBeenCalledTimes(1);
    expect(fx.adapter.resolveExecutable).toHaveBeenCalledTimes(1);
    expect(rows(fx)).toEqual(before);
    expect(controls(fx)).toEqual(originalControls);
  });
  it('checks every reported launch artifact rather than treating a shim checksum as the full executor', async () => {
    const fx = await fixture('claude-code-cli');
    const command = join(fx.projectPath, 'owned-node.exe'),
      launcher = join(fx.projectPath, 'owned-codex.js');
    writeFileSync(command, 'synthetic node command');
    writeFileSync(launcher, 'synthetic launcher');
    fx.adapter.qualifyTurn = async () => ({
      ...capabilities,
      executableVersion: 'fixture-v1',
      executableArtifacts: [command, launcher],
    });
    const selected = await qualifyCliExecution(
      fx.adapter,
      resolveModel(fx.input.modelRef!),
      fx.input.abort,
      undefined,
      { scope: fx.scope },
    );
    expect(selected.source.artifacts.map((file) => file.path).sort()).toEqual(
      [fx.executable, command, launcher].sort(),
    );
    writeFileSync(launcher, 'changed synthetic launcher');
    await expect(assertCliExecutionFiles(selected.source, fx.input.abort)).rejects.toThrow(
      'executable-source-changed',
    );
    await selected.prepared!.close();
    expect(fx.adapter.runTurn).not.toHaveBeenCalled();
  });
  it.each(['healthy', 'server', 'missing-bound'] as const)(
    'keeps strict HTTP accounting before an automatic CLI successor (%s)',
    async (scenario) => {
      const fx = await fixture('claude-code-cli', 'successor-config');
      await fx.save({
        ...fx.config(),
        keys: [
          ...fx.config().keys,
          {
            id: 'http-primary',
            name: 'owned HTTP fixture',
            protocol: 'openai-compatible',
            apiKey: 'synthetic-unused-key',
            baseUrl: 'http://127.0.0.1:1/v1',
            models: [
              {
                id: 'bounded-http',
                alias: 'bounded HTTP fixture',
                capability: 'text',
                enabled: true,
              },
            ],
          },
        ],
      });
      await fx.host.close();
      hosts.splice(hosts.indexOf(fx.host), 1);
      const dispatch = vi.fn(
        async (
          call: Parameters<
            import('../../main/runtime/piDurable/modelsGateway').GatewayDispatchFn
          >[0],
        ) => {
          await call.native.preparation!.assertCurrent();
          expect(call.payload.request.maxTokens).toBe(30);
          if (scenario === 'healthy')
            return {
              model: 'bounded-http',
              text: 'healthy bounded HTTP',
              usage: { promptTokens: 4, completionTokens: 2, totalTokens: 6 },
            };
          call.native.onUsage!({ promptTokens: 4, completionTokens: 2, totalTokens: 6 });
          throw new ProtocolHttpError('owned HTTP failure', 503, 'fixture');
        },
      );
      const gateway = createGatewayModels({ gatewayDispatch: dispatch });
      if (scenario !== 'missing-bound')
        gateway.setModelHardLimits('http-primary', 'bounded-http', {
          version: 1,
          contextWindow: 20,
          maxOutputTokens: 30,
          provenance: 'owned deterministic synthetic request bound',
        });
      const host = await openClosureDialogueHost({
        projectPath: fx.projectPath,
        gateway,
        runBudgetPlans: {
          resolve: (id) => (id === 'owned-plan' ? { ceilingTokens: 1_000_000 } : undefined),
        },
      });
      hosts.push(host);
      const result = await host.ports.runNativeTurn(
        {
          ...fx.input,
          modelRef: { keyId: 'http-primary', modelId: 'bounded-http' },
          fallbacks: [{ ref: fx.input.modelRef! }],
        },
        async () => ({ output: 'unused' }),
      );
      expect(result.status).toBe(scenario === 'missing-bound' ? 'error' : 'completed');
      expect(fx.adapter.resolveExecutable).toHaveBeenCalledTimes(scenario === 'server' ? 1 : 0);
      expect(fx.adapter.runTurn).toHaveBeenCalledTimes(scenario === 'server' ? 1 : 0);
      if (scenario === 'missing-bound') {
        expect(dispatch).not.toHaveBeenCalled();
        expect(rows(fx)).toHaveLength(0);
      } else {
        const attempts = rows(fx),
          facts = attempts.map((row) => JSON.parse(row.outcome_json));
        expect(facts[0].runBudget.bound.source).toBe('validated-hard-model-limits');
        if (scenario === 'server') {
          expect(attempts[0].status).toBe('unknown');
          expect(facts[0].runBudget.reservedTokens).toBe(50);
          expect(facts[0].runBudget.settledTokens).toBeUndefined();
          expect(facts[1].runBudget.bound.source).toBe('cli-observed');
          expect(facts[0].runBudget.budgetRef).toBe(facts[1].runBudget.budgetRef);
          expect(facts[1].cliInvocation.target.executionSource).toMatchObject({
            selection: 'auto',
            configRef: 'successor-config',
            executable: fx.executable,
          });
        } else expect(attempts[0].status).toBe('settled');
      }
    },
  );

  it.each(protocols)(
    'resolves automatic %s through the real native one-shot consumer',
    async (protocol) => {
      const fx = await fixture(protocol, 'oneshot-config');
      const result = await fx.host.ports.runNativeOneShot!({
        projectPath: fx.projectPath,
        source: 'agent-generate',
        invocationKey: 'owned-auto-one-shot',
        attempt: 1,
        modelRef: fx.input.modelRef!,
        userContent: 'one-shot native request',
        abort: fx.input.abort,
      });
      expect(result, JSON.stringify(result)).toMatchObject({
        content: 'native automatic answer',
        modelRef: fx.input.modelRef,
        nativeEntryId: expect.any(String),
        replayed: false,
      });
      expect(fx.adapter.resolveExecutable).toHaveBeenCalledTimes(1);
      expect(fx.adapter.runTurn).toHaveBeenCalledTimes(1);
      expect(controls(fx)[0].cliExecutionSource).toMatchObject({
        selection: 'auto',
        executable: fx.executable,
        configRef: 'oneshot-config',
      });
      expect(rows(fx)[0].status).toBe('unknown');
    },
  );

  it('withholds a rebuild continuation after external launch-file replacement, retaining its committed native read', async () => {
    const fx = await fixture('claude-code-cli');
    setCliBridgeConsent('claude-code-cli', 'granted');
    let released = 0;
    fx.adapter.qualifyTurn = async () => ({
      ...capabilities,
      dynamicTools: 'rebuild',
      executableVersion: 'fixture-v1',
    });
    fx.setRun(async (_input, callbacks) => {
      callbacks.onUsage({ totalTokens: 5 }, 'observed-before-read');
      await callbacks.onAssistant({
        id: 'read-before-rebuild',
        boundary: 'assistant-round',
        text: '',
        toolCalls: [{ id: 'read-call', name: 'read_note', arguments: {} }],
      });
      ++released;
      return { text: 'must not continue with replaced executor' };
    });
    const execute = vi.fn(async () => {
      // Adversarial fixture injection: an external installer changes the owned
      // executable while the genuine native read is in flight.
      writeFileSync(fx.executable, 'externally replaced fixture executable');
      return { output: 'committed exact native read result' };
    });
    const result = await fx.host.ports.runNativeTurn(
      {
        ...fx.input,
        externalMode: 'closure-tools',
        tools: [
          {
            id: 'read_note',
            description: 'Read note',
            parametersJson: { type: 'object', properties: {} },
          },
        ],
      },
      execute,
    );
    expect(result.status).not.toBe('completed');
    expect(JSON.stringify(result)).toContain('executable-source-changed');
    expect(execute).toHaveBeenCalledTimes(1);
    expect(released).toBe(0);
    expect(fx.adapter.runTurn).toHaveBeenCalledTimes(1);
    const attempts = rows(fx);
    expect(attempts).toHaveLength(1);
    expect(attempts[0].status).not.toBe('settled');
    expect(JSON.parse(attempts[0].usage_json!)).toMatchObject({ totalTokens: 5 });
    expect(
      fx
        .dbRead<{ record: string }>('SELECT record FROM entries')
        .some((row) => row.record.includes('committed exact native read result')),
    ).toBe(true);
  });
});
