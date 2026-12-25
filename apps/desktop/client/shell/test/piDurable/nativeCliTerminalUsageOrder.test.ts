import { afterEach, describe, expect, it, vi } from 'vitest';
import '../../main/ipc/modelGatewayIpc';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import type { Options, Query, SDKMessage, SDKUserMessage } from '@closure/claude-cli-sdk';
import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import type {
  CliProtocol,
  CliProviderAdapter,
  CliTurnCallbacks,
  CliTurnInput,
  ModelConfig,
  PiNativeToolSpec,
} from '@closure/shared-contracts';
const selected = vi.hoisted(() => ({
  config: undefined as ModelConfig | undefined,
  home: undefined as string | undefined,
}));
vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));
vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:os')>()),
  homedir: () => {
    if (!selected.home) throw new Error('terminal-order-owned-home-unavailable');
    return selected.home;
  },
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => selected.config,
}));
vi.mock('../../main/ipc/clientIdentity', () => ({
  computeClientUserAgent: () => 'owned-terminal-order/1',
}));
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { registerCliProviderAdapter } from '@closure/pi-runtime-host/runtime/cliBridge/providerRegistry';
import { setCliBridgeConsent } from '@closure/pi-runtime-host/runtime/cliBridge/consent';
import {
  createClaudeTurn,
  ClaudeCliTurnError,
  type ClaudeSdk,
} from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/sdkSession';
import { claudeEnvironment } from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/environment';
import type { OwnedClaudeProcesses } from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/process';
import { rmBestEffort } from './piDurableFixture';
import { INSTALLED_ELECTRON_RUNTIME } from '../helpers/installedElectronRuntime';

type Scenario =
  | 'claude-result'
  | 'claude-small'
  | 'claude-pre-result'
  | 'claude-error'
  | 'claude-invalid'
  | 'claude-held-tool'
  | 'codex-pre-result'
  | 'codex-late-close'
  | 'source'
  | 'caller-stop'
  | 'deadline'
  | 'cleanup'
  | 'cleanup-buffered';
type Attempt = {
  attempt_id: string;
  conversation_id: string;
  task_id: string;
  status: string;
  usage_json: string | null;
  outcome_json: string;
};
type Outcome = {
  runBudget: {
    budgetRef: string;
    ceilingTokens: number;
    reservedTokens: number;
    observedTokens?: number;
    settledTokens?: number;
    bound: { source: string };
    violation?: unknown;
    softLimitExceeded?: { actualTokens: number; limitTokens: number };
  };
  cliUsageComplete?: boolean;
  cliProviderCompletion?: unknown;
};
type Resource = {
  run(): Promise<import('@closure/shared-contracts').CliTurnCompletion>;
  cancel(): Promise<void>;
  close(): Promise<void>;
  join(): Promise<void>;
};
const resources: Fixture[] = [];
const readTool: PiNativeToolSpec = {
  id: 'read_note',
  description: 'Owned read-only wait',
  parametersJson: { type: 'object', properties: {}, additionalProperties: false },
};

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((done) => {
    release = done;
  });
  return { promise, release };
}
function afterAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) =>
    signal.addEventListener('abort', () => resolve(), { once: true }),
  );
}
class EventQueue implements AsyncIterable<SDKMessage> {
  private values: SDKMessage[] = [];
  private waiter?: {
    resolve(value: IteratorResult<SDKMessage>): void;
    reject(error: unknown): void;
  };
  private ended = false;
  private failure?: { error: unknown };
  push(value: Record<string, unknown>): void {
    if (this.ended) return;
    const event = value as unknown as SDKMessage;
    if (this.waiter) {
      const waiter = this.waiter;
      this.waiter = undefined;
      waiter.resolve({ value: event, done: false });
    } else this.values.push(event);
  }
  fail(error: unknown): void {
    this.failure ??= { error };
    this.waiter?.reject(this.failure.error);
    this.waiter = undefined;
    this.ended = true;
    this.values = [];
  }
  close(): void {
    this.ended = true;
    this.values = [];
    this.waiter?.resolve({ value: undefined, done: true });
    this.waiter = undefined;
  }
  [Symbol.asyncIterator](): AsyncIterator<SDKMessage> {
    return {
      next: (): Promise<IteratorResult<SDKMessage>> =>
        this.failure
          ? Promise.reject(this.failure.error)
          : this.values.length
            ? Promise.resolve({ value: this.values.shift()!, done: false })
            : this.ended
              ? Promise.resolve({ value: undefined, done: true })
              : new Promise<IteratorResult<SDKMessage>>((resolve, reject) => {
                  this.waiter = { resolve, reject };
                }),
    };
  }
}

class Fixture {
  readonly root = mkdtempSync(join(tmpdir(), 'native-terminal-usage-order-'));
  readonly source = join(this.root, 'owned-source.txt');
  readonly executable = join(this.root, 'owned-never-executed.exe');
  readonly caller = new AbortController();
  readonly trace: string[] = [];
  readonly physical: CliTurnInput[] = [];
  readonly pending = new Set<Promise<unknown>>();
  readonly parsers: Resource[] = [];
  readonly parserFailures: unknown[] = [];
  readonly effectEntered = gate();
  readonly usage140Published = gate();
  readonly releaseEffect = gate();
  readonly effects: string[] = [];
  readonly protocol: CliProtocol;
  host?: ClosureDialogueHost;
  unregister?: () => void;
  restoreClock?: () => void;
  private cleanup?: Promise<void>;
  private cleanupFaultUsed = false;
  constructor(readonly scenario: Scenario) {
    this.protocol = scenario.startsWith('codex') ? 'codex-cli' : 'claude-code-cli';
    writeFileSync(this.source, 'original-owned-source');
    writeFileSync(this.executable, 'Finite controlled parser carrier. Never spawned.');
  }
  assertSource(signal: AbortSignal): void {
    signal.throwIfAborted();
    if (readFileSync(this.source, 'utf8') !== 'original-owned-source')
      throw new Error('cli-native-auth-source-changed');
  }
  rows(): Attempt[] {
    const db = new Database(
      join(this.root, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'),
      { readonly: true },
    );
    try {
      return db
        .prepare(
          'SELECT attempt_id,conversation_id,task_id,status,usage_json,outcome_json FROM closure_pi_attempts ORDER BY rowid',
        )
        .all() as Attempt[];
    } finally {
      db.close();
    }
  }
  assertAdmitted(input: CliTurnInput): void {
    expect(input.budget).toMatchObject({
      mode: 'cli-observed',
      softTokenLimit: 100,
      reservationTokens: 12,
    });
    const rows = this.rows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      attempt_id: input.nativeReference.attemptId,
      task_id: input.nativeReference.taskId,
      conversation_id: input.nativeReference.conversationId,
      status: 'dispatching',
    });
    expect(input.nativeReference.originalRequestId).toBe('terminal-order-original');
    expect(JSON.parse(rows[0].outcome_json).runBudget).toMatchObject({
      reservedTokens: 12,
      ceilingTokens: 100,
    });
    expect(input.sessionId).toMatch(/^closure-physical-[0-9a-f-]{36}$/);
  }
  async open(): Promise<void> {
    expect(process.versions.electron).toBe(INSTALLED_ELECTRON_RUNTIME.electron);
    expect(process.versions.modules).toBe(INSTALLED_ELECTRON_RUNTIME.modules);
    selected.home = this.root;
    const capabilities: CliProviderAdapter['capabilities'] = {
      text: true,
      streaming: true,
      closureTools: true,
      structuredOutput: false,
      vision: false,
      toolIsolation: 'verified',
      dynamicTools: 'live',
      roundLimit: 'provider',
      usage: 'turn',
      exactResume: false,
    };
    const adapter: CliProviderAdapter = {
      protocol: this.protocol,
      capabilities,
      discover: async () => ({
        protocol: this.protocol,
        status: 'catalog',
        checkedAt: Date.now(),
        models: [],
      }),
      resolveExecutable: async () => this.executable,
      qualifyTurn: async () => ({
        ...capabilities,
        executableVersion: 'owned-parser-fixture',
        executableArtifacts: [this.executable],
      }),
      prepareTurn: async (model) => {
        let consumed = false,
          closed = false;
        return {
          qualification: await adapter.qualifyTurn!(model),
          assertCurrent: async (signal) => {
            if (closed) throw new Error('owned-terminal-lease-closed');
            this.assertSource(signal);
          },
          close: async () => {
            closed = true;
          },
          run: async (input, callbacks) => {
            if (consumed || closed || input.modelId !== model.modelId)
              throw new Error('owned-terminal-lease-mismatch');
            consumed = true;
            this.assertSource(input.signal);
            this.assertAdmitted(input);
            this.physical.push(input);
            if (this.protocol === 'codex-cli') throw new Error('codex-cli-retired-manual-reselect');
            const parser = this.claude(input, callbacks);
            this.parsers.push(parser);
            const original = parser.run();
            this.pending.add(original);
            try {
              return await original;
            } finally {
              this.pending.delete(original);
            }
          },
        };
      },
      runTurn: async () => {
        throw new Error('real main prepared route required');
      },
      cancel: async () => {
        await Promise.all(this.parsers.map((parser) => parser.cancel()));
      },
    };
    this.unregister = registerCliProviderAdapter(adapter);
    selected.config = {
      keys: [
        {
          id: 'terminal-order-key',
          name: 'Owned parser only',
          protocol: this.protocol,
          apiKey: '',
          cliExecutable: this.executable,
          models: [
            {
              id: 'terminal-fixture',
              alias: 'terminal-fixture',
              capability: 'text',
              enabled: true,
            },
          ],
        },
      ],
    };
    setCliBridgeConsent(this.protocol, 'granted');
    const gateway = createGatewayModels({
      gatewayDispatch: async () => {
        throw new Error('terminal-order HTTP forbidden');
      },
    });
    this.host = await openClosureDialogueHost({
      projectPath: this.root,
      gateway,
      runBudgetPlans: {
        resolve: (id) => (id === 'finite-terminal-plan' ? { ceilingTokens: 100 } : undefined),
      },
      resolveExternalTurnMode: (_ref, hasTools) => (hasTools ? 'closure-tools' : 'text-only'),
    });
  }
  private claude(input: CliTurnInput, callbacks: CliTurnCallbacks): Resource {
    const queue = new EventQueue();
    const handlers: ((request: {
      params: { name: string; arguments: Record<string, unknown> };
    }) => Promise<unknown>)[] = [];
    let script: Promise<void> = Promise.resolve();
    let queryClosed = false;
    const terminal = (total: number, subtype = 'success') => {
      const promptTokens = Math.min(10, Math.floor(total / 2)),
        completionTokens = total - promptTokens;
      this.trace.push(`sdk-result-enqueued:${total}`);
      queue.push({
        type: 'result',
        uuid: 'owned-result',
        session_id: 'owned-sdk-session',
        subtype,
        is_error: subtype !== 'success',
        result: 'terminal answer',
        usage: {
          input_tokens: promptTokens,
          output_tokens: completionTokens,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
        modelUsage: {
          'terminal-fixture': {
            inputTokens: promptTokens,
            outputTokens: completionTokens,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 0,
          },
        },
      });
    };
    const closeQuery = () => {
      if (queryClosed) return;
      queryClosed = true;
      queue.close();
      this.trace.push('sdk-query-close');
      if (this.scenario === 'source') writeFileSync(this.source, 'changed-after-terminal');
      if (this.scenario === 'caller-stop')
        this.caller.abort(new DOMException('owned author Stop after SDK terminal', 'AbortError'));
      if (this.scenario === 'deadline') {
        const clock = vi.spyOn(Date, 'now').mockReturnValue(input.budget.deadlineMs + 1);
        this.restoreClock = () => {
          clock.mockRestore();
        };
      }
      if (
        (this.scenario === 'cleanup' || this.scenario === 'cleanup-buffered') &&
        !this.cleanupFaultUsed
      ) {
        this.cleanupFaultUsed = true;
        throw new Error('owned-query-close-failed');
      }
    };
    const sdk = {
      resolveSettings: async () => ({ sources: [], effective: {} }),
      createSdkMcpServer: () => ({
        instance: {
          close: async () => {},
          server: {
            setRequestHandler: (_schema: unknown, handler: (typeof handlers)[number]) => {
              handlers.push(handler);
            },
            sendToolListChanged: async () => {},
          },
        },
      }),
      query: ({ prompt }: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => {
        script = (async () => {
          for await (const _user of prompt) {
            this.trace.push('sdk-input');
            if (this.scenario !== 'claude-invalid')
              queue.push({
                type: 'assistant',
                uuid: 'owned-assistant',
                session_id: 'owned-sdk-session',
                message: {
                  id: 'owned-response',
                  model: input.modelId,
                  stop_reason: this.scenario === 'claude-held-tool' ? 'tool_use' : 'end_turn',
                  content:
                    this.scenario === 'claude-held-tool'
                      ? [
                          {
                            type: 'tool_use',
                            id: 'owned-call',
                            name: 'mcp__closure__read_note',
                            input: {},
                          },
                        ]
                      : [{ type: 'text', text: 'terminal answer' }],
                },
              });
            if (this.scenario === 'claude-pre-result') {
              // A separate active message_delta is not retroactively terminal.
              queue.push({
                type: 'stream_event',
                session_id: 'owned-sdk-session',
                event: {
                  type: 'message_delta',
                  delta: { stop_reason: 'end_turn' },
                  usage: { input_tokens: 10, output_tokens: 110 },
                },
              });
              terminal(140);
            } else if (this.scenario === 'claude-held-tool') {
              queue.push({
                type: 'stream_event',
                session_id: 'owned-sdk-session',
                event: { type: 'message_stop' },
              });
              await Promise.race([this.effectEntered.promise, afterAbort(input.signal)]);
              if (!input.signal.aborted) terminal(140);
            } else
              terminal(
                ['claude-result', 'claude-error', 'claude-invalid', 'cleanup-buffered'].includes(
                  this.scenario,
                )
                  ? 140
                  : 7,
                this.scenario === 'claude-error' ? 'error_during_execution' : 'success',
              );
          }
        })();
        void script.catch((error) => queue.fail(error));
        return {
          [Symbol.asyncIterator]: () => queue[Symbol.asyncIterator](),
          initializationResult: async () => ({
            hooks_applied: true,
            account: { apiProvider: 'firstParty' },
            models: [],
          }),
          supportedModels: async () => [
            {
              value: input.modelId,
              resolvedModel: input.modelId,
              displayName: 'Owned',
              description: 'Finite SDK queue',
            },
          ],
          mcpServerStatus: async () => {
            if (input.mode !== 'closure-tools') return [];
            const list = handlers[0];
            if (!list) throw new Error('real SDK list-tools handler was not registered');
            return [
              {
                name: 'closure',
                source: 'sdk',
                status: 'connected',
                tools: (
                  (await list({ params: { name: '', arguments: {} } })) as {
                    tools: { name: string }[];
                  }
                ).tools,
              },
            ];
          },
          interrupt: async () => ({ still_queued: [] }),
          close: closeQuery,
        } as unknown as Query;
      },
    } as unknown as ClaudeSdk;
    const owned = {
      close: async () => {},
      spawn: () => {
        throw new Error('SDK must not spawn a process');
      },
      command: () => {
        throw new Error('SDK must not run metadata or vendor commands');
      },
    } as unknown as OwnedClaudeProcesses;
    const observed: CliTurnCallbacks = {
      ...callbacks,
      onUsage: (usage, id) => {
        this.trace.push(`sdk-usage:${usage.totalTokens ?? 'partial'}`);
        callbacks.onUsage(usage, id);
        if (usage.totalTokens === 140) this.usage140Published.release();
      },
    };
    const turn = createClaudeTurn(
      sdk,
      input,
      observed,
      {
        cwd: this.root,
        env: claudeEnvironment(this.root, {}),
        identity: 'owned-terminal-source',
        close: async () => {},
        assertCurrent: async (signal) => this.assertSource(signal),
      },
      owned,
      async (signal) => this.assertSource(signal),
    );
    return {
      run: async () => {
        try {
          const result = await turn.run();
          this.trace.push('claude-drain-return');
          return result;
        } catch (error) {
          this.parserFailures.push(error);
          throw error;
        } finally {
          await script.catch(() => undefined);
        }
      },
      cancel: () => turn.cancel('owned-native-stop'),
      close: async () => {
        queue.close();
        closeQuery();
      },
      join: async () => {
        await script;
      },
    };
  }
  start() {
    if (!this.host) throw new Error('owned native host missing');
    const held = this.scenario === 'claude-held-tool';
    const original = this.host.ports.runNativeTurn(
      {
        projectPath: this.root,
        sessionId: 'terminal-order-business',
        requestId: 'terminal-order-original',
        userContent: 'Finite parser fixture, no provider service.',
        modelRef: { keyId: 'terminal-order-key', modelId: 'terminal-fixture' },
        permissionMode: 'readonly',
        externalMode: held ? 'closure-tools' : 'text-only',
        tools: held ? [readTool] : [],
        maxRounds: 5,
        runPlan: { planId: 'finite-terminal-plan' },
        abort: this.caller.signal,
        onEvent: () => {},
      },
      async () => {
        this.effects.push('entered');
        this.trace.push('native-read-entered');
        this.effectEntered.release();
        const signal = this.physical[0].signal;
        await Promise.race([this.releaseEffect.promise, afterAbort(signal)]);
        signal.throwIfAborted();
        this.effects.push('returned');
        return { output: 'owned read result' };
      },
    );
    this.pending.add(original);
    void original.then(
      () => this.pending.delete(original),
      () => this.pending.delete(original),
    );
    return original;
  }
  async finish(): Promise<void> {
    await Promise.allSettled([...this.pending]);
    await this.host?.close();
  }
  async execute() {
    const result = await this.start();
    await this.finish();
    return result;
  }
  close(): Promise<void> {
    this.cleanup ??= (async () => {
      const failures: unknown[] = [];
      this.caller.abort(new DOMException('owned test cleanup', 'AbortError'));
      this.releaseEffect.release();
      this.effectEntered.release();
      for (const parser of this.parsers) {
        try {
          await parser.cancel();
        } catch (error) {
          failures.push(error);
        }
      }
      try {
        await this.host?.close();
      } catch (error) {
        failures.push(error);
      }
      await Promise.allSettled([...this.pending]);
      for (const parser of this.parsers) {
        try {
          await parser.close();
        } catch (error) {
          failures.push(error);
        }
        try {
          await parser.join();
        } catch (error) {
          failures.push(error);
        }
      }
      this.restoreClock?.();
      this.unregister?.();
      rmBestEffort(this.root);
      if (failures.length)
        throw new AggregateError(failures, 'owned terminal fixture cleanup failed');
    })();
    return this.cleanup;
  }
}

afterEach(async () => {
  const failures: unknown[] = [];
  for (const fixture of resources.splice(0).reverse()) {
    try {
      await fixture.close();
    } catch (error) {
      failures.push(error);
    }
  }
  selected.config = undefined;
  selected.home = undefined;
  if (failures.length)
    throw new AggregateError(failures, 'terminal order secondary cleanup failures');
});
async function fixture(scenario: Scenario): Promise<Fixture> {
  const value = new Fixture(scenario);
  resources.push(value);
  await value.open();
  return value;
}
function originalRow(value: Fixture, total: number): { row: Attempt; outcome: Outcome } {
  const rows = value.rows();
  expect(rows).toHaveLength(1);
  expect(value.physical).toHaveLength(1);
  const row = rows[0],
    input = value.physical[0];
  expect(row).toMatchObject({
    attempt_id: input.nativeReference.attemptId,
    task_id: input.nativeReference.taskId,
    conversation_id: input.nativeReference.conversationId,
  });
  expect(JSON.parse(row.usage_json!)).toMatchObject({ totalTokens: total });
  const outcome = JSON.parse(row.outcome_json) as Outcome;
  expect(outcome.runBudget).toMatchObject({
    reservedTokens: 12,
    ceilingTokens: 100,
    observedTokens: total,
    bound: { source: 'cli-observed' },
  });
  expect(outcome.runBudget.violation).toBeUndefined();
  return { row, outcome };
}
function unknownExecution(value: Fixture, total: number): void {
  const { row, outcome } = originalRow(value, total);
  expect(row.status).toBe('unknown');
  expect(outcome.runBudget.settledTokens).toBeUndefined();
  expect(outcome.cliUsageComplete).toBe(false);
  expect(outcome.cliProviderCompletion).toBeUndefined();
  expect(value.caller.signal.aborted).toBe(false);
  expect(value.trace.filter((event) => event === 'sdk-input')).toHaveLength(1);
}

describe('real parser terminal usage through admitted native SQLite carrier', () => {
  it('Claude successful result-only140 is final incurred usage: completed140, original12 and overrun, no successor', async () => {
    const value = await fixture('claude-result');
    const result = await value.execute();
    expect(result.status, JSON.stringify({ result, trace: value.trace })).toBe('completed');
    const { row, outcome } = originalRow(value, 140);
    expect(row.status).toBe('settled');
    expect(outcome.cliUsageComplete).toBe(true);
    expect(outcome.runBudget).toMatchObject({
      settledTokens: 140,
      softLimitExceeded: { actualTokens: 140, limitTokens: 100 },
    });
    expect(value.effects).toEqual([]);
    expect(value.trace.filter((event) => event === 'sdk-input')).toHaveLength(1);
    expect(value.trace).toContain('claude-drain-return');
  });
  it('Claude real successful result7 below the original100 cap still settles on its own physical row', async () => {
    const value = await fixture('claude-small');
    const result = await value.execute();
    expect(result.status, JSON.stringify({ result, trace: value.trace })).toBe('completed');
    const { row, outcome } = originalRow(value, 7);
    expect(row.status).toBe('settled');
    expect(outcome.runBudget.settledTokens).toBe(7);
    expect(value.effects).toEqual([]);
  });
  it('Claude buffered140 survives a real SDK cleanup failure as nonfinal usage with the original cause/full12 and no successor', async () => {
    const value = await fixture('cleanup-buffered');
    const result = await value.execute();
    expect(result.status).toBe('error');
    unknownExecution(value, 140);
    expect(value.parserFailures).toHaveLength(1);
    expect(value.parserFailures[0]).toBeInstanceOf(ClaudeCliTurnError);
    const failure = value.parserFailures[0] as ClaudeCliTurnError;
    expect(failure.message).toBe('claude-cli-query-cleanup-failed');
    expect(failure.usage).toMatchObject({ totalTokens: 140 });
    expect(failure.usageComplete).toBe(false);
    expect(failure.cleanupFailures).toContain('claude-cli-query-cleanup-failed');
    expect(value.trace.indexOf('sdk-usage:140')).toBeLessThan(
      value.trace.indexOf('sdk-query-close'),
    );
    expect(value.trace).not.toContain('claude-drain-return');
    expect(value.effects).toEqual([]);
  });
  it('Claude active message_delta120 continues to its genuine complete result140', async () => {
    const value = await fixture('claude-pre-result');
    const result = await value.execute();
    expect(result.status).toBe('completed');
    const { row, outcome } = originalRow(value, 140);
    expect(row.status).toBe('settled');
    expect(outcome.runBudget.settledTokens).toBe(140);
    expect(value.trace).toContain('sdk-result-enqueued:140');
    expect(value.trace).toContain('claude-drain-return');
    expect(value.trace).toContain('sdk-usage:140');
    expect(value.effects).toEqual([]);
  });
  it.each(['claude-error', 'claude-invalid'] as const)(
    '%s result140 cannot manufacture completion or execute a new effect',
    async (scenario) => {
      const value = await fixture(scenario);
      const result = await value.execute();
      expect(result.status).toBe('error');
      unknownExecution(value, 140);
      expect(value.trace).not.toContain('claude-drain-return');
      expect(value.effects).toEqual([]);
    },
  );
  it('Claude result140 waits for the qualified native read instead of treating usage as cancellation', async () => {
    const value = await fixture('claude-held-tool');
    const original = value.start();
    await Promise.race([
      value.usage140Published.promise,
      original.then((result) => {
        throw new Error(
          `original native turn ended before actual140 observation: ${JSON.stringify(result)}`,
        );
      }),
    ]);
    expect(value.physical[0].signal.aborted).toBe(false);
    value.releaseEffect.release();
    const result = await original;
    await value.finish();
    expect(result.status).toBe('completed');
    expect(originalRow(value, 140).row.status).toBe('settled');
    expect(value.effects).toEqual(['entered', 'returned']);
    expect(value.trace).toContain('claude-drain-return');
    expect(value.trace.indexOf('native-read-entered')).toBeLessThan(
      value.trace.indexOf('sdk-usage:140'),
    );
  });
  it.each(['codex-pre-result', 'codex-late-close'] as const)(
    '%s requires manual carrier reselection before native admission',
    async (scenario) => {
      const value = new Fixture(scenario);
      resources.push(value);
      await expect(value.open()).rejects.toThrow('codex-cli-retired-manual-reselect');
      expect(value.host).toBeUndefined();
      expect(value.physical).toEqual([]);
      expect(value.parsers).toEqual([]);
      expect(value.effects).toEqual([]);
    },
  );
  it('delivers a valid terminal after the observed deadline passes during SDK cleanup', async () => {
    const value = await fixture('deadline');
    const result = await value.execute();
    expect(result.status).toBe('completed');
    const { row, outcome } = originalRow(value, 7);
    expect(row.status).toBe('settled');
    expect(outcome.runBudget.settledTokens).toBe(7);
    expect(Date.now()).toBeGreaterThan(value.physical[0].budget.deadlineMs);
    expect(value.effects).toEqual([]);
  });
  it.each(['source', 'caller-stop', 'cleanup'] as const)(
    'Claude %s after parsed terminal7 still refuses and retains the original reservation',
    async (scenario) => {
      const value = await fixture(scenario);
      const result = await value.execute();
      expect(result.status).not.toBe('completed');
      const { row, outcome } = originalRow(value, 7);
      expect(row.status).toBe(scenario === 'caller-stop' ? 'aborted' : 'unknown');
      expect(outcome.runBudget.settledTokens).toBeUndefined();
      expect(outcome.cliProviderCompletion).toBeUndefined();
      expect(value.trace.indexOf('sdk-usage:7')).toBeLessThan(
        value.trace.indexOf('sdk-query-close'),
      );
      expect(value.effects).toEqual([]);
      if (scenario === 'caller-stop') expect(value.caller.signal.aborted).toBe(true);
      if (scenario === 'source')
        expect(readFileSync(value.source, 'utf8')).toBe('changed-after-terminal');
      if (scenario === 'cleanup') expect(value.trace).not.toContain('claude-drain-return');
    },
  );
});
