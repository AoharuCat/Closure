// Real production installer, native author question/answer, HTTP generations and scene-plan writer.
// Only TEST provider responses/usage, precheck, model configuration and private-home seams are controlled.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, loadProject, saveProject } from '../../main/sync';
import {
  creativeBriefSchema,
  episodeOutlinesSchema,
  projectDocumentSchema,
  sceneGraphSchema,
  slotAssignmentSchema,
  type ModelConfig,
  type PiNativePreparationWitness,
} from '@closure/shared-contracts';
const fixture = await vi.hoisted(async () => {
  const fs = await import('node:fs'),
    p = await import('node:path'),
    os = await import('node:os');
  return {
    home: fs.mkdtempSync(p.join(os.tmpdir(), 'TEST-plan-continuation-home-')),
    config: undefined as ModelConfig | undefined,
  };
});
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const homedir = () => fixture.home;
  return { ...actual, homedir, default: { ...actual, homedir } };
});
vi.mock('electron', () => ({
  app: { getPath: () => fixture.home, isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn() },
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => fixture.config,
}));
vi.mock('../../main/ipc/clientIdentity', () => ({
  computeClientUserAgent: () => 'TEST-plan-continuation/1',
}));
vi.mock('../../../../agent/src/skill/discovery', () => ({ discoverSkills: vi.fn(async () => []) }));

import { createWorkflowRuntime } from '../../../../agent/src/runtime/workflow';
import { setTaskSlotResolver } from '../../../../agent/src/runtime/taskModelRouting';
import type { GenerateFn } from '../../../../agent/src/nodes/llm-node';
import { evictSession, flushSessionTranscript } from '../../../../agent/src/agent/session';
import { closeDb as closeAgentDb } from '../../../../agent/src/agent/persistence';
import { registerBuiltinTools } from '../../../../agent/src/tool/builtin';
import { registry } from '../../../../agent/src/tool/registry';
import { setExecuteToolFn, type ExecuteToolFn } from '../../../../agent/src/tool/remote';
import {
  __clearGatewayServicesForTest,
  getGatewayServices,
} from '../../../../agent/src/gateway/seam';
import { SHELL_EFFECT_EVIDENCE_ADAPTER, type ToolResult } from '../../../../agent/src/types';
import { closeDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { installToolGatewayShellCore } from '../../main/ipc/toolGatewayInstall';
import '../../main/ipc/modelGatewayIpc';
import { handleToolExecute } from '../../main/ipc/toolExecution';
import {
  closeAllDialogueHosts,
  closeDialogueHostsForProject,
  nativeDialoguePorts,
  prepareOrdinaryAuthorRunPlan,
} from '../../main/runtime/piDurable/dialogueHostRegistry';
import { currentNativePreparationWitness } from '@closure/pi-runtime-host/runtime/piDurable/nativePreparationWitness';
import {
  NATIVE_TOOL_PRODUCER_REVISION,
  nativeSourceHash,
  nativeToolSessionId,
  parseNativeToolProducer,
} from '../../main/runtime/piDurable/nativeOperationTool';
import { readSessionPresentationHistory } from '@closure/pi-runtime-host/runtime/piDurable/sessionPresentationHistory';
import { authorCarrier } from '../../../../../../packages/shared-contracts/tests/narrative-time/author-fixtures';
import { exactLoopbackFetch, listenLoopback, terminalTurn } from './ownerScopeBindingFixture';
import { finishAuthorityFixture } from './ordinaryAuthorityFixture';
import { rmBestEffort } from '../rmBestEffort';

type Obj = Record<string, unknown>;
type Observation = {
  id: string;
  params: Obj;
  context: Parameters<ExecuteToolFn>[2];
  result: ToolResult;
};
type Sabotage = 'none' | 'missing-evidence' | 'unregistered-adapter';
const model = { keyId: 'TEST-plan-continuation', modelId: 'TEST-finite-http' };
const physicalFetch = globalThis.fetch;
const roots: string[] = [],
  restores: Array<() => unknown> = [];
let server: Server | undefined, abort: AbortController | undefined, sessionId: string | undefined;
let running: ReturnType<typeof terminalTurn> | undefined, caseWork: Promise<void> | undefined;
const joins: Promise<unknown>[] = [],
  httpErrors: unknown[] = [];

function object(value: unknown): Obj {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('TEST expected actual object');
  return value as Obj;
}
function objects(value: unknown): Obj[] {
  if (!Array.isArray(value)) throw new Error('TEST expected actual array');
  return value.map(object);
}
function parsed(value: unknown): Obj {
  if (typeof value !== 'string') throw new Error('TEST expected actual JSON text');
  return object(JSON.parse(value));
}

afterEach(async () => {
  const errors: unknown[] = [];
  const attempt = async (work: () => unknown) => {
    try {
      await work();
    } catch (error) {
      errors.push(error);
    }
  };
  abort?.abort();
  server?.closeAllConnections();
  await attempt(async () => {
    if (running) await running;
  });
  // Join the test's own asynchronous body before restoring its globals or closing its host.
  if (caseWork) await Promise.allSettled([caseWork]);
  if (server) {
    const owned = server;
    await attempt(
      () =>
        new Promise<void>((resolve, reject) => {
          owned.close((error) => (error ? reject(error) : resolve()));
          owned.closeAllConnections();
        }),
    );
  }
  for (const result of await Promise.allSettled(joins.splice(0)))
    if (result.status === 'rejected') errors.push(result.reason);
  if (sessionId) {
    const owned = sessionId;
    await attempt(() => flushSessionTranscript(owned));
    await attempt(() => evictSession(owned));
  }
  for (const root of roots.splice(0)) {
    const beforeClose = errors.length;
    await attempt(() => closeDialogueHostsForProject(root));
    await attempt(() => closeAgentDb(root));
    await attempt(() => revokePath(root));
    await attempt(() => closeDb());
    if (errors.length === beforeClose) await attempt(() => rmBestEffort(root));
  }
  errors.push(...httpErrors.splice(0));
  await finishAuthorityFixture(errors, () => undefined, [
    ...restores.splice(0),
    () => setExecuteToolFn(undefined),
    () => setTaskSlotResolver(undefined),
    () => __clearGatewayServicesForTest(),
    () => {
      fixture.config = undefined;
      server = undefined;
      abort = undefined;
      sessionId = undefined;
      running = undefined;
      caseWork = undefined;
    },
    () => vi.unstubAllGlobals(),
    () => vi.restoreAllMocks(),
  ]);
}, 30_000);
afterAll(async () => {
  await closeAllDialogueHosts();
  rmBestEffort(fixture.home);
}, 30_000);

async function scenario(sabotage: Sabotage) {
  const root = mkdtempSync(path.join(tmpdir(), 'TEST-plan-continuation-'));
  roots.push(root);
  allowPath(root);
  const document = createEmptyProjectDocument('TEST native plan continuation', 'novel');
  document.creative_brief = creativeBriefSchema.parse({
    rawRequirement: 'TEST one authorized plan replace, then continue.',
  });
  document.episode_outlines = episodeOutlinesSchema.parse([
    { id: 'episode', index: 0, title: 'TEST chapter', chapterId: 'chapter' },
  ]);
  document.novel = {
    chapters: [
      {
        id: 'chapter',
        title: 'TEST chapter',
        sort_order: 0,
        status: 'draft',
        sections: [{ id: 'section', sort_order: 0, content_file: 'chapters/chapter.md' }],
      },
    ],
    story_decisions: [],
  };
  document.scene_graph = sceneGraphSchema.parse({ nodes: [], edges: [], lines: [] });
  mkdirSync(path.join(root, 'chapters'));
  const prose = 'TEST unchanged prose.\n';
  writeFileSync(path.join(root, 'chapters/chapter.md'), prose);
  saveProject(root, projectDocumentSchema.parse(document));
  ensureProject({ name: document.meta.name, type: 'novel', localFingerprint: root, path: root });
  mkdirSync(path.join(root, '.closure'), { recursive: true });
  writeFileSync(
    path.join(root, '.closure/model-hard-limits.json'),
    JSON.stringify({
      schemaVersion: 1,
      models: {
        [model.keyId]: {
          version: 1,
          contextWindow: 32768,
          maxOutputTokens: 4096,
          provenance: 'TEST synthetic finite HTTP contract',
        },
      },
    }),
  );
  const file = path.join(root, 'project.yaml'),
    original = readFileSync(file);
  const priorTools = registry.all();
  restores.push(() => {
    registry.__clearForTest();
    for (const tool of priorTools) registry.register(tool);
  });
  registerBuiltinTools();
  const selected = [
    'discover_tools',
    'inspect_plot',
    'workbench_request_execution',
    'scene_graph_read',
    'scene_graph_update',
  ].map((id) => {
    const tool = registry.get(id);
    if (!tool) throw new Error(`TEST builtin missing: ${id}`);
    return tool;
  });
  registry.__clearForTest();
  for (const tool of selected) registry.register(tool);
  const previousEnv = {
    gateway: process.env.CLOSURE_TOOL_GATEWAY,
    durable: process.env.CLOSURE_DURABLE_RUNS,
  };
  restores.push(() => {
    for (const [key, value] of [
      ['CLOSURE_TOOL_GATEWAY', previousEnv.gateway],
      ['CLOSURE_DURABLE_RUNS', previousEnv.durable],
    ]) {
      if (value === undefined) delete process.env[key!];
      else process.env[key!] = value;
    }
  });
  delete process.env.CLOSURE_TOOL_GATEWAY;
  delete process.env.CLOSURE_DURABLE_RUNS;
  __clearGatewayServicesForTest();
  expect(getGatewayServices()).toBeNull();
  installToolGatewayShellCore();
  expect(getGatewayServices()).toMatchObject({ gatewayMode: 'legacy', durableMode: 'record' });

  const observations: Observation[] = [],
    wires: Array<{ step: number; witness: PiNativePreparationWitness; reportedTokens: number }> =
      [];
  let originalWireInput: unknown;
  let questionReady!: () => void;
  const ready = new Promise<void>((resolve) => {
    questionReady = resolve;
  });
  setExecuteToolFn(async (id, params, context) => {
    if (id === 'scene_graph_read' || id === 'scene_graph_update') {
      const ref = context.nativeTurnReference!;
      const scope = await nativeDialoguePorts.readNativeReadContext!({
        projectPath: root,
        sessionId: ref.sessionId!,
        originalRequestId: ref.originalRequestId,
        source: 'ordinary',
        toolOccurrence: ref.toolOccurrence,
      });
      expect(scope.status).toBe('qualified');
      if (scope.status !== 'qualified') throw new Error('TEST live native author scope missing');
      expect(scope.context).toMatchObject({
        workId: document.meta.id,
        sessionId: ref.sessionId,
        originalRequestId: ref.originalRequestId,
        h: { kind: 'whole-book-author-plan' },
        pov: { kind: 'author' },
        provenance: {
          source: 'native-question',
          questionEntryId: expect.any(String),
          answerEntryId: expect.any(String),
        },
      });
    }
    const result = await handleToolExecute({ toolId: id, params: object(params), ...context });
    observations.push({ id, params: object(params), context, result });
    if (id === 'workbench_request_execution') questionReady();
    if (id !== 'scene_graph_update' || sabotage === 'none') return result;
    // Controlled sabotage AFTER one real handler write; never forge a successful receipt or replay.
    expect(result.effectEvidence?.adapter).toBe(SHELL_EFFECT_EVIDENCE_ADAPTER);
    return {
      ...result,
      effectEvidence:
        sabotage === 'missing-evidence'
          ? undefined
          : { ...result.effectEvidence!, adapter: 'TEST-unregistered-adapter' },
    };
  });
  const toolText = (body: Obj, callId: string) => {
    const matching = objects(body.messages).filter(
      (message) => message.role === 'tool' && message.tool_call_id === callId,
    );
    expect(matching).toHaveLength(1);
    return matching[0].content;
  };
  server = createServer((request, response) => {
    const work = (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      expect(request.url).toBe('/v1/chat/completions');
      const body = parsed(Buffer.concat(chunks).toString('utf8'));
      expect(body.model).toBe(model.modelId);
      expect(body.max_tokens).toBe(4096);
      const step = wires.length + 1;
      expect(step).toBeLessThanOrEqual(5);
      const witness = currentWitnesses[step - 1];
      expect(witness).toBeDefined();
      let name: string | undefined, params: unknown;
      if (step === 1) {
        const inputs = objects(body.messages).filter((message) => message.role === 'user');
        expect(inputs).toHaveLength(1);
        originalWireInput = inputs[0].content;
        expect(originalWireInput).toEqual(
          expect.stringContaining(
            'TEST replace the author calendar once, ask me first, then finish.',
          ),
        );
        const authority = await nativeDialoguePorts.readNativeWorkbench!({
          projectPath: root,
          sessionId: sessionId!,
        });
        expect(authority).toMatchObject({
          workId: document.meta.id,
          state: 'discussion',
          sessionId,
        });
        name = 'workbench_request_execution';
        params = {
          id: 'TEST-plan-question',
          text: 'TEST approve this original plan replace.',
          expectedRevision: authority!.revision,
          scope: {
            taskId: 'not-a-model-grant',
            goal: 'TEST replace author calendar once',
            targets: [{ domain: 'field', id: 'scene_graph' }],
            toolIds: ['scene_graph_update'],
            termination: { kind: 'task', taskId: 'not-a-model-grant' },
          },
          readContextChoice: {
            episodeId: 'episode',
            selection: { version: 1, hBoundary: 'whole-book-author-plan', pov: 'author' },
          },
        };
      } else if (step === 2) {
        expect(parsed(toolText(body, 'TEST-call-1'))).toMatchObject({
          state: 'execution',
          sessionId,
          grant: {
            questionId: 'TEST-plan-question',
            questionEntryId: expect.any(String),
            answerEntryId: expect.any(String),
          },
        });
        name = 'discover_tools';
        params = { toolIds: ['scene_graph_update'] };
      } else if (step === 3) {
        name = 'inspect_plot';
        params = { mode: 'scene_graph', authorPlans: true };
      } else if (step === 4) {
        const actual = parsed(toolText(body, 'TEST-call-3'));
        expect(actual.sourceBasis).toMatchObject({ work: { workId: document.meta.id } });
        expect(actual).not.toHaveProperty('narrativeTime');
        expect(actual.scenes).toEqual([]);
        const read = observations.filter((item) => item.id === 'scene_graph_read');
        expect(read).toHaveLength(1);
        expect(read[0].result.metadata).toMatchObject({ type: 'author_time_plan_read', ok: true });
        expect(toolText(body, 'TEST-call-3')).toBe(read[0].result.output);
        name = 'scene_graph_update';
        params = {
          actions: [],
          planChange: {
            expectedSource: actual.sourceBasis,
            operation: { kind: 'replace', next: authorCarrier(document.meta.id), bindings: [] },
          },
        };
      } else {
        expect(sabotage).toBe('none');
        const writes = observations.filter((item) => item.id === 'scene_graph_update');
        expect(writes).toHaveLength(1);
        expect(toolText(body, 'TEST-call-4')).toBe(writes[0].result.output);
        expect(writes[0].result.metadata).toMatchObject({
          ok: true,
          status: 'committed',
          nativeChapterSourceMutation: expect.any(Object),
        });
      }
      if (name)
        expect(
          objects(body.tools).filter((tool) => object(tool.function).name === name),
        ).toHaveLength(1);
      // Finite TEST reports exercise actual native reservation/settlement, not inference-cost measurement.
      const usage = {
        prompt_tokens: 100 + step,
        completion_tokens: 10 + step,
        total_tokens: 110 + 2 * step,
      };
      wires.push({ step, witness, reportedTokens: usage.total_tokens });
      const frame = {
        id: `TEST-response-${step}`,
        model: model.modelId,
        usage,
        choices: [
          {
            index: 0,
            delta: name
              ? {
                  tool_calls: [
                    {
                      index: 0,
                      id: `TEST-call-${step}`,
                      type: 'function',
                      function: { name, arguments: JSON.stringify(params) },
                    },
                  ],
                }
              : { content: 'TEST completed after the actual committed tool result.' },
            finish_reason: name ? 'tool_calls' : 'stop',
          },
        ],
      };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`);
    })().catch((error) => {
      httpErrors.push(error);
      if (!response.headersSent) response.writeHead(500);
      response.end('TEST fixture error retained');
    });
    joins.push(work);
  });
  server.on('connection', (socket) => {
    joins.push(new Promise<void>((resolve) => socket.once('close', () => resolve())));
  });
  await listenLoopback(server);
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('TEST loopback address missing');
  const endpoint = `http://127.0.0.1:${address.port}`,
    loopbackFetch = exactLoopbackFetch(endpoint, physicalFetch);
  const currentWitnesses: PiNativePreparationWitness[] = [];
  vi.stubGlobal('fetch', ((input, init) => {
    const witness = currentNativePreparationWitness();
    if (!witness) throw new Error('TEST native preparation witness missing');
    currentWitnesses.push({ ...witness });
    return loopbackFetch(input, init);
  }) satisfies typeof fetch);
  fixture.config = {
    keys: [
      {
        id: model.keyId,
        name: 'TEST finite model',
        protocol: 'openai-compatible',
        baseUrl: endpoint,
        apiKey: 'TEST-no-provider',
        models: [
          { id: model.modelId, alias: 'TEST finite model', capability: 'text', enabled: true },
        ],
      },
    ],
  };
  setTaskSlotResolver((slot) =>
    slot === 'dialogue'
      ? slotAssignmentSchema.parse({ ...model, thinking: 'off' })
      : slot === 'review-judge'
        ? { keyId: 'TEST-precheck', modelId: 'TEST-controlled' }
        : undefined,
  );
  const preflight: GenerateFn = async (_messages, system, tools, _signal, config) => {
    expect(system).toContain('真实性预检判断器');
    expect(tools).toEqual([]);
    expect(config?.taskType).toBe('research-precheck');
    return {
      content: JSON.stringify({
        suggestions: [
          {
            domain: 'TEST calendar',
            point: 'TEST one plan replace',
            covered: true,
            reason: 'TEST controlled precheck',
          },
        ],
      }),
      finishReason: 'stop',
    };
  };
  const runtime = createWorkflowRuntime({
    nativeDialogue: nativeDialoguePorts,
    generate: preflight,
  });
  const session = runtime.createSession({
    agentName: 'writer',
    projectPath: root,
    mode: 'discussion',
  });
  sessionId = session.id;
  abort = new AbortController();
  running = terminalTurn(
    runtime.streamMessage({
      sessionId,
      content: 'TEST replace the author calendar once, ask me first, then finish.',
      runPlan: prepareOrdinaryAuthorRunPlan(root),
      abortSignal: abort.signal,
      sendEvent: () => undefined,
    }),
  );
  await Promise.race([
    ready,
    running.then((result) => {
      throw new Error(`TEST expected native question: ${JSON.stringify(result)}`);
    }),
  ]);
  const owner = { projectPath: root, sessionId },
    authority = await nativeDialoguePorts.readNativeWorkbench!(owner);
  const question = authority!.question!,
    originalRef = observations.find((item) => item.id === 'workbench_request_execution')!.context
      .nativeTurnReference!;
  expect(question.proposedScope.taskId).toBe(originalRef.originalRequestId);
  expect(question.readContextQuestion!.choices).toHaveLength(1);
  expect(
    (
      await nativeDialoguePorts.readNativeReadContext!({
        ...owner,
        originalRequestId: originalRef.originalRequestId,
        source: 'ordinary',
      })
    ).status,
  ).toBe('unavailable');
  expect(readFileSync(file)).toEqual(original);
  // Real UI-shaped answer: native host answers the independent read question; no legacy readContext injection.
  await nativeDialoguePorts.answerNativeWorkbenchExecution!({
    ...owner,
    id: 'TEST-author-answer',
    questionId: question.id,
    text: 'TEST author approves only the original displayed task.',
    allow: true,
    scope: question.proposedScope,
    expectedRevision: authority!.revision,
  });
  const granted = await nativeDialoguePorts.readNativeWorkbench!(owner);
  expect(granted?.state).toBe('execution');
  expect(granted?.grant).not.toHaveProperty('readContext');
  await runtime.refreshWorkbenchAuthority(sessionId);
  runtime.resolveQuestion(sessionId, `workbench-execution:${question.id}`, {
    kind: 'write',
    text: 'TEST author approved.',
  });
  const result = await running;
  const history = await readSessionPresentationHistory({ ...owner, limit: 100 });
  expect(history.status).toBe('ok');
  if (history.status !== 'ok') throw new Error('TEST native history missing');
  const messages = history.entries.flatMap((entry) =>
    Array.isArray(entry.raw.model) ? objects(entry.raw.model) : [],
  );
  const actualResults = messages.filter(
    (message) => message.role === 'toolResult' && message.toolCallId === 'TEST-call-4',
  );
  expect(actualResults).toHaveLength(1);
  const disposition = object(actualResults[0].details).nativeLeafDisposition;
  process.stdout.write(
    `TEST_NATIVE_SCENE_PLAN_OBSERVED ${JSON.stringify({
      sabotage,
      providerRequests: wires.length,
      writerCalls: observations.filter((item) => item.id === 'scene_graph_update').length,
      disposition,
      resultStatus: result.status,
      error: result.status === 'rejected' ? String(result.error) : undefined,
      installedAdapters: getGatewayServices()?.applicationEvidenceAdapters ?? [],
    })}\n`,
  );
  expect(httpErrors).toEqual([]);
  expect(wires).toHaveLength(sabotage === 'none' ? 5 : 4);
  expect(currentWitnesses).toHaveLength(wires.length);
  expect(
    observations.filter((item) => item.id !== 'hindsight_read_summary').map((item) => item.id),
  ).toEqual([
    'workbench_request_execution',
    'workbench_read',
    'scene_graph_read',
    'scene_graph_update',
  ]);
  const writes = observations.filter((item) => item.id === 'scene_graph_update');
  expect(writes).toHaveLength(1);
  const write = writes[0];
  expect(readFileSync(file)).not.toEqual(original);
  const final = projectDocumentSchema.parse(loadProject(root));
  expect(final.scene_graph!.narrativeTime).toEqual(authorCarrier(document.meta.id));
  expect(readFileSync(path.join(root, 'chapters/chapter.md'), 'utf8')).toBe(prose);
  expect(actualResults[0].content).toEqual([{ type: 'text', text: write.result.output }]);
  if (sabotage === 'none') {
    expect(result.status, JSON.stringify(result)).toBe('fulfilled');
    expect(getGatewayServices()?.applicationEvidenceAdapters).toEqual([
      SHELL_EFFECT_EVIDENCE_ADAPTER,
    ]);
    expect(disposition).toMatchObject({
      status: 'confirmed',
      evidence: {
        kind: 'native-chapter-source-mutation',
        operation: { ...owner, originalRequestId: originalRef.originalRequestId },
        toolId: 'scene_graph_update',
        mutation: write.result.metadata!.nativeChapterSourceMutation,
      },
    });
    expect(messages.filter((message) => message.role === 'assistant').at(-1)!.content).toEqual([
      { type: 'text', text: 'TEST completed after the actual committed tool result.' },
    ]);
  } else {
    expect(result.status).toBe('rejected');
    if (result.status === 'rejected')
      expect(String(result.error)).toMatch(
        /tool-error-rounds:required-request-evidence-missing|native-chapter-source-occurrence-unsettled/,
      );
    expect(disposition).toEqual({ status: 'unknown' });
  }
  const usage = await nativeDialoguePorts.readNativeOperationUsage!({
    operation: { ...owner, originalRequestId: originalRef.originalRequestId },
  });
  const attempts = usage.byCallKey.flatMap((group) => group.attempts);
  for (const wire of wires) {
    const actual = attempts.filter((attempt) => attempt.attemptId === wire.witness.attemptId);
    expect(actual).toHaveLength(1);
    expect(actual[0]).toMatchObject({
      status: 'settled',
      heldTokens: 0,
      tokens: wire.reportedTokens,
    });
    expect(actual[0].reservedTokens).toBeGreaterThanOrEqual(wire.reportedTokens);
  }
  const db = new Database(path.join(root, '.closure/runtime/pi-durable.sqlite'), {
    readonly: true,
    fileMustExist: true,
  });
  try {
    const rows = db
      .prepare(
        "SELECT attempt_id,conversation_id,task_id,carrier_attempt,outcome_json FROM closure_pi_attempts WHERE phase='generation' AND status='settled' ORDER BY admitted_at_ms,attempt_id",
      )
      .all() as Array<{
      attempt_id: string;
      conversation_id: string;
      task_id: string;
      carrier_attempt: number;
      outcome_json: string;
    }>;
    expect(rows).toHaveLength(wires.length);
    const outcomes = rows.map((row) => parsed(row.outcome_json));
    const originalOrigin = object(outcomes[0].nativeInputOrigin);
    expect(originalOrigin).toMatchObject({
      requestId: originalRef.originalRequestId,
      conversationId: history.conversationId,
      inputEntryId: expect.any(Number),
      submissionId: expect.any(Number),
      bindingHash: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    const input = db
      .prepare('SELECT record FROM entries WHERE id=?')
      .get(originalOrigin.inputEntryId) as { record: string };
    expect(nativeSourceHash(parsed(input.record))).toBe(originalOrigin.inputEntryHash);
    expect(parsed(input.record)).toMatchObject({
      kind: 'pi.user',
      model: [{ role: 'user', content: originalWireInput }],
    });
    const binding = db
      .prepare(
        'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
      )
      .get(history.conversationId, originalRef.originalRequestId) as { binding_json: string };
    const originalBinding = parsed(binding.binding_json);
    expect(nativeSourceHash(originalBinding)).toBe(originalOrigin.bindingHash);
    const submission = db
      .prepare('SELECT record FROM submissions WHERE id=?')
      .get(originalOrigin.submissionId) as { record: string };
    expect(parsed(submission.record)).toMatchObject({
      requestId: originalRef.originalRequestId,
      entry: originalOrigin.inputEntryId,
      conversationId: Number(history.conversationId),
    });
    for (const wire of wires) {
      const matching = rows.filter((row) => row.attempt_id === wire.witness.attemptId);
      expect(matching).toHaveLength(1);
      const row = matching[0],
        outcome = parsed(row.outcome_json);
      expect(row).toMatchObject({
        conversation_id: wire.witness.conversationId,
        task_id: wire.witness.taskId,
        carrier_attempt: wire.witness.ordinal,
      });
      expect(outcome.nativeInputOrigin).toEqual({ ...originalOrigin, taskId: wire.witness.taskId });
      expect(outcome.runBudget).toMatchObject({
        budgetRef: object(originalBinding.runBudget).budgetRef,
        settledTokens: wire.reportedTokens,
        reservedTokens: 32768 + 4096,
        bound: {
          source: 'validated-hard-model-limits',
          contextWindow: 32768,
          maxOutputTokens: 4096,
        },
      });
    }
    const occurrences = db
      .prepare(
        "SELECT * FROM closure_pi_occurrences WHERE tool_id='scene_graph_update' AND origin='native-operation-tool'",
      )
      .all() as Array<{
      occurrence_key: string;
      session_id: string;
      tool_id: string;
      status: string;
      params_hash: string;
      manifest_revision: string;
      authority_json: string;
      result_json: string;
      evidence_json: string | null;
    }>;
    expect(occurrences).toHaveLength(1);
    const occurrence = occurrences[0],
      authority = parsed(occurrence.authority_json);
    const producer = parseNativeToolProducer(
      object(authority.revisions)[NATIVE_TOOL_PRODUCER_REVISION],
    );
    expect(producer).toMatchObject({
      operation: { ...owner, originalRequestId: originalRef.originalRequestId },
      conversationId: history.conversationId,
      toolId: 'scene_graph_update',
      params: write.params,
      paramsHash: nativeSourceHash(write.params),
      toolOccurrence: write.context.nativeTurnReference!.toolOccurrence,
      generationTaskId: Number(wires[3].witness.taskId),
    });
    expect(occurrence).toMatchObject({
      status: sabotage === 'none' ? 'confirmed' : 'unknown',
      occurrence_key: `${nativeToolSessionId(producer)}:leaf`,
      session_id: nativeToolSessionId(producer),
      params_hash: producer.paramsHash,
      manifest_revision: producer.manifestRevision,
    });
    expect(object(parsed(occurrence.result_json).metadata).nativeLeafDisposition).toEqual(
      disposition,
    );
    if (sabotage === 'none')
      expect(parsed(occurrence.evidence_json)).toEqual(object(disposition).evidence);
    const producerTask = db
      .prepare('SELECT record FROM tasks WHERE id=?')
      .get(producer.toolTaskId) as { record: string };
    const assistantId = Number(producer.toolOccurrence!.sourceMessageId.slice(3));
    expect(parsed(producerTask.record)).toMatchObject({
      kind: 'pi.tool',
      owner: producer.generationTaskId,
      input: { assistant: assistantId, callId: 'TEST-call-4' },
    });
    const assistant = db.prepare('SELECT record FROM entries WHERE id=?').get(assistantId) as {
      record: string;
    };
    expect(parsed(assistant.record)).toMatchObject({
      kind: 'pi.assistant',
      byTaskId: producer.generationTaskId,
      conversationId: Number(history.conversationId),
    });
    const call = objects(object(objects(parsed(assistant.record).model)[0]).content).filter(
      (part) => part.type === 'toolCall' && part.id === 'TEST-call-4',
    );
    expect(call).toHaveLength(1);
    expect(call[0]).toMatchObject({ name: 'scene_graph_update', arguments: write.params });
    const budgets = outcomes.map((outcome) => object(outcome.runBudget));
    expect(new Set(budgets.map((budget) => budget.budgetRef)).size).toBe(1);
    expect(
      budgets.every(
        (budget) =>
          typeof budget.reservedTokens === 'number' && typeof budget.settledTokens === 'number',
      ),
    ).toBe(true);
    if (sabotage === 'none') {
      expect(usage).toMatchObject({
        complete: true,
        calls: 5,
        hasUnknown: false,
        heldTokens: 0,
        totalTokens: wires.reduce((sum, wire) => sum + wire.reportedTokens, 0),
      });
    }
  } finally {
    db.close();
  }
  process.stdout.write(
    `TEST_NATIVE_SCENE_PLAN_CONTINUATION ${JSON.stringify({
      sabotage,
      providerRequests: wires.length,
      writerCalls: 1,
      disposition,
      accounting: usage,
      usagePolicy: 'TEST synthetic provider-reported tokens, not real inference/cost',
    })}\n`,
  );
}

it('default production installer confirms one native plan replace and admits its exact successor generation', () => {
  caseWork = scenario('none');
  return caseWork;
}, 60_000);
it('missing handler application evidence keeps the new native write unknown and blocks continuation without replay', () => {
  caseWork = scenario('missing-evidence');
  return caseWork;
}, 60_000);
it('an unregistered adapter keeps the new native write unknown and blocks continuation without replay', () => {
  caseWork = scenario('unregistered-adapter');
  return caseWork;
}, 60_000);
