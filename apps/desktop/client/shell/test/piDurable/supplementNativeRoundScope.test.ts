// Actual TEST loopback HTTP, default gateway/driver, native SQLite and readonly filesystem tool.
// Config/identity/logging/Electron are fixture seams. No dispatch/provider factory override.
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http';
import { channel } from 'node:diagnostics_channel';
import type { Socket } from 'node:net';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import type {
  ModelConfig,
  WorkbenchMessageInput,
  PiNativeTurnInput,
} from '@closure/shared-contracts';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
const fixture = await vi.hoisted(async () => {
  const fs = await import('node:fs'),
    os = await import('node:os'),
    p = await import('node:path');
  return {
    reports: [] as unknown[],
    runtime: undefined as
      | import('@closure/pi-runtime-host/runtime/piDurable/factory').ClosurePiDurableRuntime
      | undefined,
    configure: undefined as
      | ((runtime: import('@closure/pi-runtime-host/runtime/piDurable/factory').ClosurePiDurableRuntime) => void)
      | undefined,
    config: undefined as ModelConfig | undefined,
    home: fs.mkdtempSync(p.join(os.tmpdir(), 'TEST-round-registry-')),
  };
});
// Observation/fault setup wraps the actual factory; gateway and admission stay real.
vi.mock('@closure/pi-runtime-host/runtime/piDurable/factory', async (original) => {
  const actual = await original<typeof import('@closure/pi-runtime-host/runtime/piDurable/factory')>();
  return {
    ...actual,
    openClosurePiDurableRuntime: async (
      options: Parameters<typeof actual.openClosurePiDurableRuntime>[0],
    ) => {
      const runtime = await actual.openClosurePiDurableRuntime({
        ...options,
        onReport: (report) => {
          fixture.reports.push(
            JSON.parse(
              JSON.stringify(report, (_key, value) =>
                value instanceof Error
                  ? { name: value.name, message: value.message, stack: value.stack }
                  : value,
              ),
            ),
          );
          options.onReport?.(report);
        },
      });
      fixture.runtime = runtime;
      fixture.configure?.(runtime);
      return runtime;
    },
  };
});
vi.mock('node:os', async (original) => ({
  ...(await original<typeof import('node:os')>()),
  homedir: () => fixture.home,
}));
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
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { closeDb } from '@closure/storage-engine/db';
import { resolveProjectWorkIdentity } from '../../main/fs/sourceObserver';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { defineExtension, InboxDoc } from '@earendil-works/pi-durable';
import type { Context } from '@earendil-works/chord/context';
import type { HookApi, ConversationId } from '@earendil-works/pi-durable';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { resolveModel } from '../../main/ipc/modelGatewayIpc';
const hosts: ClosureDialogueHost[] = [],
  servers: Server[] = [],
  cleanup: Array<() => void> = [];
// Only explicitly owned fixture resources are observed; no process/OS survey.
const resourceRows: Array<{ kind: string; settled: boolean; detail?: string }> = [];
const resourceJournal: unknown[] = [];
const ownedHandlerWork: Promise<void>[] = [],
  ownedSocketCloses: Promise<void>[] = [];
const physicalResponses: Response[] = [];
afterAll(() => {
  const evidence = process.env.MIXED_HTTP_EVIDENCE;
  if (evidence) {
    mkdirSync(evidence, { recursive: true });
    writeFileSync(
      path.join(evidence, 'owned-resources.json'),
      JSON.stringify(resourceJournal, null, 2),
    );
  }
});
const handlerFailures: Array<{ failure: Promise<never>; errors: unknown[] }> = [];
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
  const server = createServer((request, response) => {
    const work = { kind: 'HTTP handler', settled: false },
      finish: { kind: string; settled: boolean; detail?: string } = {
        kind: 'HTTP response finish',
        settled: false,
      };
    resourceRows.push(work, finish);
    response.once('finish', () => {
      finish.settled = true;
    });
    response.once('close', () => {
      if (!finish.settled) {
        finish.settled = true;
        finish.detail = 'response close before finish (actual cancellation)';
      }
    });
    const handlerWork = handler(request, response)
      .catch((error) => {
        errors.push(error);
        try {
          if (!response.headersSent) response.writeHead(500, { 'content-type': 'text/plain' });
          response.end('TEST handler failure');
        } catch (closeError) {
          errors.push(closeError);
        }
        reject(error);
      })
      .finally(() => {
        work.settled = true;
      });
    ownedHandlerWork.push(handlerWork);
  });
  server.on('connection', (socket) => {
    const owned = { kind: 'owned peer socket close', settled: false };
    resourceRows.push(owned);
    ownedSocketCloses.push(
      new Promise<void>((resolve) =>
        socket.once('close', () => {
          owned.settled = true;
          resolve();
        }),
      ),
    );
  });
  return server;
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
  steps.push(async () => {
    resourceJournal.push({
      test: expect.getState().currentTestName,
      stage: 'normal host/server closes returned; before exact owned joins',
      pending: structuredClone(resourceRows.filter((row) => !row.settled)),
    });
    const outcomes = await Promise.allSettled([...ownedHandlerWork, ...ownedSocketCloses]);
    const failures = outcomes.flatMap((outcome) =>
      outcome.status === 'rejected' ? [outcome.reason] : [],
    );
    if (failures.length) throw new AggregateError(failures, 'TEST owned HTTP normal joins failed');
    expect(resourceRows.filter((row) => !row.settled)).toEqual([]);
    expect(physicalResponses.filter((response) => response.body?.locked)).toEqual([]);
  });
  steps.push(() => closeDb());
  steps.push(() => {
    const errors = handlerFailures.flatMap((item) => item.errors);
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
    resourceJournal.push({
      test: expect.getState().currentTestName,
      resources: structuredClone(resourceRows),
      fetchBodies: physicalResponses.map((response) => ({
        used: response.bodyUsed,
        locked: response.body?.locked ?? false,
      })),
    });
    resourceRows.splice(0);
    physicalResponses.splice(0);
    handlerFailures.splice(0);
    ownedHandlerWork.splice(0);
    ownedSocketCloses.splice(0);
    fixture.configure = undefined;
    fixture.runtime = undefined;
    fixture.reports.splice(0);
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
type Wire = {
  messages: WireMessage[];
  stream?: boolean;
  tools?: Array<{ function: { name: string } }>;
};
const spec = {
  id: 'read_note',
  description: 'Read an owned TEST note',
  parametersJson: { type: 'object', properties: {} },
};
function assertCommittedErrorRounds(
  db: Database.Database,
  rounds: number,
  pairs: number,
  requests: number,
  originalRequestId: string,
): void {
  const entries = (
    db.prepare('SELECT record FROM entries ORDER BY id').all() as Array<{ record: string }>
  ).map((row) => JSON.parse(row.record));
  const assistants = entries.filter(
    (entry) =>
      entry.kind === 'pi.assistant' &&
      entry.model[0].content.some((part: { type: string }) => part.type === 'toolCall'),
  );
  expect(assistants).toHaveLength(rounds);
  const results = entries.filter((entry) => entry.kind === 'pi.tool-result');
  expect(results).toHaveLength(pairs);
  expect(results.every((entry) => entry.model[0].isError === true)).toBe(true);
  const calls = assistants.flatMap((entry) =>
    entry.model[0].content.filter((part: { type: string }) => part.type === 'toolCall'),
  );
  expect(calls).toHaveLength(pairs);
  expect(results.map((entry) => entry.model[0].toolCallId).sort()).toEqual(
    calls.map((call: { id: string }) => call.id).sort(),
  );
  const attempts = db
    .prepare(
      'SELECT status,usage_json,outcome_json FROM closure_pi_attempts ORDER BY admitted_at_ms,attempt_id',
    )
    .all() as Array<{ status: string; usage_json: string; outcome_json: string }>;
  expect(attempts).toHaveLength(requests);
  expect(attempts.map((row) => row.status)).toEqual(Array(requests).fill('settled'));
  expect(attempts.map((row) => JSON.parse(row.usage_json).totalTokens)).toEqual(
    Array(requests).fill(11),
  );
  const root = JSON.parse(
    (
      db.prepare('SELECT record FROM submissions WHERE request_id=?').get(originalRequestId) as {
        record: string;
      }
    ).record,
  );
  const origins = attempts.slice(1).map((row) => JSON.parse(row.outcome_json).workbenchInputOrigin);
  expect(
    origins.every(
      (origin) =>
        origin.originalRequestId === originalRequestId && origin.rootEntryId === root.entry,
    ),
  ).toBe(true);
  expect(new Set(origins.map((origin) => origin.bindingHash)).size).toBe(1);
}
type Scenario =
  | 'late-natural'
  | 'tool-selection'
  | 'tool-selection-refusal'
  | 'refresh-resolver-failure'
  | 'refresh-configure-failure'
  | 'refresh-authority-failure'
  | 'round-meter'
  | 'observer-drift'
  | 'natural-predecessor'
  | 'no-policy'
  | 'cross-errors'
  | 'all-error'
  | 'natural-final'
  | 'generation'
  | 'repeated-tools'
  | 'stop'
  | 'source-drift'
  | 'origin-tamper';
async function scenario(kind: Scenario, budgeted = false) {
  const responseMode = 'stream';
  const nonExternal = kind.startsWith('refresh-') || kind === 'round-meter';
  const changingTools = kind === 'tool-selection';
  const secondSpec = { ...spec, id: 'read_other', description: 'Second owned readonly face' };
  const candidates = changingTools ? [spec, secondSpec] : [spec];
  const refreshFacts: {
    resolutions: Array<{ physicalRequests: number; selection: string[] }>;
    late?: unknown;
    observerScans: number;
    observerMutation?: unknown;
    configurationFailures: number;
  } = { resolutions: [], observerScans: 0, configurationFailures: 0 };
  let lateIntake: (() => Promise<void>) | undefined;
  fixture.configure = (runtime) => {
    if (kind === 'late-natural')
      runtime.registry.install(
        defineExtension({
          name: 'TEST-late-native-intake',
          hooks: [
            {
              task: 'pi.generation',
              handlers: {
                onYield: async (_message: unknown, api: HookApi, context: Context) => {
                  if (!lateIntake) return;
                  const take = lateIntake;
                  lateIntake = undefined;
                  const inbox = await api.snapshot(InboxDoc, api.conversationId, context);
                  refreshFacts.late = {
                    stage:
                      'actual onYield after all afterResponse hooks, before native finalization',
                    inboxInputsBefore: inbox?.items.map((item) => Number(item.id)) ?? [],
                  };
                  await take();
                },
              },
            },
          ],
        }),
      );
  };

  const evidenceName = `${kind}-${budgeted ? 'budgeted' : 'standalone'}-100000-${responseMode}`;
  const root = mkdtempSync(path.join(tmpdir(), 'TEST-mixed-http-'));
  saveProject(root, createEmptyProjectDocument('TEST mixed HTTP work'));
  ensureProject({ name: 'TEST rounds', type: 'novel', localFingerprint: root, path: root });
  const identity = () => {
    const current = resolveProjectWorkIdentity(root);
    if (!current.ok) throw new Error('TEST real identity missing');
    return current.identity;
  };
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
  const nativeRequestTasks: Array<{
    id: number;
    conversationId: number;
    memos?: Record<string, any>;
  }> = [];
  const wires: Wire[] = [],
    replies: unknown[] = [],
    nativeEvents: unknown[] = [],
    rawRequests: Array<{ url: string | undefined; method: string | undefined; body: string }> = [];
  let toolCount = 0;
  const abort = new AbortController();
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
    const db = new Database(path.join(root, '.closure/runtime/pi-durable.sqlite'), {
      readonly: true,
    });
    try {
      const records = (
        db.prepare('SELECT record FROM tasks ORDER BY id').all() as Array<{ record: string }>
      ).map((row) => JSON.parse(row.record));
      nativeRequestTasks.push(records.filter((row) => row.kind === 'pi.generation').at(-1));
    } finally {
      db.close();
    }
    if (index === 1) {
      entered.resolve();
      await first.promise;
    }
    if (index === 2) {
      next.resolve();
      await third.promise;
    }
    const calls =
      kind === 'natural-predecessor' && index === 3
        ? [{ id: 'natural-error', type: 'function', function: { name: spec.id, arguments: '{}' } }]
        : kind === 'observer-drift' && index === 2
          ? ['observe-a', 'observe-b'].map((id) => ({
              id,
              type: 'function',
              function: { name: spec.id, arguments: '{}' },
            }))
          : (kind === 'all-error' && index >= 2) || (kind === 'cross-errors' && index >= 3)
            ? [
                {
                  id: `error-${index}`,
                  type: 'function',
                  function: { name: spec.id, arguments: '{}' },
                },
              ]
            : (index === 1 &&
                  ['generation', 'repeated-tools', 'cross-errors', 'no-policy'].includes(kind)) ||
                (index === 2 && ['repeated-tools', 'cross-errors', 'no-policy'].includes(kind))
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
    const finish_reason = calls ? 'tool_calls' : 'stop';
    const usage = { prompt_tokens: 8, completion_tokens: 3, total_tokens: 11 };
    const body = {
      id: `TEST-physical-${index}`,
      model: ref.modelId,
      choices: [{ index: 0, message, finish_reason }],
      usage,
    };
    if (wire.stream) {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const raw = `data: ${JSON.stringify({ ...body, choices: [{ index: 0, delta: { content: message.content, ...(calls ? { tool_calls: calls.map((call, index) => ({ ...call, index })) } : {}) }, finish_reason }] })}\n\ndata: [DONE]\n\n`;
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
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once('error', onError);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', onError);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('TEST loopback missing');
  const endpoint = `http://127.0.0.1:${address.port}`;
  // Passive observation of only this fixture's actual fetch connection. Join its
  // normal close; never replace the dispatcher, its pool, timers or transport.
  const connected = channel('undici:client:connected');
  const observeClient = (raw: unknown) => {
    const message = raw as {
      connectParams: { hostname: string; port: string | number };
      socket: Socket;
    };
    if (
      message.connectParams.hostname !== '127.0.0.1' ||
      Number(message.connectParams.port) !== address.port
    )
      return;
    const row = { kind: 'owned HTTP client socket close', settled: false };
    resourceRows.push(row);
    ownedSocketCloses.push(
      new Promise<void>((resolve) =>
        message.socket.once('close', () => {
          row.settled = true;
          resolve();
        }),
      ),
    );
  };
  connected.subscribe(observeClient);
  cleanup.push(() => connected.unsubscribe(observeClient));
  const physicalFetch = globalThis.fetch;
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
    if (
      (input instanceof Request ? input.url : String(input)) !== `${endpoint}/v1/chat/completions`
    )
      throw new Error('TEST external egress denied');
    return physicalFetch(input, init).then((response) => {
      physicalResponses.push(response);
      return response;
    });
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
    resolveWorkIdentity: identity,
    resolveWorkbenchIdentity: identity,
    gateway,
    resolveExternalModel: resolveModel,
    ...(nonExternal ? { research: true as const } : {}),
    runBudgetPlans: {
      resolve: (planId) => (planId === 'TEST-mixed-plan' ? { ceilingTokens: 100_000 } : undefined),
    },
  });
  hosts.push(host);
  const view = { projectPath: root, sessionId: 'main' };
  expect(await host.ports.readNativeWorkbench!(view)).toBeUndefined();
  expect(await host.ports.listNativeWorkbenchMessages!(view)).toEqual({ messages: [] });
  const absentDb = new Database(path.join(root, '.closure/runtime/pi-durable.sqlite'), {
    readonly: true,
  });
  try {
    expect(
      absentDb.prepare('SELECT * FROM closure_pi_session_map WHERE business_id=?').all('main'),
    ).toEqual([]);
    expect(absentDb.prepare('SELECT * FROM submissions').all()).toEqual([]);
  } finally {
    absentDb.close();
  }
  const execute = async (call: { abort?: AbortSignal }) => {
    if (kind === 'all-error' || kind === 'cross-errors' || kind === 'natural-predecessor') {
      toolCount++;
      return { output: 'TEST controlled tool error', isError: true };
    }
    toolCount++;
    expect(call.abort?.aborted).toBe(false);
    if (toolCount === 2) toolsEntered.resolve();
    if (toolCount === 4) secondToolsEntered.resolve();
    await (toolCount <= 2 ? batch.promise : secondBatch.promise);
    expect(call.abort?.aborted).toBe(false);
    return { output: readFileSync(note, 'utf8') };
  };
  const resolveTools = async () => {
    if (wires.length === 1 && kind === 'refresh-resolver-failure')
      throw new Error('TEST real resolver refusal');
    if (wires.length === 1 && kind === 'refresh-authority-failure') {
      const runtime = fixture.runtime;
      if (!runtime) throw new Error('TEST actual authority missing');
      const current = runtime.authority.adjudicateMirror(
        'conversation',
        String(nativeRequestTasks[0].conversationId),
        { actor: 'desktop-main', expectedProjectPath: root },
      );
      if (!current.ok) throw new Error('TEST current authority refused');
      runtime.authority.bumpInputRevision(
        'conversation',
        String(nativeRequestTasks[0].conversationId),
      );
      const changed = runtime.authority.adjudicateMirror(
        'conversation',
        String(nativeRequestTasks[0].conversationId),
        { actor: 'desktop-main', expectedProjectPath: root },
      );
      expect(changed.ok && changed.binding.inputRevision).toBe(current.binding.inputRevision + 1);
    }
    const selection =
      wires.length === 1 && kind === 'tool-selection-refusal'
        ? [{ ...spec, description: 'TEST changed ungranted definition' }]
        : changingTools
          ? wires.length === 0
            ? candidates
            : wires.length === 1
              ? [secondSpec]
              : []
          : candidates;
    refreshFacts.resolutions.push({
      physicalRequests: wires.length,
      selection: selection.map((tool) => tool.id),
    });
    return selection;
  };
  const input: PiNativeTurnInput = {
    projectPath: root,
    sessionId: 'main',
    requestId: 'mixed-original',
    userContent: 'Read TEST note',
    toolErrorPolicy: kind === 'no-policy' ? undefined : 'three-consecutive-all-error-rounds',
    toolCandidates: candidates,
    resolveTools,
    permissionMode: 'discussion',
    modelRef: ref,
    fallbacks: nonExternal ? [] : [{ ref: cli }],
    tools: candidates,
    maxRounds: kind === 'round-meter' ? 1 : 6,
    abort: abort.signal,
    onEvent: (event) => nativeEvents.push(event),
    sourceRevisions: { 'TEST-source': 'r1' },
    ...(budgeted ? { runPlan: { planId: 'TEST-mixed-plan' } } : {}),
  };
  const run = host.ports.runNativeTurn(input, execute);
  void run.catch(() => undefined);
  try {
    await guarded(
      Promise.race([
        entered.promise,
        run.then((result) => {
          throw new Error(`TEST host ended before HTTP: ${JSON.stringify(result)}`);
        }),
      ]),
    );
    if (kind === 'repeated-tools' || kind === 'no-policy') {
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
    if (kind === 'late-natural') {
      lateIntake = async () => {
        expect(await host.ports.sendNativeWorkbenchMessage!(a)).toMatchObject({ state: 'queued' });
        expect(await host.ports.sendNativeWorkbenchMessage!(b)).toMatchObject({ state: 'queued' });
      };
      expect(await host.ports.listNativeWorkbenchMessages!(view)).toEqual({ messages: [] });
    } else {
      expect(await host.ports.sendNativeWorkbenchMessage!(a)).toMatchObject({ state: 'queued' });
      expect(await host.ports.sendNativeWorkbenchMessage!(b)).toMatchObject({ state: 'queued' });
      expect(wires).toHaveLength(1);
      expect(await host.ports.readNativeWorkbench!(view)).toMatchObject({
        workId: identity().workId,
        sessionId: 'main',
        state: 'discussion',
      });
      const queuedPage = await host.ports.listNativeWorkbenchMessages!(view);
      expect(queuedPage.messages.map((item) => item.input.id)).toEqual([b.id, a.id]);
      expect(queuedPage.messages.every((item) => item.receipt?.state === 'queued')).toBe(true);
      await expect(
        host.ports.sendNativeWorkbenchMessage!({ ...a, text: 'conflicting payload' }),
      ).rejects.toThrow();
      await expect(
        host.ports.sendNativeWorkbenchMessage!({
          ...a,
          id: 'foreign-operation',
          target: {
            ...a.target,
            operation: { ...a.target.operation, originalRequestId: 'foreign-original' },
          },
        }),
      ).rejects.toThrow();
      await expect(
        host.ports.sendNativeWorkbenchMessage!({
          ...b,
          id: 'stale',
          target: { ...target!, inputRevision: target!.inputRevision + 1 },
        }),
      ).rejects.toThrow();
    }
    const runtime = fixture.runtime;
    if (!runtime) throw new Error('TEST actual runtime missing');
    if (kind === 'refresh-configure-failure') {
      const conversation = await runtime.harness.conversation(
        Number(target!.conversationId) as ConversationId,
        BACKGROUND_CONTEXT,
      );
      if (!conversation) throw new Error('TEST real conversation missing');
      vi.spyOn(Object.getPrototypeOf(conversation), 'configure').mockImplementation(async () => {
        refreshFacts.configurationFailures++;
        throw new Error('TEST actual configure refusal');
      });
    }
    if (kind === 'observer-drift') {
      const scan = runtime.storage.scanEntries.bind(runtime.storage),
        readTask = runtime.storage.task.bind(runtime.storage);
      const rootEntry = nativeRequestTasks[0].memos?.['closure.tool-error-origin'].inputEntryId;
      vi.spyOn(runtime.storage, 'scanEntries').mockImplementation(async (...args) => {
        const page = await scan(...args);
        if (
          wires.length === 2 &&
          args[0].minEntryId === rootEntry &&
          page.items.some((entry) => entry.kind === 'pi.tool-result')
        )
          refreshFacts.observerScans++;
        return page;
      });
      vi.spyOn(runtime.storage, 'task').mockImplementation(async (...args) => {
        const task = await readTask(...args);
        if (
          refreshFacts.observerScans &&
          !refreshFacts.observerMutation &&
          task?.kind === 'pi.tool' &&
          task.state.status === 'terminal'
        ) {
          const db = new Database(path.join(root, '.closure/runtime/pi-durable.sqlite'));
          try {
            const changed = db
              .prepare(
                "UPDATE entries SET record=json_set(record,'$.data.inputHash','TEST-observer-drift') WHERE json_extract(record,'$.kind')='closure.workbench-input-accepted' AND json_extract(record,'$.data.id')=?",
              )
              .run(a.id);
            expect(changed.changes).toBe(1);
          } finally {
            db.close();
          }
          refreshFacts.observerMutation = {
            stage: 'real after-tools raw task read; before final source-origin revalidation',
            toolTaskId: Number(task.id),
          };
        }
        return task;
      });
    }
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
    if (kind === 'stop' || kind === 'source-drift' || kind === 'origin-tamper') {
      const result = await guarded(run);
      if (kind === 'stop' || kind === 'source-drift') expect(result.status).not.toBe('completed');
      else expect(result.status).toBe('completed');
      expect(wires).toHaveLength(1);
      if (kind === 'origin-tamper')
        await expect(host.ports.readNativeWorkbenchMessage!(a)).rejects.toThrow(
          'workbench-message-payload-conflict',
        );
      else {
        for (const message of [a, b])
          expect(await host.ports.readNativeWorkbenchMessage!(message)).toMatchObject({
            state: 'recovery',
            reason: 'aborted',
          });
        const db = new Database(path.join(root, '.closure/runtime/pi-durable.sqlite'), {
          readonly: true,
        });
        try {
          for (const message of [a, b]) {
            const rows = db
              .prepare('SELECT id,record FROM submissions WHERE conversation_id=? AND request_id=?')
              .all(Number(target!.conversationId), `workbench-input:${message.id}`) as Array<{
              id: number;
              record: string;
            }>;
            expect(rows).toHaveLength(1);
            const native = JSON.parse(rows[0].record);
            expect(native).toMatchObject({
              id: rows[0].id,
              requestId: `workbench-input:${message.id}`,
              type: 'input',
              status: 'unanswered',
              reason: 'aborted',
            });
            expect(native.answer).toBeUndefined();
            const receipt = await host.ports.readNativeWorkbenchMessage!(message);
            expect(receipt.admittedAttemptId).toBeUndefined();
            expect(receipt.answerEntryId).toBeUndefined();
          }
          expect(db.prepare('SELECT * FROM closure_pi_attempts').all()).toHaveLength(1);
        } finally {
          db.close();
        }
      }
      return;
    }
    if (kind.startsWith('refresh-') || kind === 'tool-selection-refusal') {
      const result = await guarded(run);
      expect(result.status).toBe('completed');
      if (result.status !== 'completed') throw new Error('TEST expected completed original');
      expect(wires).toHaveLength(1);
      if (kind === 'refresh-configure-failure') expect(refreshFacts.configurationFailures).toBe(1);
      if (kind === 'refresh-authority-failure')
        expect(fixture.reports).toContainEqual(
          expect.objectContaining({
            error: expect.objectContaining({
              message: `turn-stale-input: input revision ${target!.inputRevision + 1} != expected ${target!.inputRevision}`,
            }),
          }),
        );
      for (const message of [a, b])
        expect(await host.ports.readNativeWorkbenchMessage!(message)).toMatchObject({
          state: 'recovery',
        });
      const db = new Database(path.join(root, '.closure/runtime/pi-durable.sqlite'), {
        readonly: true,
      });
      try {
        const original = JSON.parse(
          (
            db
              .prepare('SELECT record FROM submissions WHERE conversation_id=? AND request_id=?')
              .get(Number(target!.conversationId), input.requestId) as {
              record: string;
            }
          ).record,
        );
        expect(original).toMatchObject({
          requestId: input.requestId,
          status: 'done',
          answer: Number(result.answerEntryId),
        });
        const answer = JSON.parse(
          (
            db.prepare('SELECT record FROM entries WHERE id=?').get(original.answer) as {
              record: string;
            }
          ).record,
        );
        expect(answer.kind).toBe('pi.assistant');
        expect(answer.model[0]).toMatchObject({
          stopReason: 'stop',
          content: [{ type: 'text', text: 'TEST answer 1' }],
        });
        const rows = db
          .prepare(
            'SELECT status,usage_json FROM closure_pi_attempts ORDER BY admitted_at_ms,attempt_id',
          )
          .all() as Array<{ status: string; usage_json: string | null }>;
        expect(rows[0].status).toBe('settled');
        expect(JSON.parse(rows[0].usage_json!).totalTokens).toBe(11);
        const nativeTasks = (
          db.prepare('SELECT record FROM tasks ORDER BY id').all() as Array<{ record: string }>
        ).map((row) => JSON.parse(row.record));
        const failures = nativeTasks.filter(
          (task) =>
            task.kind === 'pi.generation' &&
            task.state.outcome?.status === (nonExternal ? 'faulted' : 'failed'),
        );
        expect(failures).toHaveLength(1);
        const reason = failures[0].state.outcome.error.message;
        if (kind === 'refresh-authority-failure')
          expect(reason).toMatch(
            /tool-error-rounds:required-request-evidence-missing|workbench-input-stale-input/,
          );
        else
          expect(reason).toContain(
            kind === 'refresh-resolver-failure'
              ? 'TEST real resolver refusal'
              : kind === 'refresh-configure-failure'
                ? 'TEST actual configure refusal'
                : 'tool-refresh',
          );
      } finally {
        db.close();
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
    if (changingTools) {
      expect(wires[0].tools?.map((tool) => tool.function.name)).toEqual([spec.id, secondSpec.id]);
      expect(wires[1].tools?.map((tool) => tool.function.name)).toEqual([secondSpec.id]);
    }
    if (kind === 'late-natural')
      expect(refreshFacts.late).toMatchObject({
        stage: 'actual onYield after all afterResponse hooks, before native finalization',
        inboxInputsBefore: [],
      });
    if (kind === 'round-meter') {
      // maxRounds and completed assistant responses are observations, not admission policy (hostKernel.ts).
      third.resolve();
      const result = await guarded(run);
      expect(result.status).toBe('completed');
      if (result.status !== 'completed') throw new Error('TEST expected completed original');
      expect(wires).toHaveLength(2);
      for (const message of [a, b])
        expect(await host.ports.readNativeWorkbenchMessage!(message)).toMatchObject({
          state: 'responded',
        });
      const db = new Database(path.join(root, '.closure/runtime/pi-durable.sqlite'), {
        readonly: true,
      });
      try {
        const attempts = db
          .prepare(
            'SELECT status,usage_json FROM closure_pi_attempts ORDER BY admitted_at_ms,attempt_id',
          )
          .all() as Array<{ status: string; usage_json: string }>;
        expect(attempts.map((attempt) => attempt.status)).toEqual(['settled', 'settled']);
        expect(attempts.map((attempt) => JSON.parse(attempt.usage_json).totalTokens)).toEqual([
          11, 11,
        ]);
      } finally {
        db.close();
      }
      return;
    }
    if (kind === 'observer-drift') {
      third.resolve();
      const result = await guarded(run);
      expect(result.status).toBe('completed');
      if (result.status !== 'completed') throw new Error('TEST expected completed original');
      expect(wires).toHaveLength(2);
      expect(toolCount).toBe(2);
      expect(refreshFacts.observerScans).toBe(1);
      expect(refreshFacts.observerMutation).toMatchObject({
        stage: 'real after-tools raw task read; before final source-origin revalidation',
      });
      await expect(host.ports.readNativeWorkbenchMessage!(a)).rejects.toThrow(
        'workbench-message-payload-conflict',
      );
      expect(await host.ports.readNativeWorkbenchMessage!(b)).toMatchObject({ state: 'recovery' });
      const db = new Database(path.join(root, '.closure/runtime/pi-durable.sqlite'), {
        readonly: true,
      });
      try {
        const records = (
          db.prepare('SELECT record FROM entries ORDER BY id').all() as Array<{ record: string }>
        ).map((row) => JSON.parse(row.record));
        const results = records.filter((entry) => entry.kind === 'pi.tool-result');
        expect(results).toHaveLength(2);
        expect(results.map((entry) => entry.model[0].toolCallId)).toEqual([
          'observe-a',
          'observe-b',
        ]);
        expect(results.map((entry) => entry.model[0].content)).toEqual(
          Array(2).fill([{ type: 'text', text: 'TEST readonly native result' }]),
        );
        const attempts = db
          .prepare('SELECT status,usage_json FROM closure_pi_attempts')
          .all() as Array<{ status: string; usage_json: string }>;
        expect(attempts.map((attempt) => attempt.status)).toEqual(['settled', 'settled']);
        expect(attempts.map((attempt) => JSON.parse(attempt.usage_json).totalTokens)).toEqual([
          11, 11,
        ]);
        for (const message of [a, b]) {
          const native = JSON.parse(
            (
              db
                .prepare('SELECT record FROM submissions WHERE request_id=?')
                .get(`workbench-input:${message.id}`) as { record: string }
            ).record,
          );
          expect(native).toMatchObject({
            status: 'unanswered',
            reason: 'domain-wait',
            detail: 'tool-error-rounds:workbench-input-origin-unsupported',
          });
        }
      } finally {
        db.close();
      }
      return;
    }
    const toolMessages = wires[1].messages.filter((m) => m.role === 'tool');
    if (kind === 'generation' || kind === 'repeated-tools' || kind === 'no-policy') {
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
    if (kind === 'repeated-tools' || kind === 'no-policy') {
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
    if (kind === 'all-error') {
      third.resolve();
      const result = await guarded(run);
      expect(result.status).toBe('completed');
      if (result.status !== 'completed') throw new Error('TEST expected completed original');
      expect(wires).toHaveLength(4);
      expect(toolCount).toBe(3);
      const db = new Database(path.join(root, '.closure/runtime/pi-durable.sqlite'), {
        readonly: true,
      });
      try {
        const submissions = db.prepare('SELECT record FROM submissions ORDER BY id').all();
        const original = (submissions as Array<{ record: string }>)
          .map((row) => JSON.parse(row.record))
          .filter((row) => row.requestId === input.requestId);
        expect(original).toHaveLength(1);
        expect(original[0]).toMatchObject({
          type: 'input',
          status: 'done',
          answer: Number(result.answerEntryId),
        });
        expect(original[0].reason).toBeUndefined();
        for (const message of [a, b]) {
          const rows = (submissions as Array<{ record: string }>)
            .map((row) => JSON.parse(row.record))
            .filter((row) => row.requestId === `workbench-input:${message.id}`);
          expect(rows).toHaveLength(1);
          expect(rows[0]).toMatchObject({
            type: 'input',
            status: 'unanswered',
            reason: 'domain-wait',
            detail: 'writer-tool-errors:three-consecutive-rounds',
          });
        }
        assertCommittedErrorRounds(db, 3, 3, 4, input.requestId);

        const evidence = process.env.MIXED_HTTP_EVIDENCE;
        if (evidence) {
          mkdirSync(evidence, { recursive: true });
          writeFileSync(
            path.join(evidence, 'all-error-counter.json'),
            JSON.stringify({ result, wires, toolCount, submissions, events: nativeEvents }),
          );
        }
      } finally {
        db.close();
      }
      return;
    }
    const target2 = await host.ports.readNativeWorkbenchTarget!({
      projectPath: root,
      sessionId: 'main',
    });
    const c = { id: 'TEST-three', target: target2!, text: 'TEST Third condition.' };
    expect(target2?.attemptId).not.toBe(target?.attemptId);
    expect(await host.ports.sendNativeWorkbenchMessage!(c)).toMatchObject({ state: 'queued' });
    const activePage = await host.ports.listNativeWorkbenchMessages!(view);
    expect(activePage.messages.map((item) => item.input.id)).toEqual([c.id, b.id, a.id]);
    expect(activePage.messages.map((item) => item.receipt?.state)).toEqual([
      'queued',
      'admitted',
      'admitted',
    ]);
    third.resolve();
    secondBatch.resolve();
    const final = await guarded(run);
    if (kind === 'cross-errors') {
      expect(wires).toHaveLength(3);
      expect(toolCount).toBe(1);
      const db = new Database(path.join(root, '.closure/runtime/pi-durable.sqlite'), {
        readonly: true,
      });
      try {
        expect(final).toEqual({
          status: 'error',
          error: 'unanswered: domain-wait: writer-tool-errors:three-consecutive-rounds',
        });
        for (const requestId of [
          input.requestId,
          ...[a, b, c].map((message) => `workbench-input:${message.id}`),
        ]) {
          const rows = db
            .prepare('SELECT record FROM submissions WHERE request_id=?')
            .all(requestId) as Array<{ record: string }>;
          expect(rows).toHaveLength(1);
          expect(JSON.parse(rows[0].record)).toMatchObject({
            requestId,
            type: 'input',
            status: 'unanswered',
            reason: 'domain-wait',
            detail: 'writer-tool-errors:three-consecutive-rounds',
          });
        }
        assertCommittedErrorRounds(db, 3, 5, 3, input.requestId);
      } finally {
        db.close();
      }
      return;
    }
    expect(final).toMatchObject({ status: 'completed' });
    expect(wires).toHaveLength(kind === 'natural-predecessor' ? 4 : 3);
    if (changingTools) expect(wires[2].tools ?? []).toEqual([]);
    expect(wires[2].messages.filter((m) => m.content === c.text)).toHaveLength(1);
    if (kind === 'repeated-tools' || kind === 'no-policy') {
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
    const finalPage = await host.ports.listNativeWorkbenchMessages!(view);
    expect(finalPage.messages.map((item) => item.input.id)).toEqual([c.id, b.id, a.id]);
    expect(finalPage.messages.every((item) => item.receipt?.state === 'responded')).toBe(true);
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
      const bindings = db.prepare('SELECT * FROM closure_pi_bindings').all();
      expect(bindings).toHaveLength(4);
      expect(
        bindings.filter((row) => (row as { request_id: string }).request_id === input.requestId),
      ).toHaveLength(1);
      const submissions = (
        db.prepare('SELECT record FROM submissions ORDER BY id').all() as Array<{ record: string }>
      ).map((row) => JSON.parse(row.record));
      const original = submissions.filter((row) => row.requestId === input.requestId);
      expect(original).toHaveLength(1);
      const rootEntry = original[0].entry;
      const memos = nativeRequestTasks.map((row) => row.memos?.['closure.tool-error-origin']);
      expect(memos).toHaveLength(kind === 'natural-predecessor' ? 4 : 3);
      if (kind === 'no-policy') expect(memos.every((memo) => memo === undefined)).toBe(true);
      else {
        expect(Object.keys(memos[0])).toHaveLength(6);
        expect(
          memos.every(
            (memo) =>
              memo.inputEntryId === rootEntry &&
              memo.submissionId === original[0].id &&
              memo.requestId === input.requestId,
          ),
        ).toBe(true);
        expect(
          memos
            .slice(1)
            .every(
              (memo) =>
                memo.boundaryEntryId === memo.inputOrigin.inputs.at(-1).entryId &&
                memo.inputOrigin.rootEntryId === rootEntry,
            ),
        ).toBe(true);
      }
      expect(attempts).toHaveLength(kind === 'natural-predecessor' ? 4 : 3);
      expect(new Set(attempts.map((row) => row.attempt_id)).size).toBe(
        kind === 'natural-predecessor' ? 4 : 3,
      );
      expect(attempts.every((row) => row.status === 'settled')).toBe(true);
      expect(attempts.map((row) => JSON.parse(row.usage_json).totalTokens)).toEqual(
        Array(kind === 'natural-predecessor' ? 4 : 3).fill(11),
      );
      if (budgeted) {
        const holds = attempts.map((row) => JSON.parse(row.outcome_json).runBudget);
        expect(new Set(holds.map((hold) => hold.budgetRef)).size).toBe(1);
        expect(
          holds.every(
            (hold) =>
              hold.settledTokens === 11 &&
              hold.reservedTokens > 11 &&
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
              nativeRequestTasks,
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
    first.resolve();
    batch.resolve();
    third.resolve();
    secondBatch.resolve();
    const terminal = await run.then(
      (value) => ({ value }),
      (error) => ({ error: String(error) }),
    );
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
              nativeReports: fixture.reports,
              refreshFacts,
              rawRequests,
              wires,
              replies,
              nativeRequestTasks,
              nativeEvents,
              toolCount,
              terminal,
              attempts: db
                .prepare('SELECT * FROM closure_pi_attempts ORDER BY admitted_at_ms,attempt_id')
                .all(),
              tasks: db.prepare('SELECT id,record FROM tasks ORDER BY id').all(),
              submissions: db.prepare('SELECT id,record FROM submissions ORDER BY id').all(),
              bindings: db.prepare('SELECT * FROM closure_pi_bindings').all(),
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

it('native round scope natural MAIN A B successor C uses actual hooks and HTTP', async () =>
  scenario('natural-final', true));

it('native round scope repeated readonly tools retain exact pairs across A B and C', async () =>
  scenario('repeated-tools', true));
it('native round scope stop retains queued recovery with no successor wire', async () =>
  scenario('stop', true));
it('native round scope source drift retains queued recovery with no successor wire', async () =>
  scenario('source-drift', true));
it('native round scope damaged acceptance refuses original source proof before wire', async () =>
  scenario('origin-tamper', true));

it('native round scope keeps three committed all-error rounds after supplements', async () =>
  scenario('all-error', true));

it('native round scope queued author input preserves exact cancelled tool pairs', async () =>
  scenario('generation', true));

it('native round scope counts cancelled error rounds across both supplement boundaries', async () =>
  scenario('cross-errors', true));

// Actual registered project + native host reads. Deliberately damaged maps and
// missing storage are owned TEST fixture states; no HTTP dispatch is invoked.
it.each([
  'foreign-project',
  'bad-input',
  'duplicate-map',
  'missing-conversation',
  'missing-identity',
  'storage-failure',
] as const)('workbench read absence preserves failure for %s', async (fault) => {
  const root = mkdtempSync(path.join(tmpdir(), 'TEST-workbench-read-'));
  saveProject(root, createEmptyProjectDocument('TEST workbench read'));
  ensureProject({ name: 'TEST read', type: 'novel', localFingerprint: root, path: root });
  let identityAvailable = true;
  const identity = () => {
    const value = resolveProjectWorkIdentity(root);
    if (!value.ok || !identityAvailable) throw new Error('workbench-work-identity-unavailable');
    return value.identity;
  };
  const host = await openClosureDialogueHost({
    projectPath: root,
    resolveWorkIdentity: identity,
    resolveWorkbenchIdentity: identity,
    gateway: createGatewayModels(),
    resolveExternalModel: resolveModel,
  });
  hosts.push(host);
  const view = { projectPath: root, sessionId: 'main' };
  expect(await host.ports.listNativeWorkbenchMessages!(view)).toEqual({ messages: [] });
  const db = new Database(path.join(root, '.closure/runtime/pi-durable.sqlite'));
  try {
    if (fault === 'duplicate-map' || fault === 'missing-conversation') {
      db.prepare(
        'INSERT INTO closure_pi_session_map(project_path,map_kind,business_id,conversation_id,created_at_ms) VALUES(?,?,?,?,?)',
      ).run(root, 'session', 'main', '900001', 0);
      if (fault === 'duplicate-map')
        db.prepare(
          'INSERT INTO closure_pi_session_map(project_path,map_kind,business_id,conversation_id,created_at_ms) VALUES(?,?,?,?,?)',
        ).run(root, 'child', 'main', '900002', 0);
    }
    if (fault === 'storage-failure')
      db.exec('ALTER TABLE closure_pi_session_map RENAME TO TEST_unavailable_session_map');
  } finally {
    db.close();
  }
  if (fault === 'missing-identity') identityAvailable = false;
  const raw =
    fault === 'foreign-project'
      ? { ...view, projectPath: path.join(root, 'foreign-work') }
      : fault === 'bad-input'
        ? { ...view, extra: true }
        : view;
  const expected =
    fault === 'foreign-project'
      ? 'workbench-wrong-project'
      : fault === 'duplicate-map'
        ? 'workbench-session-not-found'
        : fault === 'missing-conversation'
          ? 'workbench-conversation-not-found'
          : fault === 'missing-identity'
            ? 'workbench-work-identity-unavailable'
            : fault === 'storage-failure'
              ? 'no such table'
              : undefined;
  for (const read of [host.ports.readNativeWorkbench!, host.ports.listNativeWorkbenchMessages!]) {
    if (expected) await expect(read(raw)).rejects.toThrow(expected);
    else await expect(read(raw)).rejects.toThrow();
  }
});

// Discriminating lifecycle control: same full imports, zero native host/HTTP fixtures.
it('native round lifecycle import-only control', () => {
  expect(hosts).toHaveLength(0);
  expect(servers).toHaveLength(0);
  expect(cleanup).toHaveLength(0);
  expect(handlerFailures).toHaveLength(0);
});

it('native late onYield intake closes the finalization window on actual HTTP', async () =>
  scenario('late-natural', true));

it('native natural refresh changes exact advertised successor tools', async () =>
  scenario('tool-selection', true));

it('native natural refresh refuses an ungranted changed tool definition', async () =>
  scenario('tool-selection-refusal', true));

it('native completed answer is metered before actual resolver refusal', async () =>
  scenario('refresh-resolver-failure', true));

it('native completed answer is metered before actual configuration refusal', async () =>
  scenario('refresh-configure-failure', true));

it('native completed answer is metered before actual current authority refusal', async () =>
  scenario('refresh-authority-failure', true));

it('native natural refresh retains committed round limit accounting', async () =>
  scenario('round-meter', true));

it('native multi-input after-tools observer revalidates real drift before another HTTP', async () =>
  scenario('observer-drift', true));

it('native prepared successor natural answer qualifies the later error suffix', async () =>
  scenario('natural-predecessor', true));

it('native dynamic tools without error policy retain real preparation proof', async () =>
  scenario('no-policy', true));
