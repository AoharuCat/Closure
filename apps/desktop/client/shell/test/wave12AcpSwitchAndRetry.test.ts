import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { methods, type SessionConfigOption } from '@agentclientprotocol/sdk';
import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import type {
  CliProviderAdapter,
  CliTurnCallbacks,
  CliTurnCompletion,
  CliTurnInput,
  PiNativeTurnEvent,
  PiNativeTurnInput,
  ResolvedModel,
} from '@closure/shared-contracts';
import { rmBestEffort } from './rmBestEffort';

vi.mock('../main/ipc/modelGatewayIpc', () => ({
  handleGenerateText: () => {
    throw new Error('unexpected HTTP dispatch');
  },
  handleGenerateTextStream: () => {
    throw new Error('unexpected HTTP dispatch');
  },
  resolveModel: () => {
    throw new Error('wave12 fixture must inject resolution');
  },
}));

import {
  AntigravityAcpClient,
  AntigravityAcpConnectionRouter,
} from '../main/runtime/cliBridge/antigravityAcpClient';
import {
  computeAcpSessionConfigSignature,
  createAntigravityAcpSessionPool,
} from '../main/runtime/cliBridge/antigravityAcpSessionPool';
import { registerCliProviderAdapter } from '../main/runtime/cliBridge/providerRegistry';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../main/runtime/piDurable/dialogueHost';
import {
  createGatewayModels,
  type GatewayDispatchFn,
} from '../main/runtime/piDurable/modelsGateway';
import { _setModelConfigDirForTest } from '../main/ipc/configIpc';
import { allowPath, revokePath } from '../main/core/pathGuard';
import { acpAgent, acpMemoryWire } from './antigravityAcpFixture';

const roots: string[] = [];
const hosts: ClosureDialogueHost[] = [];
const registrations: Array<() => void> = [];

afterEach(async () => {
  while (hosts.length) await hosts.pop()!.close();
  while (registrations.length) registrations.pop()!();
  while (roots.length) {
    const root = roots.pop()!;
    revokePath(root);
    rmBestEffort(root);
  }
  _setModelConfigDirForTest(null);
});

const signal = (ms = 5_000) => AbortSignal.timeout(ms);

async function pushConfigUpdate(
  wire: ReturnType<typeof acpMemoryWire>,
  sessionId: string,
  configOptions: SessionConfigOption[],
): Promise<void> {
  await wire.connection.client.notify(methods.client.session.update, {
    sessionId,
    update: { sessionUpdate: 'config_option_update', configOptions },
  });
}

function makeAgy1514Session(sessionId = 'acp-session-1') {
  return {
    sessionId,
    models: {
      currentModelId: 'gemini-4-neon-high',
      availableModels: [
        { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
        { modelId: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)' },
        { modelId: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)' },
        { modelId: 'gemini-4-hydrogen-xhigh', name: 'Gemini 4 Hydrogen (XHigh)' },
        { modelId: 'gemini-4-hydrogen-medium', name: 'Gemini 4 Hydrogen (Medium)' },
        { modelId: 'claude-opus-5-5-medium', name: 'Claude Opus 5.5 (Medium)' },
      ],
    },
    configOptions: [
      {
        id: 'model',
        name: 'Model',
        category: 'model' as const,
        type: 'select' as const,
        currentValue: 'gemini-4-neon',
        options: [
          { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
          { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
        ],
      },
      {
        id: 'thought_level',
        name: 'Thought Level',
        category: 'thought_level' as const,
        type: 'select' as const,
        currentValue: 'high',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
          { value: 'xhigh', name: 'XHigh' },
        ],
      },
    ],
  };
}

describe('Wave 12 Track 1: ACP two-step model switch delayed echo race', () => {
  it.each([
    ['gemini-4-hydrogen-xhigh', 'gemini-4-hydrogen', 'xhigh'],
    ['gemini-4-hydrogen-medium', 'gemini-4-hydrogen', 'medium'],
    ['claude-opus-5-5-medium', 'claude-opus-5-5', 'medium'],
  ] as const)(
    'succeeds switching from neon/high default to %s when Step 1 delayed echo arrives during Step 2',
    async (targetModelId, expectedFamily, expectedEffort) => {
      const session = makeAgy1514Session('router-session-1');
      let currentOptions = session.configOptions.map((opt) => ({ ...opt }));
      let delayedStep1Echo: SessionConfigOption[] | undefined;
      const calls: Array<{ configId: string; value: string }> = [];

      const app = acpAgent(async () => ({ stopReason: 'end_turn' }), {
        initialize: () => ({
          protocolVersion: 1,
          agentInfo: { name: 'Antigravity ACP Server', version: '1.5.14' },
        }),
        newSession: () => session,
      }).onRequest(methods.agent.session.setConfigOption, async ({ params }) => {
        calls.push({ configId: params.configId, value: String(params.value) });
        if (params.configId === 'model') {
          currentOptions = currentOptions.map((opt) =>
            opt.id === 'model' ? { ...opt, currentValue: String(params.value) } : opt,
          );
          delayedStep1Echo = currentOptions.map((opt) => ({ ...opt }));
          return { configOptions: delayedStep1Echo };
        }
        // Simulate real agy 1.5.14 timing: Step 1 notification arrives while Step 2 RPC is in flight.
        await pushConfigUpdate(wire, session.sessionId, delayedStep1Echo!);
        currentOptions = currentOptions.map((opt) =>
          opt.id === params.configId ? { ...opt, currentValue: String(params.value) } : opt,
        );
        return { configOptions: currentOptions };
      });

      const wire = acpMemoryWire(app);
      const router = new AntigravityAcpConnectionRouter(wire.streams);
      try {
        await router.initialize(signal());
        const handle = await router.openSession(
          { request: { cwd: process.cwd(), mcpServers: [] }, onUpdate: () => {} },
          signal(),
        );
        const selected = await handle.selectModel(targetModelId, signal());
        expect(selected).toEqual({ selectedModelId: targetModelId });
        expect(selected.reportedModelId).toBeUndefined();
        expect(calls).toEqual([
          { configId: 'model', value: expectedFamily },
          { configId: 'thought_level', value: expectedEffort },
        ]);
      } finally {
        router.close();
        wire.connection.close();
      }
    },
  );

  it('rejects genuine mid-flight model tampering during Step 2 (direct change and A->B->A drift)', async () => {
    for (const driftMode of ['direct-override', 'aba-revert'] as const) {
      const session = makeAgy1514Session(`tamper-${driftMode}`);
      let currentOptions = session.configOptions.map((opt) => ({ ...opt }));
      const app = acpAgent(async () => ({ stopReason: 'end_turn' }), {
        initialize: () => ({
          protocolVersion: 1,
          agentInfo: { name: 'Antigravity ACP Server', version: '1.5.14' },
        }),
        newSession: () => session,
      }).onRequest(methods.agent.session.setConfigOption, async ({ params }) => {
        if (params.configId === 'model') {
          currentOptions = currentOptions.map((opt) =>
            opt.id === 'model' ? { ...opt, currentValue: String(params.value) } : opt,
          );
          return { configOptions: currentOptions };
        }
        await pushConfigUpdate(
          wire,
          session.sessionId,
          currentOptions.map((opt) =>
            opt.id === 'model' ? { ...opt, currentValue: 'claude-opus-5-5' } : opt,
          ),
        );
        if (driftMode === 'aba-revert') {
          await pushConfigUpdate(wire, session.sessionId, currentOptions);
        }
        currentOptions = currentOptions.map((opt) =>
          opt.id === 'thought_level' ? { ...opt, currentValue: String(params.value) } : opt,
        );
        return { configOptions: currentOptions };
      });

      const wire = acpMemoryWire(app);
      const client = new AntigravityAcpClient(wire.streams, () => {});
      try {
        await client.initialize(signal());
        await client.newSession({ cwd: process.cwd(), mcpServers: [] }, signal());
        await expect(client.selectModel('gemini-4-hydrogen-xhigh', signal())).rejects.toThrow(
          'cli-acp-model-selection-mismatch',
        );
      } finally {
        client.close();
        wire.connection.close();
      }
    }
  });
});

interface CliTestFixtureOptions {
  readonly run: (input: CliTurnInput, callbacks: CliTurnCallbacks) => Promise<CliTurnCompletion>;
  readonly httpDispatch?: GatewayDispatchFn;
}

async function createCliDialogueFixture(opts: CliTestFixtureOptions) {
  const projectPath = mkdtempSync(join(tmpdir(), 'closure-wave12-retry-'));
  allowPath(projectPath);
  roots.push(projectPath);
  _setModelConfigDirForTest(join(projectPath, 'isolated-model-config'));

  const physicalInputs: CliTurnInput[] = [];
  const adapter: CliProviderAdapter = {
    protocol: 'antigravity-cli',
    capabilities: {
      text: true,
      closureTools: true,
      streaming: true,
      structuredOutput: false,
      vision: false,
      toolIsolation: 'verified',
      dynamicTools: 'live',
      roundLimit: 'provider',
      usage: 'turn',
      exactResume: false,
    },
    discover: async () => ({
      protocol: 'antigravity-cli',
      status: 'ready',
      checkedAt: Date.now(),
      models: [],
    }),
    runTurn: vi.fn(async (input, callbacks) => {
      physicalInputs.push(input);
      const result = await opts.run(input, callbacks);
      return {
        ...result,
        ...(result.usage?.totalTokens === undefined || result.usageComplete !== undefined
          ? {}
          : { usageComplete: true }),
      };
    }),
    cancel: vi.fn(),
  };
  registrations.push(registerCliProviderAdapter(adapter));

  const gateway = createGatewayModels({
    gatewayDispatch:
      opts.httpDispatch ??
      (async () => {
        throw new Error('unexpected HTTP dispatch');
      }),
  });

  const resolvedByKey = new Map<string, ResolvedModel>([
    ['key-acp', { protocol: 'antigravity-cli', cliExecutable: 'fixture-agy' } as ResolvedModel],
    [
      'key-http',
      {
        protocol: 'openai-compatible',
        apiKey: 'test',
        baseUrl: 'https://example.invalid',
      } as ResolvedModel,
    ],
  ]);

  const host = await openClosureDialogueHost({
    projectPath,
    qualifyExternalTurn: () => undefined,
    resolveExternalTurnMode: (_model, hasTools, requested) =>
      !hasTools || requested === 'text-only' ? 'text-only' : 'closure-tools',
    gateway,
    resolveExternalModel: (ref) => {
      const base = resolvedByKey.get(ref.keyId);
      if (!base) throw new Error(`unknown key ${ref.keyId}`);
      return { ...base, ...ref };
    },
  });
  hosts.push(host);

  const queryDb = <T>(fn: (db: Database.Database) => T): T => {
    const db = new Database(
      join(projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'),
      { readonly: true },
    );
    try {
      return fn(db);
    } finally {
      db.close();
    }
  };

  const makeInput = (
    overrides: Partial<PiNativeTurnInput> & { requestId: string; userContent: string },
  ): PiNativeTurnInput => ({
    projectPath,
    sessionId: 'wave12-session',
    externalMode: 'text-only',
    modelRef: { keyId: 'key-acp', modelId: 'gemini-4-hydrogen-high' },
    permissionMode: 'discussion',
    maxRounds: 5,
    tools: [],
    abort: new AbortController().signal,
    onEvent: (_event: PiNativeTurnEvent) => {},
    ...overrides,
  });

  return { projectPath, host, adapter, physicalInputs, queryDb, makeInput };
}

describe('Wave 12 Track 1: Zero-output failed retry does not stack consecutive pi.user entries', () => {
  it('omits prior zero-output unanswered pi.user entries on retry while preserving immutable SQLite audit trail and ACP session-pool prefix', async () => {
    const fx = await createCliDialogueFixture({
      run: async (input) => {
        if (input.modelId === 'gemini-4-hydrogen-xhigh') {
          throw new Error('cli-acp-model-selection-mismatch');
        }
        const lastUser = [...input.messages].reverse().find((m) => m.role === 'user');
        return { text: `reply:${String(lastUser?.content ?? '')}`, usage: { totalTokens: 42 } };
      },
    });

    // T1 & T2 succeed on hydrogen-high.
    const t1 = await fx.host.ports.runNativeTurn(
      fx.makeInput({ requestId: 'req-t1', userContent: '第一轮设定' }),
      async () => ({ output: 'unused' }),
    );
    expect(t1).toMatchObject({ status: 'completed' });

    const t2 = await fx.host.ports.runNativeTurn(
      fx.makeInput({ requestId: 'req-t2', userContent: '第二轮补充' }),
      async () => ({ output: 'unused' }),
    );
    expect(t2).toMatchObject({ status: 'completed' });

    // Capture the warm-session committed prefix after T2 (4 messages: T1 user/assistant + T2 user/assistant).
    const t2Call = fx.physicalInputs[1]!;
    const committedAfterT2 = [
      ...t2Call.messages,
      { role: 'assistant' as const, content: 'reply:第二轮补充' },
    ];
    expect(committedAfterT2.map((m) => `${m.role}:${String(m.content)}`)).toEqual([
      'user:第一轮设定',
      'assistant:reply:第一轮设定',
      'user:第二轮补充',
      'assistant:reply:第二轮补充',
    ]);

    // T3-Fail1 & T3-Fail2 fail at model-selection on hydrogen-xhigh with zero assistant output.
    const fail1 = await fx.host.ports.runNativeTurn(
      fx.makeInput({
        requestId: 'req-t3-fail-1',
        userContent: '是',
        modelRef: { keyId: 'key-acp', modelId: 'gemini-4-hydrogen-xhigh' },
      }),
      async () => ({ output: 'unused' }),
    );
    expect(fail1).toEqual({ status: 'error', error: 'cli-acp-model-selection-mismatch' });

    const fail2 = await fx.host.ports.runNativeTurn(
      fx.makeInput({
        requestId: 'req-t3-fail-2',
        userContent: '是',
        modelRef: { keyId: 'key-acp', modelId: 'gemini-4-hydrogen-xhigh' },
      }),
      async () => ({ output: 'unused' }),
    );
    expect(fail2).toEqual({ status: 'error', error: 'cli-acp-model-selection-mismatch' });

    // T3-OK switches back to hydrogen-high and resends "是".
    const ok = await fx.host.ports.runNativeTurn(
      fx.makeInput({
        requestId: 'req-t3-ok',
        userContent: '是',
        modelRef: { keyId: 'key-acp', modelId: 'gemini-4-hydrogen-high' },
      }),
      async () => ({ output: 'unused' }),
    );
    expect(ok).toMatchObject({ status: 'completed' });

    // Verify the model on T3-OK received a single clean user("是") with zero stacked duplicates!
    const t3OkInput = fx.physicalInputs.at(-1)!;
    expect(t3OkInput.messages.map((m) => `${m.role}:${String(m.content)}`)).toEqual([
      'user:第一轮设定',
      'assistant:reply:第一轮设定',
      'user:第二轮补充',
      'assistant:reply:第二轮补充',
      'user:是',
    ]);

    // Verify AntigravityAcpSessionPool prefix matching stays intact for the T3-OK message sequence.
    const pool = createAntigravityAcpSessionPool();
    const fakeHandle = {
      sessionId: 'warm-s1',
      response: { sessionId: 'warm-s1' },
      signal: new AbortController().signal,
      closed: Promise.resolve(),
      slashCommands: new Set<string>(),
      rebindCallbacks: () => {},
      selectModel: async () => ({ selectedModelId: 'gemini-4-hydrogen-high' }),
      prompt: async () => ({ stopReason: 'end_turn' as const }),
      cancel: async () => {},
      retire: async () => {},
    };
    const sig = computeAcpSessionConfigSignature({
      modelId: 'gemini-4-hydrogen-high',
      system: t3OkInput.system,
      tools: [],
      mode: 'text-only',
      cwd: fx.projectPath,
    });
    const parked = await pool.park({
      projectPath: fx.projectPath,
      nativeReference: t2Call.nativeReference,
      configSignature: sig,
      committedMessages: committedAfterT2,
      handle: fakeHandle,
      expectedMcpServerName: null,
      bridgeId: 'b1',
      revokeBridgeSession: () => {},
    });
    expect(parked).toBe(true);
    const checkedOut = await pool.checkout({
      projectPath: fx.projectPath,
      nativeReference: t3OkInput.nativeReference,
      configSignature: sig,
      messages: t3OkInput.messages,
    });
    expect(checkedOut).not.toBeNull();
    expect(checkedOut!.prefixLength).toBe(4);
    expect(checkedOut!.suffixMessages.map((m) => `${m.role}:${String(m.content)}`)).toEqual([
      'user:是',
    ]);
    await pool.disposeAll();

    // Verify immutable audit trail: all 3 original pi.user("是") entries and both unanswered submissions remain intact in SQLite.
    const rawEntries = fx.queryDb((db) =>
      (
        db.prepare('SELECT id, record FROM entries ORDER BY id ASC').all() as Array<{
          id: number;
          record: string;
        }>
      ).map((row) => ({ id: row.id, ...JSON.parse(row.record) })),
    );
    const rawUserYes = rawEntries.filter(
      (e) => e.kind === 'pi.user' && e.model?.[0]?.content === '是',
    );
    expect(rawUserYes).toHaveLength(3);
    const omitEntries = rawEntries.filter((e) => e.kind === 'closure.aborted-input-omit');
    expect(omitEntries.length).toBeGreaterThanOrEqual(2);

    const rawSubs = fx.queryDb((db) =>
      (
        db.prepare('SELECT record FROM submissions ORDER BY id ASC').all() as Array<{
          record: string;
        }>
      ).map((row) => JSON.parse(row.record)),
    );
    const fail1Sub = rawSubs.find((s) => s.requestId === 'req-t3-fail-1');
    const fail2Sub = rawSubs.find((s) => s.requestId === 'req-t3-fail-2');
    expect(fail1Sub).toMatchObject({ type: 'input', status: 'unanswered' });
    expect(fail2Sub).toMatchObject({ type: 'input', status: 'unanswered' });
  });

  it('preserves prior pi.user and tool history when a failed turn already committed tool calls/results', async () => {
    let callCount = 0;
    const fx = await createCliDialogueFixture({
      run: async (_input, callbacks) => {
        callCount += 1;
        if (callCount === 1) {
          await callbacks.onAssistant({
            id: 'batch-1',
            boundary: 'assistant-round',
            text: 'checking note',
            toolCalls: [{ id: 'tc-1', name: 'read_note', arguments: {} }],
          });
          // Fail AFTER tool round committed.
          throw new Error('provider-dropped-after-tool');
        }
        return { text: 'recovered-after-tool', usage: { totalTokens: 20 } };
      },
    });

    const tools = [
      {
        id: 'read_note',
        description: 'Read note',
        parametersJson: { type: 'object', properties: {} },
      },
    ];
    const failedTurn = await fx.host.ports.runNativeTurn(
      fx.makeInput({
        requestId: 'req-tool-fail',
        userContent: '先查笔记再回答',
        externalMode: 'closure-tools',
        tools,
      }),
      async () => ({ output: 'NOTE_CONTENT_OK' }),
    );
    expect(failedTurn).toMatchObject({ status: 'error', error: 'provider-dropped-after-tool' });

    const nextTurn = await fx.host.ports.runNativeTurn(
      fx.makeInput({
        requestId: 'req-tool-next',
        userContent: '继续',
        externalMode: 'closure-tools',
        tools,
      }),
      async () => ({ output: 'unused' }),
    );
    expect(nextTurn).toMatchObject({ status: 'completed' });

    const secondInput = fx.physicalInputs[1]!;
    const roles = secondInput.messages.map((m) => m.role);
    // Must retain the original user request + assistant tool call + tool result + new user prompt!
    expect(roles).toEqual(['user', 'assistant', 'tool', 'user']);
    expect(secondInput.messages[0]?.content).toBe('先查笔记再回答');
    expect(secondInput.messages[3]?.content).toBe('继续');

    const omitEntries = fx.queryDb((db) =>
      db
        .prepare(
          "SELECT id FROM entries WHERE json_extract(record, '$.kind') = 'closure.aborted-input-omit'",
        )
        .all(),
    );
    expect(omitEntries).toHaveLength(0);
  });

  it('omits zero-output HTTP model_error unanswered pi.user entries on retry', async () => {
    let httpCalls = 0;
    const seenUserMessages: string[][] = [];
    const fx = await createCliDialogueFixture({
      run: async () => {
        throw new Error('CLI adapter should not be called');
      },
      httpDispatch: async (call) => {
        httpCalls += 1;
        seenUserMessages.push(
          call.payload.request.messages
            .filter((m) => m.role === 'user')
            .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))),
        );
        if (httpCalls === 2) {
          throw new Error('http-upstream-401-unauthorized');
        }
        return {
          model: 'gpt-test',
          text: `http-reply-${httpCalls}`,
          finishReason: 'stop',
          usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
        };
      },
    });

    const t1 = await fx.host.ports.runNativeTurn(
      fx.makeInput({
        requestId: 'http-t1',
        userContent: '首轮',
        externalMode: undefined,
        modelRef: { keyId: 'key-http', modelId: 'gpt-test' },
      }),
      async () => ({ output: 'unused' }),
    );
    expect(t1).toMatchObject({ status: 'completed' });

    const t2Fail = await fx.host.ports.runNativeTurn(
      fx.makeInput({
        requestId: 'http-t2-fail',
        userContent: '是',
        externalMode: undefined,
        modelRef: { keyId: 'key-http', modelId: 'gpt-test' },
      }),
      async () => ({ output: 'unused' }),
    );
    expect(t2Fail.status).toBe('error');

    const t2Retry = await fx.host.ports.runNativeTurn(
      fx.makeInput({
        requestId: 'http-t2-retry',
        userContent: '是',
        externalMode: undefined,
        modelRef: { keyId: 'key-http', modelId: 'gpt-test' },
      }),
      async () => ({ output: 'unused' }),
    );
    expect(t2Retry).toMatchObject({ status: 'completed' });

    // Third HTTP call must see ['首轮', '是'], NOT ['首轮', '是', '是']!
    expect(seenUserMessages[2]).toEqual(['首轮', '是']);
  });
});
