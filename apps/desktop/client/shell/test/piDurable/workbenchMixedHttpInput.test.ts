// Actual TEST loopback HTTP, default gateway/driver, native SQLite and readonly filesystem tool.
// Config/identity/logging/Electron are fixture seams. No dispatch/provider factory override.
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import type {
  ModelConfig,
  WorkbenchMessageInput,
  PiNativeTurnInput,
} from '@closure/shared-contracts';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
const fixture = vi.hoisted(() => ({ config: undefined as ModelConfig | undefined }));
vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => fixture.config,
}));
vi.mock('../../main/ipc/clientIdentity', () => ({
  computeClientUserAgent: () => 'owned-TEST-mixed-http/1',
}));
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() }),
}));
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { resolveModel } from '../../main/ipc/modelGatewayIpc';
import { PiGatewayServices } from '@closure/pi-runtime-host/runtime/piDurable/gatewayServices';
import {
  assertWorkbenchExternalSuccessor,
  readWorkbenchExternalSuccessorWindow,
} from '@closure/pi-runtime-host/runtime/piDurable/workbenchExternalSuccessor';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import type { NativeSupplementBoundary } from '@closure/pi-runtime-host/runtime/cliBridge/nativeExternalTurn';
import type { Message } from '@earendil-works/pi-ai';
const hosts: ClosureDialogueHost[] = [],
  servers: Server[] = [],
  cleanup: Array<() => void> = [];
const handlerFailures: Array<{ failure: Promise<never>; errors: unknown[] }> = [];
const expectedHandlerErrors = new Set<unknown>();
function ownedServer(
  handler: (request: IncomingMessage, response: ServerResponse) => Promise<void>,
): Server {
  let reject!: (error: unknown) => void;
  const errors: unknown[] = [];
  const failure = new Promise<never>((_resolve, fail) => {
    reject = fail;
  });
  void failure.catch(() => undefined);
  handlerFailures.push({ failure, errors });
  return createServer((request, response) => {
    void handler(request, response).catch((error) => {
      errors.push(error);
      try {
        if (!response.headersSent) response.writeHead(500, { 'content-type': 'text/plain' });
        response.end('TEST handler failure');
      } catch (closeError) {
        errors.push(closeError);
      }
      reject(error);
    });
  });
}
function guarded<T>(work: Promise<T>): Promise<T> {
  return Promise.race([work, ...handlerFailures.map((item) => item.failure)]);
}
async function normalCloses(
  steps: Array<() => void | Promise<void>>,
  restore: () => void,
): Promise<void> {
  const failures: unknown[] = [];
  try {
    for (const step of steps) {
      try {
        await step();
      } catch (error) {
        failures.push(error);
      }
    }
  } finally {
    try {
      restore();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length) throw new AggregateError(failures, 'TEST normal resource close failures');
}
afterEach(async () => {
  const steps: Array<() => void | Promise<void>> = [
    ...cleanup.splice(0),
    ...hosts.splice(0).map((host) => () => host.close()),
    ...servers
      .splice(0)
      .map(
        (server) => () =>
          new Promise<void>((resolve, reject) =>
            server.close((error) => (error ? reject(error) : resolve())),
          ),
      ),
  ];
  steps.push(() => {
    const errors = handlerFailures
      .flatMap((item) => item.errors)
      .filter((error) => !expectedHandlerErrors.has(error));
    if (errors.length) throw new AggregateError(errors, 'TEST HTTP handler failures');
  });
  try {
    await normalCloses(steps, () => {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    });
  } catch (error) {
    const evidence = process.env.MIXED_HTTP_EVIDENCE;
    if (evidence) {
      const failures = error instanceof AggregateError ? error.errors : [error];
      try {
        mkdirSync(evidence, { recursive: true });
        writeFileSync(
          path.join(
            evidence,
            `close-failure-${expect.getState().currentTestName?.replace(/[^a-zA-Z0-9-]/g, '_')}.json`,
          ),
          JSON.stringify(
            {
              scope:
                'Actual fixture close failure; every normal close attempted; fetch restoration attempted in finally',
              failures: failures.map((value) => String(value)),
              steps: steps.length,
            },
            null,
            2,
          ),
        );
      } catch (recordError) {
        throw new AggregateError(
          [error, recordError],
          'TEST close and evidence recording failures',
          { cause: recordError },
        );
      }
    }
    throw error;
  } finally {
    handlerFailures.splice(0);
    expectedHandlerErrors.clear();
  }
});

it.each([130, 256, 257])(
  'native validator retains 128 paired tools in the existing %i-entry workbench window',
  (total) => {
    // Bounded native SQLite validator fixture, not 128 executed tools or HTTP calls.
    const db = new Database(':memory:');
    try {
      db.exec(
        'CREATE TABLE entries(id INTEGER PRIMARY KEY,conversation_id INTEGER,record TEXT); CREATE TABLE tasks(id INTEGER PRIMARY KEY,record TEXT); CREATE TABLE submissions(id INTEGER PRIMARY KEY,conversation_id INTEGER,request_id TEXT,record TEXT); CREATE TABLE closure_pi_attempts(attempt_id TEXT,conversation_id TEXT,task_id TEXT,outcome_json TEXT)',
      );
      const add = (table: 'entries' | 'tasks', id: number, record: unknown) =>
        table === 'entries'
          ? db.prepare('INSERT INTO entries VALUES(?,1,?)').run(id, JSON.stringify(record))
          : db.prepare('INSERT INTO tasks VALUES(?,?)').run(id, JSON.stringify(record));
      const carrier = {
        conversationId: '1',
        task: '1',
        phase: 'generation' as const,
        attempt: 1,
        cutoff: '9',
        model: { provider: ref.keyId, modelId: ref.modelId },
      };
      const target = { protocol: 'openai-compatible' as const, modelRef: ref, fallbackIndex: 0 };
      const assistant = {
        role: 'assistant',
        content: Array.from({ length: 128 }, (_, i) => ({
          type: 'toolCall',
          id: `tool-${i}`,
          name: spec.id,
          arguments: {},
        })),
        timestamp: 1,
      } as NativeSupplementBoundary['assistant'];
      const boundary: NativeSupplementBoundary = {
        carrier,
        originalCarrier: carrier,
        attemptId: 'TEST-window-attempt',
        target,
        assistant,
        pendingTools: true,
      };
      add('tasks', 1, {
        id: 1,
        kind: 'pi.generation',
        conversationId: 1,
        abortRequested: false,
        state: { status: 'terminal', outcome: { status: 'completed', result: { entryId: 10 } } },
      });
      add('entries', 10, {
        id: 10,
        conversationId: 1,
        kind: 'pi.assistant',
        byTaskId: 1,
        model: [assistant],
      });
      add('entries', 11, {
        id: 11,
        conversationId: 1,
        kind: 'closure.workbench-input-accepted',
        data: { id: 'window-input' },
      });
      const messages: Message[] = [assistant];
      for (let i = 0; i < 128; i++) {
        const id = 12 + i,
          taskId = 1000 + i;
        const result: Message = {
          role: 'toolResult',
          toolCallId: `tool-${i}`,
          toolName: spec.id,
          content: [{ type: 'text', text: `TEST bounded native result ${i}` }],
          isError: false,
          timestamp: 2,
        };
        add('tasks', taskId, {
          id: taskId,
          conversationId: 1,
          kind: 'pi.tool',
          owner: 1,
          abortRequested: false,
          input: { callId: `tool-${i}`, assistant: 10 },
          state: { status: 'terminal', outcome: { status: 'completed', result: { entryId: id } } },
        });
        add('entries', id, {
          id,
          conversationId: 1,
          kind: 'pi.tool-result',
          byTaskId: taskId,
          model: [result],
        });
        messages.push(result);
      }
      const projectPath = path.join(tmpdir(), 'TEST-bounded-native-window');
      const input: WorkbenchMessageInput = {
        id: 'window-input',
        target: {
          operation: { projectPath, sessionId: 's', originalRequestId: 'window-original' },
          conversationId: '1',
          taskId: '1',
          attemptId: boundary.attemptId,
          inputRevision: 1,
        },
        text: 'TEST bounded supplement',
      };
      const user: Message = { role: 'user', content: input.text, timestamp: 3 };
      add('entries', 140, {
        id: 140,
        conversationId: 1,
        kind: 'closure.workbench-input',
        byTaskId: 1,
        data: input,
        model: [user],
      });
      messages.push(user);
      db.prepare('INSERT INTO submissions VALUES(1,1,?,?)').run(
        'workbench-input:window-input',
        JSON.stringify({ id: 1, conversationId: 1, type: 'input', status: 'placed', entry: 140 }),
      );
      for (let id = 141; id <= 10 + total; id++)
        add('entries', id, { id, conversationId: 1, kind: 'closure.workbench-admission' });
      const next = { ...carrier, task: '2', cutoff: String(10 + total) };
      add('tasks', 2, {
        id: 2,
        kind: 'pi.generation',
        conversationId: 1,
        abortRequested: false,
        state: {
          status: 'running',
          checkpoint: { phase: 'request', attempt: 1, cutoff: 10 + total },
        },
      });
      db.prepare('INSERT INTO closure_pi_attempts VALUES(?,?,?,?)').run(
        boundary.attemptId,
        '1',
        '1',
        JSON.stringify({ cliInvocation: { originalRequestId: 'window-original', target } }),
      );
      const tx = {
        getSync: (sql: string, ...params: unknown[]) => db.prepare(sql).get(...params),
        allSync: (sql: string, ...params: unknown[]) => db.prepare(sql).all(...params),
      } as unknown as BetterSqliteTransactionContext;
      const validate = () => {
        expect(readWorkbenchExternalSuccessorWindow(tx, '1', 10, 10 + total)).toHaveLength(total);
        assertWorkbenchExternalSuccessor(tx, {
          boundary,
          carrier: next,
          messages,
          live: { taskId: 2, inputs: [1] },
          projectPath,
          originalRequestId: 'window-original',
        });
      };
      if (total === 257) expect(validate).toThrow('workbench-external-successor-bounded-window');
      else validate();
      const legacy = db
        .prepare(
          'SELECT id,record FROM entries WHERE conversation_id=1 AND id>10 ORDER BY id LIMIT 129',
        )
        .all() as Array<{ id: number }>;
      expect(legacy).toHaveLength(129);
      expect(legacy.some((row) => row.id === 140)).toBe(false);
      const evidence = process.env.MIXED_HTTP_EVIDENCE;
      if (evidence) {
        mkdirSync(evidence, { recursive: true });
        writeFileSync(
          path.join(evidence, `bounded-window-${total}.json`),
          JSON.stringify(
            {
              scope:
                'Bounded native SQLite validator fixture only; no physical HTTP or tool executions',
              calls: 128,
              window: total,
              accepted: total <= 256,
              exhaustion: total > 256,
              former129RowScanMissesPlacedInput: true,
              entries: db.prepare('SELECT * FROM entries ORDER BY id').all(),
              tasks: db.prepare('SELECT * FROM tasks ORDER BY id').all(),
            },
            null,
            2,
          ),
        );
      }
    } finally {
      db.close();
    }
  },
);

it('TEST HTTP handler failures end a normal error response and reject pending waits promptly', async () => {
  const expected = new Error('TEST controlled request parser failure');
  expectedHandlerErrors.add(expected);
  const server = ownedServer(async () => {
    throw expected;
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('TEST missing server address');
  const waiting = guarded(new Promise<void>(() => undefined)).catch((error) => error);
  const response = await fetch(`http://127.0.0.1:${address.port}/TEST-handler-error`);
  expect(response.status).toBe(500);
  expect(await response.text()).toBe('TEST handler failure');
  expect(await waiting).toBe(expected);
  const evidence = process.env.MIXED_HTTP_EVIDENCE;
  if (evidence) {
    mkdirSync(evidence, { recursive: true });
    writeFileSync(
      path.join(evidence, 'handler-error-control.json'),
      JSON.stringify(
        {
          scope:
            'Actual owned TEST HTTP handler error with ordinary response.end; pending wait rejected with original error',
          status: response.status,
          error: expected.message,
          noForcedSocketClose: true,
        },
        null,
        2,
      ),
    );
  }
});

it('TEST normal close failures attempt all remaining closes and restore fetch before aggregation', async () => {
  const first = new Error('TEST first host close failed'),
    second = new Error('TEST later close failed');
  const events: string[] = [];
  const originalFetch = globalThis.fetch;
  vi.stubGlobal('fetch', () => {
    throw new Error('TEST stub must be restored');
  });
  const server = ownedServer(async (_request, response) => {
    response.end('TEST owned normal close');
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const outcome = await normalCloses(
    [
      () => {
        events.push('host:first');
        throw first;
      },
      () => {
        events.push('host:second');
      },
      () => {
        events.push('server:first');
        throw second;
      },
      async () => {
        events.push('server:actual');
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
        servers.splice(servers.indexOf(server), 1);
      },
    ],
    () => {
      events.push('restore');
      vi.unstubAllGlobals();
    },
  ).then(
    () => undefined,
    (error) => error as AggregateError,
  );
  expect(outcome).toBeInstanceOf(AggregateError);
  expect(outcome?.errors).toEqual([first, second]);
  expect(events).toEqual(['host:first', 'host:second', 'server:first', 'server:actual', 'restore']);
  expect(globalThis.fetch).toBe(originalFetch);
  const evidence = process.env.MIXED_HTTP_EVIDENCE;
  if (evidence) {
    mkdirSync(evidence, { recursive: true });
    writeFileSync(
      path.join(evidence, 'normal-close-control.json'),
      JSON.stringify(
        {
          scope:
            'Fixture close aggregation control: two injected callback failures, subsequent actual server.close and fetch restoration completed',
          events,
          errors: outcome?.errors.map(String),
          fetchRestored: globalThis.fetch === originalFetch,
        },
        null,
        2,
      ),
    );
  }
});
function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  cleanup.push(() => resolve());
  return { promise, resolve };
}
const ref = { keyId: 'TEST-http', modelId: 'TEST-model' },
  cli = { keyId: 'TEST-unused-cli', modelId: 'TEST-cli' };
type WireMessage = {
  role: string;
  content?: unknown;
  tool_calls?: Array<{ id: string }>;
  tool_call_id?: string;
};
type Wire = { messages: WireMessage[]; stream?: boolean };
const spec = {
  id: 'read_note',
  description: 'Read an owned TEST note',
  parametersJson: { type: 'object', properties: {} },
};
type Scenario =
  | 'natural-final'
  | 'generation'
  | 'parallel-tools'
  | 'repeated-tools'
  | 'stop'
  | 'source-drift'
  | 'revocation'
  | 'terminal-marker-without-finish'
  | 'origin-tamper'
  | 'normal-eof-no-usage'
  | 'normal-eof-partial-usage'
  | 'final-no-usage'
  | 'final-partial-usage';
type Mutation = 'authority' | 'source' | 'origin' | 'reservation' | 'current-bound';
async function scenario(kind: Scenario, budgeted = false, mutation?: Mutation, ceiling = 100_000) {
  const responseMode = 'stream';
  const evidenceName = `${kind}-${budgeted ? 'budgeted' : 'standalone'}-${mutation ?? ceiling}-${responseMode}`;
  const root = mkdtempSync(path.join(tmpdir(), 'TEST-mixed-http-'));
  saveProject(root, createEmptyProjectDocument('TEST mixed HTTP work'));
  const note = path.join(root, 'note.txt');
  writeFileSync(note, 'TEST readonly native result');
  const first = barrier(),
    entered = barrier(),
    batch = barrier(),
    toolsEntered = barrier(),
    next = barrier(),
    third = barrier(),
    secondBatch = barrier(),
    secondToolsEntered = barrier();
  const wires: Wire[] = [],
    replies: unknown[] = [],
    nativeEvents: unknown[] = [],
    rawRequests: Array<{ url: string | undefined; method: string | undefined; body: string }> = [];
  let toolCount = 0;
  const abort = new AbortController();
  cleanup.push(() => abort.abort());
  const server = ownedServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    rawRequests.push({
      url: request.url,
      method: request.method,
      body: Buffer.concat(chunks).toString('utf8'),
    });
    expect(request.url).toBe('/v1/chat/completions');
    expect(request.headers.authorization).toBe('Bearer TEST-synthetic-key');
    const wire = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Wire;
    wires.push(wire);
    const index = wires.length;
    const blocksSuccessor =
      (mutation !== undefined && mutation !== 'reservation') ||
      kind.startsWith('normal-eof-') ||
      kind === 'stop' ||
      kind === 'source-drift' ||
      kind === 'revocation' ||
      kind === 'terminal-marker-without-finish' ||
      kind === 'origin-tamper';
    if (index > 1 && blocksSuccessor)
      throw new Error(`TEST forbidden successor HTTP in ${evidenceName}`);
    if (index === 1) {
      entered.resolve();
      await first.promise;
    }
    if (index === 2) {
      next.resolve();
      await third.promise;
    }
    const calls =
      (index === 1 && ['generation', 'parallel-tools', 'repeated-tools'].includes(kind)) ||
      (index === 2 && kind === 'repeated-tools')
        ? (index === 1 ? ['a', 'b'] : ['second-a', 'second-b']).map((id) => ({
            id,
            type: 'function',
            function: { name: spec.id, arguments: '{}' },
          }))
        : undefined;
    const message = {
      role: 'assistant',
      content: `TEST answer ${index}`,
      ...(calls ? { tool_calls: calls } : {}),
    };
    const finish_reason =
      kind === 'terminal-marker-without-finish' || kind.startsWith('normal-eof')
        ? null
        : calls
          ? 'tool_calls'
          : 'stop';
    const usage = kind.endsWith('no-usage')
      ? undefined
      : kind.endsWith('partial-usage')
        ? { prompt_tokens: 8 }
        : { prompt_tokens: 8, completion_tokens: 3, total_tokens: 11 };
    const body = {
      id: `TEST-physical-${index}`,
      model: ref.modelId,
      choices: [{ index: 0, message, finish_reason }],
      usage,
    };
    if (wire.stream) {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const raw = `data: ${JSON.stringify({ ...body, choices: [{ index: 0, delta: { content: message.content, ...(calls ? { tool_calls: calls.map((call, index) => ({ ...call, index })) } : {}) }, finish_reason }] })}\n\n${kind.startsWith('normal-eof') ? '' : 'data: [DONE]\n\n'}`;
      replies.push({ body, raw, normalResponseEnd: true });
      response.end(raw);
    } else {
      response.writeHead(200, { 'content-type': 'application/json' });
      const raw = JSON.stringify(body);
      replies.push({ body, raw, normalResponseEnd: true });
      response.end(raw);
    }
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('TEST loopback missing');
  const endpoint = `http://127.0.0.1:${address.port}`;
  const physicalFetch = globalThis.fetch;
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
    if (String(input) !== `${endpoint}/v1/chat/completions`)
      throw new Error('TEST external egress denied');
    return physicalFetch(input, init);
  });
  fixture.config = {
    keys: [
      {
        id: ref.keyId,
        name: 'TEST loopback',
        protocol: 'openai-compatible',
        baseUrl: endpoint,
        apiKey: 'TEST-synthetic-key',
        models: [{ id: ref.modelId, alias: 'TEST HTTP', capability: 'text', enabled: true }],
      },
      {
        id: cli.keyId,
        name: 'TEST never selected',
        protocol: 'claude-code-cli',
        cliExecutable: 'TEST-never-executed',
        models: [{ id: cli.modelId, alias: 'TEST CLI', capability: 'text', enabled: true }],
      },
    ],
  };
  const gateway = createGatewayModels();
  gateway.setModelHardLimits(ref.keyId, ref.modelId, {
    version: 1,
    provenance: 'ordinary-responder:TEST-loopback',
    contextWindow: 4096,
    maxOutputTokens: 64,
  });
  const host = await openClosureDialogueHost({
    projectPath: root,
    gateway,
    resolveExternalModel: resolveModel,
    runBudgetPlans: {
      resolve: (planId) => (planId === 'TEST-mixed-plan' ? { ceilingTokens: ceiling } : undefined),
    },
  });
  hosts.push(host);
  let mutationFact: unknown;
  if (mutation) {
    const actualPrepare = PiGatewayServices.prototype.assertModelPreparationCurrent;
    let injected = false;
    vi.spyOn(PiGatewayServices.prototype, 'assertModelPreparationCurrent').mockImplementation(
      async function (this: PiGatewayServices, witness, bound) {
        const db = new Database(path.join(root, '.closure/runtime/pi-durable.sqlite'));
        try {
          const row = db
            .prepare('SELECT * FROM closure_pi_attempts WHERE attempt_id=?')
            .get(witness.attemptId) as { status: string; outcome_json: string; attempt_id: string };
          const facts = JSON.parse(row.outcome_json ?? 'null');
          if (!injected && facts?.workbenchInputOrigin) {
            injected = true;
            expect(row.status).toBe('dispatching');
            expect(wires).toHaveLength(1);
            mutationFact = {
              witness,
              before: row,
              bound,
              boundary: 'successor dispatching after admission; before real preparation/HTTP',
            };
            if (mutation === 'authority')
              db.prepare(
                "UPDATE closure_pi_authority SET permissions_json='[]' WHERE scope_id=?",
              ).run(witness.conversationId);
            if (mutation === 'source')
              db.prepare(
                'UPDATE closure_pi_authority SET revisions_json=json_set(revisions_json,?,?) WHERE scope_id=?',
              ).run('$."TEST-source"', 'r2', witness.conversationId);
            if (mutation === 'origin')
              db.prepare(
                "UPDATE entries SET record=json_set(record,'$.data.inputHash','changed-after-admission') WHERE json_extract(record,'$.kind')='closure.workbench-input-accepted'",
              ).run();
            if (mutation === 'reservation') {
              facts.runBudget.reservedTokens = 1;
              facts.runBudget.bound.requestAmount = 1;
              db.prepare('UPDATE closure_pi_attempts SET outcome_json=? WHERE attempt_id=?').run(
                JSON.stringify(facts),
                witness.attemptId,
              );
            }
            if (mutation === 'current-bound')
              gateway.setModelHardLimits(ref.keyId, ref.modelId, {
                version: 1,
                provenance: 'ordinary-responder:TEST-loopback',
                contextWindow: 4097,
                maxOutputTokens: 64,
              });
          }
        } finally {
          db.close();
        }
        return actualPrepare.call(this, witness, bound);
      },
    );
  }
  const execute = async (call: { abort?: AbortSignal }) => {
    toolCount++;
    expect(call.abort?.aborted).toBe(false);
    if (toolCount === 2) toolsEntered.resolve();
    if (toolCount === 4) secondToolsEntered.resolve();
    await (toolCount <= 2 ? batch.promise : secondBatch.promise);
    expect(call.abort?.aborted).toBe(false);
    return { output: readFileSync(note, 'utf8') };
  };
  const input: PiNativeTurnInput = {
    projectPath: root,
    sessionId: 'main',
    requestId: 'mixed-original',
    userContent: 'Read TEST note',
    permissionMode: 'discussion',
    modelRef: ref,
    fallbacks: [{ ref: cli }],
    tools: [spec],
    maxRounds: 6,
    abort: abort.signal,
    onEvent: (event) => nativeEvents.push(event),
    sourceRevisions: { 'TEST-source': 'r1' },
    ...(budgeted ? { runPlan: { planId: 'TEST-mixed-plan' } } : {}),
  };
  const run = host.ports.runNativeTurn(input, execute);
  void run.catch(() => undefined);
  await guarded(
    Promise.race([
      entered.promise,
      run.then((result) => {
        throw new Error(`TEST host ended before HTTP: ${JSON.stringify(result)}`);
      }),
    ]),
  );
  if (kind === 'parallel-tools' || kind === 'repeated-tools') {
    first.resolve();
    await guarded(toolsEntered.promise);
  }
  const target = await host.ports.readNativeWorkbenchTarget!({
    projectPath: root,
    sessionId: 'main',
  });
  expect(target).toBeDefined();
  const a: WorkbenchMessageInput = {
    id: 'TEST-one',
    target: target!,
    text: 'TEST First condition.',
  };
  const b: WorkbenchMessageInput = {
    id: 'TEST-two',
    target: target!,
    text: 'TEST Second condition.',
  };
  try {
    expect(await host.ports.sendNativeWorkbenchMessage!(a)).toMatchObject({ state: 'queued' });
    expect(await host.ports.sendNativeWorkbenchMessage!(b)).toMatchObject({ state: 'queued' });
    expect(wires).toHaveLength(1);
    await expect(
      host.ports.sendNativeWorkbenchMessage!({ ...a, text: 'conflicting payload' }),
    ).rejects.toThrow();
    await expect(
      host.ports.sendNativeWorkbenchMessage!({
        ...b,
        id: 'stale',
        target: { ...target!, inputRevision: target!.inputRevision + 1 },
      }),
    ).rejects.toThrow();
    if (kind === 'stop')
      await host.ports.controlNativeWorkbenchTask!({ command: 'stop', target: target! });
    if (kind === 'source-drift') {
      const db = new Database(path.join(root, '.closure/runtime/pi-durable.sqlite'));
      try {
        db.prepare(
          'UPDATE closure_pi_authority SET revisions_json=json_set(revisions_json,?,?) WHERE scope_id=?',
        ).run('$."TEST-source"', 'r2', target!.conversationId);
      } finally {
        db.close();
      }
    }
    if (kind === 'revocation') {
      const db = new Database(path.join(root, '.closure/runtime/pi-durable.sqlite'));
      try {
        db.prepare("UPDATE closure_pi_authority SET permissions_json='[]' WHERE scope_id=?").run(
          target!.conversationId,
        );
      } finally {
        db.close();
      }
    }
    if (kind === 'origin-tamper') {
      const db = new Database(path.join(root, '.closure/runtime/pi-durable.sqlite'));
      try {
        db.prepare(
          "UPDATE entries SET record=json_set(record,'$.data.inputHash','tampered') WHERE json_extract(record,'$.kind')='closure.workbench-input-accepted' AND json_extract(record,'$.data.id')=?",
        ).run(a.id);
      } finally {
        db.close();
      }
    }
    first.resolve();
    batch.resolve();
    const blocksSuccessor =
      (mutation !== undefined && mutation !== 'reservation') ||
      kind.startsWith('normal-eof-') ||
      kind === 'stop' ||
      kind === 'source-drift' ||
      kind === 'revocation' ||
      kind === 'terminal-marker-without-finish' ||
      kind === 'origin-tamper';
    if (blocksSuccessor) {
      const result = await guarded(run);
      // The original successful answer is separate from failed supplement delivery.
      if (mutation || kind === 'revocation' || kind === 'origin-tamper')
        expect(result.status).toBe('completed');
      else expect(result.status).not.toBe('completed');
      expect(wires).toHaveLength(1);
      if (mutation) {
        const db = new Database(path.join(root, '.closure/runtime/pi-durable.sqlite'), {
          readonly: true,
        });
        try {
          const rows = db
            .prepare('SELECT * FROM closure_pi_attempts ORDER BY admitted_at_ms,attempt_id')
            .all() as Array<{
            status: string;
            outcome_json: string;
            usage_json: string | null;
            denial_reason: string | null;
          }>;
          expect(rows).toHaveLength(2);
          expect(rows[0].status).toBe('settled');
          expect(JSON.parse(rows[0].usage_json!).totalTokens).toBe(11);
          const original = JSON.parse(rows[0].outcome_json).runBudget;
          expect(original.reservedTokens).toBe(4160);
          expect(original.settledTokens).toBe(11);
          expect(mutationFact).toMatchObject({
            before: { status: 'dispatching' },
            boundary: 'successor dispatching after admission; before real preparation/HTTP',
          });
          expect(rows[1].status).toBe('unknown');
          expect(rows[1].usage_json).toBeNull();
          const hold = JSON.parse(rows[1].outcome_json).runBudget;
          expect(hold.settledTokens).toBeUndefined();
          expect(hold.reservedTokens).toBe(4160);
          expect(hold.bound.requestAmount).toBe(4160);
        } finally {
          db.close();
        }
      }
      if (kind === 'origin-tamper' || mutation === 'origin')
        await expect(host.ports.readNativeWorkbenchMessage!(a)).rejects.toThrow(
          'workbench-message-payload-conflict',
        );
      else
        expect(await host.ports.readNativeWorkbenchMessage!(a)).toMatchObject({
          state: 'recovery',
        });
      if (kind === 'terminal-marker-without-finish' || kind.startsWith('normal-eof-')) {
        const db = new Database(path.join(root, '.closure/runtime/pi-durable.sqlite'), {
          readonly: true,
        });
        try {
          const rows = db
            .prepare('SELECT status,usage_json,outcome_json FROM closure_pi_attempts')
            .all() as Array<{ status: string; usage_json: string | null }>;
          expect(rows).toHaveLength(1);
          expect(rows[0].status).toBe('unknown');
          if (kind.endsWith('no-usage')) expect(rows[0].usage_json).toBeNull();
          else expect(rows[0].usage_json).not.toBeNull();
        } finally {
          db.close();
        }
        await host.close();
        hosts.splice(hosts.indexOf(host), 1);
        const coldGateway = createGatewayModels();
        coldGateway.setModelHardLimits(ref.keyId, ref.modelId, {
          version: 1,
          provenance: 'ordinary-responder:TEST-loopback',
          contextWindow: 4096,
          maxOutputTokens: 64,
        });
        const cold = await openClosureDialogueHost({
          projectPath: root,
          gateway: coldGateway,
          resolveExternalModel: resolveModel,
        });
        hosts.push(cold);
        expect(await cold.ports.readNativeWorkbenchMessage!(a)).toMatchObject({
          state: 'recovery',
        });
        expect(wires).toHaveLength(1);
      }
      return;
    }
    await guarded(
      Promise.race([
        next.promise,
        run.then((result) => {
          throw new Error(
            `TEST host ended before successor: ${JSON.stringify({ result, nativeEvents })}`,
          );
        }),
      ]),
    );
    expect(
      wires[1].messages
        .filter(
          (m) =>
            m.role === 'user' && typeof m.content === 'string' && m.content.startsWith('TEST '),
        )
        .map((m) => m.content),
    ).toEqual([a.text, b.text]);
    const toolMessages = wires[1].messages.filter((m) => m.role === 'tool');
    if (kind === 'parallel-tools' || kind === 'generation' || kind === 'repeated-tools') {
      expect(toolCount).toBe(kind === 'generation' ? 0 : 2);
      expect(toolMessages).toHaveLength(2);
      expect(toolMessages.map((m) => m.tool_call_id).sort()).toEqual(['a', 'b']);
      expect(
        wires[1].messages
          .flatMap((m) => m.tool_calls ?? [])
          .map((call) => call.id)
          .sort(),
      ).toEqual(['a', 'b']);
      expect(toolMessages.map((m) => m.content)).toEqual(
        kind === 'generation'
          ? Array(2).fill(
              'Error: new author input arrived before this tool batch was issued; no tool executed. Replan with the queued input.',
            )
          : Array(2).fill('TEST readonly native result'),
      );
    }
    if (kind === 'repeated-tools') {
      third.resolve();
      await guarded(
        Promise.race([
          secondToolsEntered.promise,
          run.then((result) => {
            throw new Error(`TEST repeated tool boundary unavailable: ${JSON.stringify(result)}`);
          }),
        ]),
      );
    }
    const target2 = await host.ports.readNativeWorkbenchTarget!({
      projectPath: root,
      sessionId: 'main',
    });
    const c = { id: 'TEST-three', target: target2!, text: 'TEST Third condition.' };
    expect(target2?.attemptId).not.toBe(target?.attemptId);
    expect(await host.ports.sendNativeWorkbenchMessage!(c)).toMatchObject({ state: 'queued' });
    third.resolve();
    secondBatch.resolve();
    expect(await guarded(run)).toMatchObject({ status: 'completed' });
    expect(wires).toHaveLength(3);
    expect(wires[2].messages.filter((m) => m.content === c.text)).toHaveLength(1);
    if (kind === 'repeated-tools') {
      expect(toolCount).toBe(4);
      expect(wires[2].messages.filter((m) => m.role === 'tool')).toEqual(
        ['a', 'b', 'second-a', 'second-b'].map((tool_call_id) => ({
          role: 'tool',
          tool_call_id,
          content: 'TEST readonly native result',
        })),
      );
    }
    for (const value of [a, b, c])
      expect(wires[2].messages.filter((m) => m.content === value.text)).toHaveLength(1);
    for (const value of [a, b, c]) {
      expect(await host.ports.readNativeWorkbenchMessage!(value)).toMatchObject({
        state: 'responded',
        parentNotification: 'not-required',
      });
      await host.ports.sendNativeWorkbenchMessage!(value);
    }
    const db = new Database(path.join(root, '.closure/runtime/pi-durable.sqlite'), {
      readonly: true,
    });
    try {
      const attempts = db
        .prepare(
          "SELECT * FROM closure_pi_attempts WHERE phase='generation' ORDER BY admitted_at_ms,attempt_id",
        )
        .all() as Array<{
        attempt_id: string;
        task_id: string;
        status: string;
        outcome_json: string;
        usage_json: string;
      }>;
      expect(attempts).toHaveLength(3);
      expect(new Set(attempts.map((row) => row.attempt_id)).size).toBe(3);
      if (kind.startsWith('final-')) {
        expect(attempts.every((row) => row.status === 'unknown')).toBe(true);
        if (kind.endsWith('no-usage'))
          expect(attempts.every((row) => row.usage_json === null)).toBe(true);
        else expect(attempts.every((row) => row.usage_json !== null)).toBe(true);
      } else {
        expect(attempts.every((row) => row.status === 'settled')).toBe(true);
        expect(attempts.map((row) => JSON.parse(row.usage_json).totalTokens)).toEqual([11, 11, 11]);
      }
      if (budgeted) {
        const holds = attempts.map((row) => JSON.parse(row.outcome_json).runBudget);
        expect(new Set(holds.map((hold) => hold.budgetRef)).size).toBe(1);
        expect(
          holds.every(
            (hold, idx) =>
              hold.settledTokens === 11 &&
              (mutation === 'reservation' && idx === 1
                ? hold.reservedTokens === 1
                : hold.reservedTokens > 11) &&
              hold.bound.source === 'validated-hard-model-limits',
          ),
        ).toBe(true);
      }
      expect(
        JSON.parse(attempts[1].outcome_json).workbenchInputOrigin.inputs.filter(
          (item: { supplement: boolean }) => item.supplement,
        ),
      ).toHaveLength(2);
      expect(readFileSync(note, 'utf8')).toBe('TEST readonly native result');
      const evidence = process.env.MIXED_HTTP_EVIDENCE;
      if (evidence) {
        mkdirSync(evidence, { recursive: true });
        writeFileSync(
          path.join(evidence, `${evidenceName}.json`),
          JSON.stringify(
            {
              scope:
                'TEST loopback/default gateway/native readonly tool; synthetic usage, real billing unknown; no Electron/IPC/CLI qualification',
              endpoint,
              rawRequests,
              wires,
              replies,
              attempts,
              nativeEvents,
              toolCount,
              receipts: await Promise.all(
                [a, b, c].map((value) => host.ports.readNativeWorkbenchMessage!(value)),
              ),
            },
            null,
            2,
          ),
        );
      }
    } finally {
      db.close();
    }
  } finally {
    const evidence = process.env.MIXED_HTTP_EVIDENCE;
    if (evidence) {
      const db = new Database(path.join(root, '.closure/runtime/pi-durable.sqlite'), {
        readonly: true,
      });
      try {
        mkdirSync(evidence, { recursive: true });
        writeFileSync(
          path.join(evidence, `${evidenceName}-trace.json`),
          JSON.stringify(
            {
              scope: 'TEST actual loopback; synthetic usage; real billing unknown',
              endpoint,
              rawRequests,
              wires,
              replies,
              nativeEvents,
              toolCount,
              target,
              mutationFact,
              attempts: db
                .prepare('SELECT * FROM closure_pi_attempts ORDER BY admitted_at_ms,attempt_id')
                .all(),
              entries: db.prepare('SELECT id,record FROM entries ORDER BY id').all(),
            },
            null,
            2,
          ),
        );
      } finally {
        db.close();
      }
    }
    first.resolve();
    batch.resolve();
    third.resolve();
    secondBatch.resolve();
  }
}
it.each(['natural-final', 'generation', 'parallel-tools', 'repeated-tools'] as const)(
  'mixed HTTP %s delivers native FIFO through the actual default loopback gateway',
  async (kind) => scenario(kind),
);
it('mixed HTTP strict original budget survives consecutive natural-final successors', async () =>
  scenario('natural-final', true));
it.each(['stop', 'source-drift', 'revocation', 'terminal-marker-without-finish'] as const)(
  'mixed HTTP %s preserves pending-input recovery without another physical request',
  async (kind) => scenario(kind),
);
it.each([
  'normal-eof-no-usage',
  'normal-eof-partial-usage',
  'final-no-usage',
  'final-partial-usage',
] as const)('mixed HTTP %s retains unknown accounting without replay', async (kind) =>
  scenario(kind),
);
it.each(['authority', 'source', 'origin', 'reservation', 'current-bound'] as const)(
  'mixed HTTP post-admission %s drift refuses before second physical HTTP',
  async (mutation) => scenario('natural-final', true, mutation),
);
it('mixed HTTP insufficient remaining original budget refuses successor without another hold', async () =>
  scenario('natural-final', true, undefined, 4165));
it('mixed HTTP corrupted supplement provenance refuses preparation and receipt projection', async () =>
  scenario('origin-tamper'));

it('mixed HTTP exact child A while B is selected preserves readonly batch, durable parent delivery and other-work isolation', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'TEST-child-http-'));
  const other = mkdtempSync(path.join(tmpdir(), 'TEST-other-work-'));
  saveProject(root, createEmptyProjectDocument('TEST child work'));
  saveProject(other, createEmptyProjectDocument('TEST other work'));
  const note = path.join(root, 'note.txt');
  writeFileSync(note, 'TEST exact A readonly note');
  const releaseA = barrier(),
    releaseB = barrier(),
    enteredA = barrier(),
    enteredB = barrier(),
    toolsEntered = barrier();
  const requests: Array<{ id: string; body: Wire }> = [],
    replies: unknown[] = [];
  let reads = 0;
  const server = ownedServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Wire;
    const id = body.messages.find(
      (m) => m.role === 'user' && typeof m.content === 'string' && m.content.startsWith('START '),
    )?.content as string;
    if (!id) throw new Error('TEST exact request marker missing');
    const count = requests.filter((item) => item.id === id).length + 1;
    requests.push({ id, body });
    if (id === 'START B') {
      enteredB.resolve();
      await releaseB.promise;
    }
    const calls =
      id === 'START A' && count === 1
        ? ['child-a', 'child-b'].map((id) => ({
            id,
            index: reads,
            type: 'function',
            function: { name: spec.id, arguments: '{}' },
          }))
        : undefined;
    if (id === 'START A') enteredA.resolve();
    const result = {
      id: `TEST-child-${requests.length}`,
      model: ref.modelId,
      choices: [
        {
          index: 0,
          delta: {
            content: `TEST ${id} answer ${count}`,
            ...(calls ? { tool_calls: calls.map((call, index) => ({ ...call, index })) } : {}),
          },
          finish_reason: calls ? 'tool_calls' : 'stop',
        },
      ],
      usage: { prompt_tokens: 8, completion_tokens: 3, total_tokens: 11 },
    };
    replies.push(result);
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(`data: ${JSON.stringify(result)}\n\ndata: [DONE]\n\n`);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('TEST missing loopback port');
  const endpoint = `http://127.0.0.1:${address.port}`,
    physicalFetch = globalThis.fetch;
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
    if (String(input) !== `${endpoint}/v1/chat/completions`)
      throw new Error('TEST external egress denied');
    return physicalFetch(input, init);
  });
  fixture.config = {
    keys: [
      {
        id: ref.keyId,
        name: 'TEST loopback',
        protocol: 'openai-compatible',
        baseUrl: endpoint,
        apiKey: 'TEST-synthetic-key',
        models: [{ id: ref.modelId, alias: 'TEST HTTP', capability: 'text', enabled: true }],
      },
      {
        id: cli.keyId,
        name: 'TEST unused CLI',
        protocol: 'claude-code-cli',
        cliExecutable: 'TEST-never-executed',
        models: [{ id: cli.modelId, alias: 'TEST CLI', capability: 'text', enabled: true }],
      },
    ],
  };
  const open = async (projectPath: string) => {
    const gateway = createGatewayModels();
    gateway.setModelHardLimits(ref.keyId, ref.modelId, {
      version: 1,
      provenance: 'ordinary-responder:TEST-child',
      contextWindow: 4096,
      maxOutputTokens: 64,
    });
    const host = await openClosureDialogueHost({
      projectPath,
      gateway,
      resolveExternalModel: resolveModel,
    });
    hosts.push(host);
    return host;
  };
  const host = await open(root),
    otherHost = await open(other),
    abort = new AbortController();
  cleanup.push(() => abort.abort());
  const execute = async (call: { abort?: AbortSignal }) => {
    reads++;
    if (reads === 2) toolsEntered.resolve();
    await releaseA.promise;
    expect(call.abort?.aborted).toBe(false);
    return { output: readFileSync(note, 'utf8') };
  };
  const parent = (requestId: string) =>
    host.ports.runNativeTurn(
      {
        projectPath: root,
        sessionId: 'R',
        requestId,
        userContent: 'START R',
        permissionMode: 'discussion',
        modelRef: ref,
        fallbacks: [{ ref: cli }],
        maxRounds: 6,
        tools: [],
        abort: abort.signal,
        onEvent: () => undefined,
      },
      execute,
    );
  expect(await parent('parent-seed')).toMatchObject({ status: 'completed' });
  const child = (id: string) =>
    host.ports.runNativeChild(
      {
        projectPath: root,
        childSessionId: id,
        parentSessionId: 'R',
        requestId: `child:${id}`,
        role: 'same-role',
        systemPrompt: 'TEST readonly child',
        taskPrompt: `START ${id}`,
        permissionMode: 'discussion',
        modelRef: ref,
        fallbacks: [{ ref: cli }],
        maxRounds: 6,
        tools: [spec],
        abort: abort.signal,
      },
      execute,
    );
  const aRun = child('A'),
    bRun = child('B');
  void aRun.catch(() => undefined);
  void bRun.catch(() => undefined);
  await guarded(
    Promise.race([
      Promise.all([enteredA.promise, enteredB.promise, toolsEntered.promise]),
      aRun.then((result) => {
        throw new Error(`TEST A ended early: ${JSON.stringify(result)}`);
      }),
    ]),
  );
  const targetA = await host.ports.readNativeWorkbenchTarget!({
    projectPath: root,
    sessionId: 'A',
  });
  const targetB = await host.ports.readNativeWorkbenchTarget!({
    projectPath: root,
    sessionId: 'B',
  });
  expect(targetA?.parentSessionId).toBe('R');
  expect(targetB?.conversationId).not.toBe(targetA?.conversationId);
  const inputs: WorkbenchMessageInput[] = ['First', 'Second'].map((text, index) => ({
    id: `TEST-A-${index}`,
    target: targetA!,
    text: `TEST A ${text} constraint.`,
  }));
  for (const input of inputs)
    expect(await host.ports.sendNativeWorkbenchMessage!(input)).toMatchObject({
      state: 'queued',
      parentNotification: 'recorded',
    });
  // Host-side selection only; renderer navigation is Root's separate acceptance gate.
  expect(
    await host.ports.readNativeWorkbenchTarget!({ projectPath: root, sessionId: 'B' }),
  ).toEqual(targetB);
  await expect(otherHost.ports.sendNativeWorkbenchMessage!(inputs[0])).rejects.toThrow();
  const dbPath = path.join(root, '.closure/runtime/pi-durable.sqlite');
  let parentMap: Record<string, unknown>;
  const db = new Database(dbPath);
  try {
    parentMap = db
      .prepare("SELECT * FROM closure_pi_session_map WHERE business_id='R' AND map_kind='session'")
      .get() as Record<string, unknown>;
    db.prepare(
      "DELETE FROM closure_pi_session_map WHERE business_id='R' AND map_kind='session'",
    ).run();
  } finally {
    db.close();
  }
  releaseA.resolve();
  expect(await aRun).toMatchObject({ status: 'completed' });
  for (const input of inputs)
    expect(await host.ports.readNativeWorkbenchMessage!(input)).toMatchObject({
      state: 'responded',
      parentNotification: 'recovery',
    });
  const restored = new Database(dbPath);
  try {
    restored
      .prepare(
        'INSERT INTO closure_pi_session_map(project_path,map_kind,business_id,conversation_id,created_at_ms,parent_business_id) VALUES(?,?,?,?,?,?)',
      )
      .run(
        parentMap.project_path,
        parentMap.map_kind,
        parentMap.business_id,
        parentMap.conversation_id,
        parentMap.created_at_ms,
        parentMap.parent_business_id,
      );
  } finally {
    restored.close();
  }
  const receipts = [];
  for (const input of inputs) {
    const receipt = await host.ports.readNativeWorkbenchMessage!(input);
    receipts.push(receipt);
    expect(receipt).toMatchObject({ state: 'responded', parentNotification: 'recorded' });
    expect(receipt?.admittedAttemptId).toBeTruthy();
    expect(receipt?.answerEntryId).toBeTruthy();
    await host.ports.readNativeWorkbenchMessage!(input);
  }
  expect(requests.filter((item) => item.id === 'START A')).toHaveLength(2);
  expect(requests.filter((item) => item.id === 'START B')).toHaveLength(1);
  expect(reads).toBe(2);
  const aNext = requests.filter((item) => item.id === 'START A')[1].body;
  expect(
    aNext.messages
      .filter((m) => inputs.some((input) => input.text === m.content))
      .map((m) => m.content),
  ).toEqual(inputs.map((input) => input.text));
  expect(aNext.messages.filter((m) => m.role === 'tool')).toHaveLength(2);
  releaseB.resolve();
  expect(await bRun).toMatchObject({ status: 'completed' });
  expect(
    await otherHost.ports.runNativeTurn(
      {
        projectPath: other,
        sessionId: 'OTHER',
        requestId: 'other-turn',
        userContent: 'START OTHER',
        permissionMode: 'discussion',
        modelRef: ref,
        fallbacks: [{ ref: cli }],
        maxRounds: 2,
        tools: [],
        abort: abort.signal,
        onEvent: () => undefined,
      },
      execute,
    ),
  ).toMatchObject({ status: 'completed' });
  expect(
    requests
      .filter((item) => item.id === 'START B' || item.id === 'START OTHER')
      .every((item) => !JSON.stringify(item.body).includes('TEST A First constraint.')),
  ).toBe(true);
  const notificationRows = () => {
    const db = new Database(dbPath, { readonly: true });
    try {
      return db
        .prepare(
          "SELECT record FROM entries WHERE json_extract(record,'$.kind')='closure.workbench-child-notification' ORDER BY id",
        )
        .all() as Array<{ record: string }>;
    } finally {
      db.close();
    }
  };
  const beforeReads = notificationRows();
  expect(beforeReads).toHaveLength(4);
  for (const input of inputs)
    for (let n = 0; n < 3; n++) await host.ports.readNativeWorkbenchMessage!(input);
  expect(notificationRows()).toEqual(beforeReads);
  const notifications = beforeReads.map((row) => JSON.parse(row.record));
  for (const input of inputs)
    expect(
      notifications
        .filter((entry) => entry.data.input.id === input.id)
        .map((entry) => entry.data.receipt.state)
        .sort(),
    ).toEqual(['queued', 'responded']);
  expect(await parent('parent-followup')).toMatchObject({ status: 'completed' });
  const parentWire = requests.filter((item) => item.id === 'START R').at(-1)!.body;
  for (const entry of notifications)
    expect(
      parentWire.messages.filter((message) => message.content === entry.model[0].content),
    ).toHaveLength(1);
  for (const input of inputs)
    expect(
      parentWire.messages.filter(
        (message) => typeof message.content === 'string' && message.content.includes(input.text),
      ),
    ).toHaveLength(2);
  const answers = new Map<string, number>();
  for (const entry of notifications.filter((entry) => entry.data.receipt.state === 'responded')) {
    const id = String(entry.data.receipt.answerEntryId);
    answers.set(id, (answers.get(id) ?? 0) + 1);
  }
  for (const [id, count] of answers)
    expect(
      parentWire.messages.filter(
        (message) => typeof message.content === 'string' && message.content.includes(`entry ${id}`),
      ),
    ).toHaveLength(count);
  const parentInput = JSON.stringify(requests.filter((item) => item.id === 'START R').at(-1)!.body);
  for (let index = 0; index < inputs.length; index++) {
    expect(parentInput).toContain(inputs[index].text);
    expect(parentInput).toContain(`entry ${receipts[index]!.answerEntryId}`);
  }
  await expect(
    host.ports.sendNativeWorkbenchMessage!({ ...inputs[0], id: 'TEST-old-run-reopen' }),
  ).rejects.toThrow();
  expect(readFileSync(note, 'utf8')).toBe('TEST exact A readonly note');
  const evidence = process.env.MIXED_HTTP_EVIDENCE;
  if (evidence) {
    const db = new Database(dbPath, { readonly: true });
    try {
      mkdirSync(evidence, { recursive: true });
      writeFileSync(
        path.join(evidence, 'exact-child-parent.json'),
        JSON.stringify(
          {
            scope:
              'TEST real default HTTP/native readonly batch; host target B selection; no rendered UI/IPC/CLI qualification; synthetic usage, billing unknown',
            endpoint,
            requests,
            replies,
            targetA,
            targetB,
            inputs,
            receipts,
            reads,
            entries: db.prepare('SELECT id,record FROM entries ORDER BY id').all(),
            attempts: db
              .prepare('SELECT * FROM closure_pi_attempts ORDER BY admitted_at_ms,attempt_id')
              .all(),
          },
          null,
          2,
        ),
      );
    } finally {
      db.close();
    }
  }
});
