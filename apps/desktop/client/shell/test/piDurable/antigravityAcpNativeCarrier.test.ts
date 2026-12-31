import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { methods, type McpServerStdio } from '@agentclientprotocol/sdk';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import type { Message } from '@earendil-works/pi-ai';
import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import type {
  CliProviderAdapter,
  CliTurnInput,
  PiNativeToolCall,
  PiNativeTurnEvent,
  PiNativeTurnInput,
  ResolvedModel,
} from '@closure/shared-contracts';
const externalBoundaries = vi.hoisted(() => ({
  vectorOpen: vi.fn(() => {
    throw new Error('unexpected vector operation');
  }),
}));
// The only vector store entry is vectorIntegration.storeFor -> SqliteVecVectorStore.open.
// No vector owner/model is installed here. Retain real vectorIntegration and
// reject any accidental numeric I/O, including a failure caught by its caller.
vi.mock('@closure/storage-engine/db/sqliteVecVectorStore', () => ({
  SqliteVecVectorStore: { open: externalBoundaries.vectorOpen },
}));
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    handleGenerateText: () => {
      throw new Error('ACP native fixture forbids HTTP dispatch');
    },
    handleGenerateTextStream: () => {
      throw new Error('ACP native fixture forbids HTTP dispatch');
    },
    resolveModel: () => {
      throw new Error('ACP native fixture injects model resolution');
    },
  })),
);
vi.mock('../../main/ipc/toolExecution', () => ({
  handleToolExecute: () => {
    throw new Error('ACP native fixture forbids the legacy executor');
  },
}));
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { registerCliProviderAdapter } from '@closure/pi-runtime-host/runtime/cliBridge/providerRegistry';
import type { NativeToolSourceFact } from '@closure/pi-runtime-host/runtime/cliBridge/nativeExternalTurn';
import { createAntigravityAcpTurn } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpTurn';
import { createAgyBridgeRegistry, type BridgeSessionRecord } from '../../main/ipc/agyBridge';
import { _setModelConfigDirForTest } from '@closure/shell-core/config/configPathsAndSecrets';
import { acpAgent, acpMemoryWire, deferred } from '../antigravityAcpFixture';
import { INSTALLED_ELECTRON_RUNTIME } from '../helpers/installedElectronRuntime';
import { rmBestEffort } from './piDurableFixture';

const tool = {
  id: 'acp_synthetic_append',
  description: 'Append one marker in the isolated synthetic project',
  parametersJson: {
    type: 'object',
    properties: { marker: { type: 'string' } },
    required: ['marker'],
    additionalProperties: false,
  },
};
const marker = 'ACP_NATIVE_EFFECT\n';
const output = 'EXACT_NATIVE_COMMITTED_RECEIPT';
const beforeText = '读取并记录合成标记。';
const finalText = '原生工具结果已收到。';
type Attempt = {
  attempt_id: string;
  conversation_id: string;
  task_id: string;
  status: string;
  usage_json: string | null;
  outcome_json: string;
};
type Entry = { id: number; byTaskId?: number; model?: Message[] };
type Task = {
  id: number;
  owner?: number;
  kind: string;
  input: { assistant?: number };
  state: { status: string; outcome?: unknown };
};

const fixtures: NativeAcpFixture[] = [];

/** Only the ACP peer/qualification is synthetic; callbacks, ToolApi and storage are real. */
class NativeAcpFixture {
  readonly root = mkdtempSync(join(tmpdir(), 'closure-acp-native-'));
  readonly effectPath = join(this.root, 'synthetic-effect.txt');
  readonly controller = new AbortController();
  readonly registry = createAgyBridgeRegistry({ warn: () => {} });
  readonly physical: CliTurnInput[] = [];
  readonly calls: PiNativeToolCall[] = [];
  readonly sources: NativeToolSourceFact[] = [];
  readonly events: PiNativeTurnEvent[] = [];
  readonly trace: string[] = [];
  readonly beforeCommit = deferred<void>();
  readonly allowCommit = deferred<void>();
  readonly atAdmission = deferred<void>();
  readonly allowAdmission = deferred<void>();
  readonly admitted = deferred<void>();
  readonly dispatchFinished = deferred<void>();
  readonly agentFinished = deferred<void>();
  readonly resources: Array<() => Promise<void>> = [];
  readonly mcpClosers: Array<() => Promise<void>> = [];
  readonly restores: Array<() => void> = [];
  readonly sessionId = 'synthetic-acp-native-session';
  readonly requestId = 'turn:synthetic-acp-native:author-1';
  host?: ClosureDialogueHost;
  unregister?: () => void;
  running?: ReturnType<ClosureDialogueHost['ports']['runNativeTurn']>;
  mcpReply?: Awaited<ReturnType<Client['callTool']>>;
  mcpFailure?: unknown;
  bridgeRecord?: BridgeSessionRecord;

  query<T>(read: (db: Database.Database) => T): T {
    const db = new Database(
      join(this.root, WORKSPACE_DIRECTORY_NAME, 'runtime/pi-durable.sqlite'),
      { readonly: true },
    );
    try {
      return read(db);
    } finally {
      db.close();
    }
  }
  attempts(): Attempt[] {
    return this.query(
      (db) =>
        db
          .prepare(
            'SELECT attempt_id,conversation_id,task_id,status,usage_json,outcome_json FROM closure_pi_attempts ORDER BY rowid',
          )
          .all() as Attempt[],
    );
  }
  entries(): Entry[] {
    return this.query((db) =>
      (db.prepare('SELECT record FROM entries ORDER BY id').all() as { record: string }[]).map(
        (row) => JSON.parse(row.record) as Entry,
      ),
    );
  }
  tasks(): Task[] {
    return this.query((db) =>
      (db.prepare('SELECT record FROM tasks ORDER BY id').all() as { record: string }[]).map(
        (row) => JSON.parse(row.record) as Task,
      ),
    );
  }
  toolResults() {
    return this.entries().flatMap((entry) =>
      (entry.model ?? []).flatMap((message) =>
        message.role === 'toolResult' ? [{ entry, message }] : [],
      ),
    );
  }

  async open(): Promise<void> {
    expect(process.versions.electron).toBe(INSTALLED_ELECTRON_RUNTIME.electron);
    expect(process.versions.modules).toBe(INSTALLED_ELECTRON_RUNTIME.modules);
    _setModelConfigDirForTest(join(this.root, 'isolated-model-config'));
    // Test injection follows nativeCliCarrier.test.ts. These capabilities and
    // bypassed qualification do NOT qualify installed agy, authentication or tools.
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
      runTurn: async (input, callbacks) => {
        this.physical.push(input);
        expect(this.attempts()).toMatchObject([
          {
            attempt_id: input.nativeReference.attemptId,
            task_id: input.nativeReference.taskId,
            conversation_id: input.nativeReference.conversationId,
            status: 'dispatching',
          },
        ]);
        const bridgeId = input.sessionId;
        const face = [
          { name: tool.id, description: tool.description, inputSchema: tool.parametersJson },
        ];
        this.registry.openSession({
          sessionId: bridgeId,
          projectDir: this.root,
          permissionMode: 'auto',
          face,
        });
        const record = this.registry.getSession(bridgeId)!;
        this.bridgeRecord = record;
        const toolsPath = join(this.root, 'tools.json');
        writeFileSync(toolsPath, JSON.stringify(face));
        const server: McpServerStdio = {
          name: 'novel-writing',
          command: process.execPath,
          args: [
            resolve(
              dirname(fileURLToPath(import.meta.url)),
              '../../resources/agy-bridge/mcpServer.mjs',
            ),
          ],
          env: Object.entries({
            CLOSURE_BRIDGE_PIPE: record.pipeName,
            CLOSURE_BRIDGE_TOKEN: record.token,
            CLOSURE_BRIDGE_TOOLS_JSON: toolsPath,
            CLOSURE_BRIDGE_NATIVE_ONLY: '1',
            HOME: this.root,
            USERPROFILE: this.root,
            APPDATA: this.root,
            LOCALAPPDATA: this.root,
            TEMP: this.root,
            TMP: this.root,
            ELECTRON_RUN_AS_NODE: '1',
            ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
          }).map(([name, value]) => ({ name, value })),
        };
        let mcp!: Client;
        const app = acpAgent(
          async ({ params, client }) => {
            try {
              await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: beforeText },
                },
              });
              try {
                this.mcpReply = await mcp.callTool({ name: tool.id, arguments: { marker } });
              } catch (error) {
                this.mcpFailure = error;
              }
              this.trace.push('mcp-return');
              if (input.signal.aborted) return { stopReason: 'cancelled' };
              await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: finalText },
                },
              });
              return { stopReason: 'end_turn' };
            } finally {
              this.agentFinished.resolve();
            }
          },
          {
            newSession: async ({ params }) => {
              expect(params.mcpServers).toEqual([server]);
              const config = params.mcpServers[0] as McpServerStdio;
              mcp = new Client({ name: 'synthetic-native-acp-peer', version: '1.0.0' });
              const transport = new StdioClientTransport({
                command: config.command,
                args: config.args,
                env: Object.fromEntries(config.env.map((entry) => [entry.name, entry.value])),
                stderr: 'pipe',
              });
              const close = async () => {
                await mcp.close();
                await transport.close();
              };
              this.mcpClosers.push(close);
              this.resources.push(close);
              await mcp.connect(transport);
              return { sessionId: 'synthetic-session' };
            },
          },
        );
        const wire = acpMemoryWire(app);
        const turn = createAntigravityAcpTurn({
          streams: wire.streams,
          input,
          callbacks,
          // NativeExternalTurn performs actual source/commit/authority admission.
          // There is no real authentication lease in this protocol fixture.
          assertCurrent: async () => {
            input.signal.throwIfAborted();
          },
        });
        this.resources.push(async () => {
          turn.close();
          wire.connection.close();
        });
        record.nativeOnly = true;
        record.nativeDispatch = async (...args) => {
          try {
            return await turn.nativeDispatch(...args);
          } finally {
            this.dispatchFinished.resolve();
          }
        };
        try {
          return await turn.run([server]);
        } finally {
          record.nativeDispatch = undefined;
        }
      },
      // Registry deliberately withholds rejected native replies until the owned
      // process terminates. Cancel the actual synthetic MCP resource process;
      // keeping that transport open would strand the peer's pending tools/call.
      cancel: async () => {
        await Promise.all(this.mcpClosers.map((close) => close()));
      },
    };
    this.unregister = registerCliProviderAdapter(adapter);
    const gateway = createGatewayModels({
      gatewayDispatch: async () => {
        throw new Error('ACP fixture must stay on native external transport');
      },
    });
    const bind = gateway.bindExternalTurn!;
    gateway.bindExternalTurn = (conversationId, owner) => {
      const consent = owner.assertToolConsent.bind(owner);
      owner.assertToolConsent = async (...args) => {
        await consent(...args);
        expect(args[2]).toBeDefined();
        this.sources.push(structuredClone(args[2]!));
      };
      const accept = owner.acceptToolResult.bind(owner);
      owner.acceptToolResult = async (...args) => {
        await accept(...args);
        this.trace.push('tool-return-before-native-commit');
        this.beforeCommit.resolve();
        await this.allowCommit.promise;
      };
      const stream = owner.stream.bind(owner);
      let installed = false;
      owner.stream = (...args) => {
        if (!installed) {
          installed = true;
          const services = args[4],
            continuation = services.assertExternalContinuation;
          services.assertExternalContinuation = async (...parameters) => {
            this.trace.push('native-successor-before-admission');
            this.atAdmission.resolve();
            await this.allowAdmission.promise;
            await continuation.apply(services, parameters);
            this.trace.push('native-successor-admitted');
            this.admitted.resolve();
          };
          this.restores.push(() => {
            services.assertExternalContinuation = continuation;
          });
        }
        return stream(...args);
      };
      return bind(conversationId, owner);
    };
    this.host = await openClosureDialogueHost({
      projectPath: this.root,
      gateway,
      qualifyExternalTurn: () => undefined,
      resolveExternalTurnMode: (_ref, hasTools) => (hasTools ? 'closure-tools' : 'text-only'),
      runBudgetPlans: {
        resolve: (id) => (id === 'synthetic-acp-native-plan' ? { ceilingTokens: 1000 } : undefined),
      },
      resolveExternalModel: (ref) =>
        ({
          protocol: 'antigravity-cli',
          cliExecutable: 'synthetic-sdk-peer-not-an-installed-cli',
          ...ref,
        }) as ResolvedModel,
    });
  }

  run() {
    const input: PiNativeTurnInput = {
      projectPath: this.root,
      sessionId: this.sessionId,
      requestId: this.requestId,
      userContent: 'Append the synthetic marker once, then report the receipt.',
      externalMode: 'closure-tools',
      modelRef: { keyId: 'synthetic-acp-key', modelId: 'synthetic-acp-model' },
      permissionMode: 'suggest',
      maxRounds: 4,
      runPlan: { planId: 'synthetic-acp-native-plan' },
      tools: [tool],
      abort: this.controller.signal,
      onEvent: (event) => this.events.push(event),
    };
    this.running = this.host!.ports.runNativeTurn(input, async (call) => {
      this.calls.push(call);
      appendFileSync(this.effectPath, (call.args as { marker: string }).marker);
      this.trace.push('actual-file-effect');
      return { output, metadata: { syntheticReceipt: 'native-acp-1' } };
    });
    return this.running;
  }

  async until(point: Promise<void>): Promise<void> {
    await Promise.race([
      point,
      this.running!.then((result) => {
        throw new Error(`native ACP turn ended before gate: ${JSON.stringify(result)}`);
      }),
    ]);
  }

  async close(): Promise<void> {
    this.controller.abort();
    this.allowCommit.resolve();
    this.allowAdmission.resolve();
    try {
      await this.running;
    } finally {
      for (const close of this.resources.reverse()) await close();
      this.registry.disposeAll();
      await this.host?.close();
      for (const restore of this.restores) restore();
      this.unregister?.();
      _setModelConfigDirForTest(null);
      const canonical = realpathSync(this.root);
      expect(basename(canonical)).toMatch(/^closure-acp-native-/);
      expect(dirname(canonical).toLowerCase()).toBe(realpathSync(tmpdir()).toLowerCase());
      rmBestEffort(canonical);
      expect(existsSync(canonical)).toBe(false);
    }
  }
}

afterEach(async () => {
  try {
    while (fixtures.length) await fixtures.pop()!.close();
  } finally {
    expect(externalBoundaries.vectorOpen).not.toHaveBeenCalled();
  }
});
async function fixture() {
  const value = new NativeAcpFixture();
  fixtures.push(value);
  await value.open();
  return value;
}

describe('official ACP protocol through the actual native Pi/SQLite host (synthetic qualification only)', () => {
  it('withholds the exact MCP result until native ToolApi commit and real successor admission', async () => {
    const fx = await fixture();
    const running = fx.run();
    await fx.until(fx.beforeCommit.promise);
    expect(readFileSync(fx.effectPath, 'utf8')).toBe(marker);
    expect(fx.calls).toHaveLength(1);
    expect(fx.sources).toHaveLength(1);
    expect(fx.toolResults()).toEqual([]);
    expect(fx.mcpReply).toBeUndefined();
    expect(fx.bridgeRecord!.callRecords).toHaveLength(0);
    expect(fx.trace).not.toContain('native-successor-before-admission');
    fx.allowCommit.resolve();
    await fx.until(fx.atAdmission.promise);
    const results = fx.toolResults();
    expect(results).toHaveLength(1);
    expect(results[0].message).toMatchObject({
      toolCallId: fx.calls[0].callId,
      toolName: tool.id,
      content: [{ type: 'text', text: output }],
      details: { syntheticReceipt: 'native-acp-1' },
    });
    expect(fx.mcpReply).toBeUndefined();
    expect(fx.trace).not.toContain('native-successor-admitted');
    expect(fx.bridgeRecord!.callRecords).toHaveLength(0);
    const fact = fx.sources[0],
      physical = fx.physical[0];
    expect(fx.physical).toHaveLength(1);
    expect(physical.nativeReference).toMatchObject({
      originalRequestId: fx.requestId,
      taskId: fact.generationTaskId,
    });
    const assistant = fx.entries().find((entry) => String(entry.id) === fact.assistantEntryId)!;
    const task = fx.tasks().find((task) => String(task.id) === fact.toolTaskId)!;
    expect(fx.calls[0]).toMatchObject({
      sourceMessageId: `pi@${assistant.id}`,
      callIndex: 0,
      args: { marker },
    });
    expect(task).toMatchObject({
      owner: Number(fact.generationTaskId),
      input: { assistant: assistant.id },
      state: { status: 'terminal' },
    });
    expect(String(assistant.byTaskId)).toBe(fact.generationTaskId);
    expect(String(results[0].entry.byTaskId)).toBe(fact.toolTaskId);
    expect(assistant.model).toMatchObject([
      {
        role: 'assistant',
        content: [
          { type: 'text', text: beforeText },
          { type: 'toolCall', id: fx.calls[0].callId, name: tool.id, arguments: { marker } },
        ],
      },
    ]);
    expect(assistant.model![0]).toMatchObject({
      diagnostics: expect.arrayContaining([
        expect.objectContaining({
          details: expect.objectContaining({
            invocationAttemptId: physical.nativeReference.attemptId,
          }),
        }),
      ]),
    });
    expect(fx.attempts()).toMatchObject([
      {
        attempt_id: physical.nativeReference.attemptId,
        task_id: fact.generationTaskId,
        status: 'dispatching',
      },
    ]);
    fx.allowAdmission.resolve();
    await fx.until(fx.admitted.promise);
    const outcome = await running;
    expect(outcome, JSON.stringify(outcome)).toMatchObject({ status: 'completed' });
    await fx.agentFinished.promise;
    expect(fx.mcpFailure).toBeUndefined();
    expect(fx.mcpReply).toMatchObject({ content: [{ type: 'text', text: output }] });
    expect(fx.bridgeRecord!.callRecords).toMatchObject([
      { toolId: tool.id, arguments: { marker }, ok: true, output },
    ]);
    expect(fx.trace.indexOf('native-successor-admitted')).toBeLessThan(
      fx.trace.indexOf('mcp-return'),
    );
    expect(readFileSync(fx.effectPath, 'utf8')).toBe(marker);
    expect(fx.calls).toHaveLength(1);
    const rows = fx.attempts();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      attempt_id: physical.nativeReference.attemptId,
      status: 'unknown',
      usage_json: null,
    });
    const accounting = JSON.parse(rows[0].outcome_json);
    expect(accounting).toMatchObject({
      cliUsageComplete: false,
      runBudget: { ceilingTokens: 1000 },
      cliProviderCompletion: {
        attemptId: physical.nativeReference.attemptId,
        taskId: fact.generationTaskId,
        conversationId: physical.nativeReference.conversationId,
        originalRequestId: fx.requestId,
        textSha256: createHash('sha256').update(finalText, 'utf8').digest('hex'),
      },
    });
    expect(accounting.runBudget.reservedTokens).toBeGreaterThan(0);
    expect(accounting.runBudget.settledTokens).toBeUndefined();
    expect(
      fx
        .entries()
        .flatMap((entry) => entry.model ?? [])
        .filter((message) => message.role === 'assistant')
        .at(-1),
    ).toMatchObject({ role: 'assistant', content: [{ type: 'text', text: finalText }] });
    const history = await fx.host!.ports.readNativeSessionHistory!({
      projectPath: fx.root,
      sessionId: fx.sessionId,
      limit: 100,
    });
    expect(history.status).toBe('ok');
    expect(JSON.stringify(history)).toContain(output);
    expect(JSON.stringify(history)).toContain(finalText);
    expect(fx.events.find((event) => event.kind === 'tool')).toMatchObject({
      callId: fx.calls[0].callId,
      output,
    });
  });

  it('stops while MCP awaits the actual tool return and withholds its late result without repeating the effect', async () => {
    const fx = await fixture();
    const running = fx.run();
    await fx.until(fx.beforeCommit.promise);
    expect(readFileSync(fx.effectPath, 'utf8')).toBe(marker);
    expect(fx.toolResults()).toEqual([]);
    fx.controller.abort(
      new DOMException('Synthetic author Stop during native tool wait', 'AbortError'),
    );
    await fx.dispatchFinished.promise;
    fx.allowCommit.resolve();
    fx.allowAdmission.resolve();
    expect(await running).toEqual({ status: 'aborted' });
    await fx.agentFinished.promise;
    expect(fx.mcpReply).not.toMatchObject({ content: [{ type: 'text', text: output }] });
    expect(fx.bridgeRecord!.callRecords).toHaveLength(0);
    expect(fx.trace).not.toContain('native-successor-admitted');
    expect(fx.calls).toHaveLength(1);
    expect(fx.physical).toHaveLength(1);
    expect(readFileSync(fx.effectPath, 'utf8')).toBe(marker);
    const rows = fx.attempts();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      attempt_id: fx.physical[0].nativeReference.attemptId,
      status: 'aborted',
      usage_json: null,
    });
    const outcome = JSON.parse(rows[0].outcome_json);
    expect(outcome.cliUsageComplete).toBe(false);
    expect(outcome.cliProviderCompletion).toBeUndefined();
    expect(outcome.runBudget.reservedTokens).toBeGreaterThan(0);
    expect(outcome.runBudget.settledTokens).toBeUndefined();
    expect(
      fx
        .toolResults()
        .some(({ message }) =>
          message.content.some((part) => part.type === 'text' && part.text === output),
        ),
    ).toBe(false);
    expect(
      fx.tasks().find((task) => String(task.id) === fx.sources[0].toolTaskId)?.state,
    ).toMatchObject({ status: 'terminal', outcome: { status: 'aborted' } });
    expect(JSON.stringify(fx.entries())).not.toContain(finalText);
  });
});
