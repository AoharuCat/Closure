// Public workflow, registered native host, physical TEST loopback HTTP and real graph writes.
// Model/config/precheck/Electron and owned-home isolation are the only controlled seams.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import os, { homedir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import {
  creativeBriefSchema,
  episodeOutlinesSchema,
  projectDocumentSchema,
  slotAssignmentSchema,
  type ModelConfig,
  type NativeReadContextResolution,
} from '@closure/shared-contracts';

const fixture = await vi.hoisted(async () => {
  const fs = await import('node:fs'),
    p = await import('node:path'),
    system = await import('node:os');
  const temp = fs.realpathSync.native(system.tmpdir());
  return {
    temp,
    home: fs.mkdtempSync(p.join(temp, 'TEST-calendar-receipt-home-')),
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
  computeClientUserAgent: () => 'TEST-calendar-receipt/1',
}));
vi.mock('../../../../agent/src/skill/discovery', () => ({ discoverSkills: vi.fn(async () => []) }));

import { createWorkflowRuntime } from '../../../../agent/src/runtime/workflow';
import { setTaskSlotResolver } from '../../../../agent/src/runtime/taskModelRouting';
import type { GenerateFn } from '../../../../agent/src/nodes/llm-node';
import { SHELL_EFFECT_EVIDENCE_ADAPTER, type ToolResult } from '../../../../agent/src/types';
import { evictSession, flushSessionTranscript } from '../../../../agent/src/agent/session';
import { closeDb as closeAgentDb } from '../../../../agent/src/agent/persistence';
import { logger as agentLogger } from '../../../../agent/src/logger';
import { registerBuiltinTools } from '../../../../agent/src/tool/builtin';
import { registry } from '../../../../agent/src/tool/registry';
import { setExecuteToolFn, type ExecuteToolFn } from '../../../../agent/src/tool/remote';
import {
  installGatewayServices,
  __clearGatewayServicesForTest,
} from '../../../../agent/src/gateway/seam';
import { closeDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { resolveProjectWorkIdentity, sourceLifecycleReadPort } from '../../main/fs/sourceObserver';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { handleToolExecute } from '../../main/ipc/toolExecution';
import { workbenchEffectTargets } from '@closure/shell-core/core/workbenchEffects';
import { readNativeChapterProjectDocumentWithSha } from '../../main/runtime/nativeChapterSourceReceipt';
import {
  closeAllDialogueHosts,
  closeDialogueHostsForProject,
  ensureDialogueHost,
  nativeDialoguePorts,
  prepareOrdinaryAuthorRunPlan,
} from '../../main/runtime/piDurable/dialogueHostRegistry';
import type { ClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';
import { readSessionPresentationHistory } from '@closure/pi-runtime-host/runtime/piDurable/sessionPresentationHistory';
import { authorCalendarRollbackSchema } from '../../../../../../packages/shared-contracts/src/contracts/narrative-time/scene-plan-operations';
import { authorGraph } from '../../../../../../packages/shared-contracts/tests/narrative-time/author-fixtures';
import { exactLoopbackFetch, listenLoopback, terminalTurn } from './ownerScopeBindingFixture';
import { finishAuthorityFixture } from './ordinaryAuthorityFixture';

type ObjectValue = Record<string, unknown>;
type Observation = {
  id: string;
  params: ObjectValue;
  context: Parameters<ExecuteToolFn>[2];
  result: ToolResult;
};
const model = { keyId: 'TEST-calendar-http', modelId: 'TEST-calendar-main' };
const physicalFetch = globalThis.fetch;
const roots: string[] = [],
  hosts: ClosureDialogueHost[] = [],
  servers: Server[] = [];
const joins: Promise<unknown>[] = [],
  restores: Array<() => unknown> = [],
  failures: unknown[] = [];
const controllers = new Set<AbortController>(),
  turns = new Set<Promise<string>>(),
  sessions = new Set<string>();
let tearingDown = false;
let caseWork: Promise<void> | undefined;
function object(value: unknown): ObjectValue {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('TEST expected actual object');
  return value as ObjectValue;
}
function objects(value: unknown): ObjectValue[] {
  if (!Array.isArray(value)) throw new Error('TEST expected actual array');
  return value.map(object);
}
function text(value: unknown): string {
  if (typeof value !== 'string') throw new Error('TEST expected actual text');
  return value;
}
const parsed = (value: string) => object(JSON.parse(value));
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((ready) => {
    resolve = ready;
  });
  return { promise, resolve };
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
  tearingDown = true;
  const pendingTurns = [...turns];
  try {
    for (const abort of controllers) abort.abort();
    for (const server of servers) server.closeAllConnections();
    await attempt(async () => {
      for (const result of await Promise.allSettled([
        ...pendingTurns,
        ...(caseWork ? [caseWork] : []),
      ]))
        if (result.status === 'rejected') errors.push(result.reason);
    });
    for (const server of servers.splice(0)) {
      joins.push(
        new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
          server.closeAllConnections();
        }),
      );
    }
    await attempt(async () => {
      for (const result of await Promise.allSettled(joins.splice(0)))
        if (result.status === 'rejected') errors.push(result.reason);
    });
    const projectRoots = roots.splice(0);
    const errorsBeforeClose = errors.length;
    for (const sessionId of [...sessions]) {
      await attempt(() => flushSessionTranscript(sessionId));
      await attempt(() => {
        evictSession(sessionId);
        sessions.delete(sessionId);
      });
    }
    for (const host of hosts.splice(0)) await attempt(() => host.close());
    await attempt(() => closeAllDialogueHosts());
    for (const root of projectRoots) {
      await attempt(() => closeAgentDb(root));
      await attempt(() => revokePath(root));
    }
    await attempt(() => closeDb());
    await attempt(
      () =>
        new Promise<void>((resolve, reject) =>
          agentLogger.flush((error) => (error ? reject(error) : resolve())),
        ),
    );
    if (errors.length === errorsBeforeClose) {
      for (const directory of [...projectRoots, fixture.home])
        await attempt(() => {
          const temp = realpathSync.native(fixture.temp),
            target = realpathSync.native(directory);
          if (path.dirname(target) !== temp)
            throw new Error('TEST temp cleanup target is outside its owned TEMP children');
          rmSync(target, { recursive: true });
        });
    }
    errors.push(...failures.splice(0));
  } finally {
    await finishAuthorityFixture(errors, () => undefined, [
      ...restores.splice(0),
      () => setExecuteToolFn(undefined),
      () => setTaskSlotResolver(undefined),
      () => __clearGatewayServicesForTest(),
      () => {
        fixture.config = undefined;
      },
      () => vi.unstubAllGlobals(),
      () => vi.restoreAllMocks(),
    ]);
  }
}, 30_000);

function project() {
  expect(homedir()).toBe(fixture.home);
  expect(os.homedir).toBe(homedir);
  const root = mkdtempSync(path.join(fixture.temp, 'TEST-calendar-receipt-'));
  roots.push(root);
  allowPath(root);
  const document = createEmptyProjectDocument('TEST calendar receipt recovery', 'novel');
  document.creative_brief = creativeBriefSchema.parse({
    rawRequirement: 'TEST explicit calendar migration and retained receipt recovery',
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
  document.scene_graph = authorGraph(document.meta.id);
  const carrier = document.scene_graph.narrativeTime!;
  // One ordinary supported original, copied by the real receipt into both carrier and engine baselines.
  carrier.anchors[0].original.text =
    'TEST retained original ' + 'x'.repeat(8000 - 'TEST retained original '.length);
  carrier.calendars.push({ ...structuredClone(carrier.calendars[0]), revision: 'historical-0' });
  mkdirSync(path.join(root, 'chapters'));
  writeFileSync(path.join(root, 'chapters/chapter.md'), 'TEST unaffected prose.\n');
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
          provenance: 'TEST finite loopback model contract',
        },
      },
    }),
  );
  return {
    root,
    file: path.join(root, 'project.yaml'),
    document: projectDocumentSchema.parse(readNativeChapterProjectDocumentWithSha(root).doc),
  };
}
async function source(root: string) {
  const identity = resolveProjectWorkIdentity(root);
  if (!identity.ok) throw new Error(`TEST project identity unavailable: ${identity.errorKind}`);
  const result = await sourceLifecycleReadPort.observeSource({
    projectPath: root,
    identity: { work: identity.identity, domain: 'project-document', sourceId: 'project.yaml' },
  });
  if (!result.ok) throw new Error(`TEST source unavailable: ${result.errorKind}`);
  return result.observation.ref;
}
function toolMessage(raw: ObjectValue, callId: string) {
  const messages = objects(raw.model).filter(
    (message) => message.role === 'toolResult' && message.toolCallId === callId,
  );
  expect(messages).toHaveLength(1);
  return messages[0];
}

async function recoverCalendarReceipt() {
  const current = project(),
    foreign = project();
  const originalGraph = structuredClone(current.document.scene_graph!),
    before = originalGraph.narrativeTime!;
  const prose = readFileSync(path.join(current.root, 'chapters/chapter.md'));
  const initialSource = await source(current.root);
  const migration = {
    migrationId: 'TEST-calendar-migration',
    baseRevision: before.revision,
    nextRevision: 'plans-2',
    from: { calendarId: before.calendars[0].calendarId, revision: before.calendars[0].revision },
    to: { ...structuredClone(before.calendars[0]), revision: '2' },
    choices: before.anchors.map((anchor) => ({
      anchorId: anchor.anchorId,
      nextRevision: '2',
      mode: 'preserve-coordinate',
    })),
  };
  const migrate = {
    expectedSource: initialSource,
    operation: { kind: 'migrate-calendar', migration },
  };
  // The public builtin accepts actions/planChange; the real authorized shell wrapper sets autoApply.
  const parameters = (planChange: unknown) => ({ actions: [], planChange });
  const targets = workbenchEffectTargets('scene_graph_update', parameters(migrate), current.root);
  expect(targets).toEqual([{ domain: 'field', id: 'scene_graph' }]);
  const priorTools = registry.all();
  restores.push(() => {
    registry.__clearForTest();
    for (const tool of priorTools) registry.register(tool);
  });
  registerBuiltinTools();
  const selectedTools = [
    'discover_tools',
    'workbench_request_execution',
    'workbench_read',
    'scene_graph_update',
    'chapter_read',
  ].map((id) => {
    const tool = registry.get(id);
    if (!tool) throw new Error(`TEST real builtin missing: ${id}`);
    return tool;
  });
  registry.__clearForTest();
  for (const tool of selectedTools) registry.register(tool);
  installGatewayServices({
    gatewayMode: 'compat',
    durableMode: 'off',
    applicationEvidenceAdapters: [SHELL_EFFECT_EVIDENCE_ADAPTER],
  });
  const observations: Observation[] = [],
    requests: ObjectValue[] = [],
    modelToolTexts: string[] = [];
  const contextCalls = vi.spyOn(nativeDialoguePorts, 'readNativeReadContext');
  let firstContext: NativeReadContextResolution | undefined;
  let phase: {
    name: string;
    sessionId: string;
    step: number;
    ready: ReturnType<typeof deferred>;
    changes: Array<() => Promise<unknown>>;
  };
  setExecuteToolFn(async (id, params, context) => {
    const value = object(params),
      ref = context.nativeTurnReference;
    if (id === 'scene_graph_update') {
      if (!ref?.sessionId || !ref.toolOccurrence)
        throw new Error('TEST original native writer reference missing');
      const input = {
        projectPath: current.root,
        sessionId: ref.sessionId,
        originalRequestId: ref.originalRequestId,
        source: 'ordinary' as const,
        toolOccurrence: ref.toolOccurrence,
      };
      const scope = await nativeDialoguePorts.readNativeReadContext!(input);
      expect(scope.status).toBe('qualified');
      if (scope.status !== 'qualified') throw new Error('TEST actual author scope unavailable');
      expect(scope.context).toMatchObject({
        workId: current.document.meta.id,
        sessionId: ref.sessionId,
        originalRequestId: ref.originalRequestId,
        h: { kind: 'whole-book-author-plan' },
        pov: { kind: 'author' },
        t: { kind: 'unknown' },
        provenance: { source: 'native-question' },
      });
      if (!firstContext) firstContext = scope;
      else if (
        phase.name === 'rollback' &&
        phase.step === 3 &&
        firstContext.status === 'qualified'
      ) {
        const bytes = readFileSync(current.file);
        expect(scope.context.originalRequestId).not.toBe(firstContext.context.originalRequestId);
        const stale = await nativeDialoguePorts.readNativeReadContext!({
          ...input,
          expectedContextSha256: firstContext.context.contextSha256,
        });
        expect(stale).toMatchObject({ status: 'unavailable', reason: 'source-changed' });
        expect(readFileSync(current.file)).toEqual(bytes);
      }
    }
    const bytes = readFileSync(current.file);
    const result = await handleToolExecute({ toolId: id, params: value, ...context });
    observations.push({ id, params: structuredClone(value), context, result });
    if (id === 'scene_graph_update' && object(result.metadata).ok === false) {
      expect(result.metadata).toMatchObject({
        type: 'author_time_plan_refusal',
        ok: false,
        effect: 'none',
      });
      expect(result.effectEvidence).toBeUndefined();
      expect(readFileSync(current.file)).toEqual(bytes);
    }
    if (id === 'workbench_request_execution') phase.ready.resolve();
    return result;
  });
  const server = createServer((request, response) => {
    joins.push(
      new Promise<void>((resolve) => {
        response.once('finish', resolve);
        response.once('close', resolve);
      }),
    );
    const work = (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      expect(request.url).toBe('/v1/chat/completions');
      const body = parsed(Buffer.concat(chunks).toString('utf8'));
      requests.push(body);
      expect(body.model).toBe(model.modelId);
      expect(body.stream).toBe(true);
      const step = ++phase.step;
      expect(step).toBeLessThanOrEqual(phase.changes.length + 3);
      let name: string | undefined, params: unknown;
      if (step === 1) {
        const authority = await nativeDialoguePorts.readNativeWorkbench!({
          projectPath: current.root,
          sessionId: phase.sessionId,
        });
        expect(authority?.state).toBe('discussion');
        name = 'workbench_request_execution';
        params = {
          id: `TEST-${phase.name}-question`,
          text: 'TEST human: approve only this original task calendar change.',
          expectedRevision: authority!.revision,
          scope: {
            taskId: 'model-cannot-grant-origin',
            goal: 'TEST migrate or restore author calendar only',
            targets,
            toolIds: ['scene_graph_update'],
            termination: { kind: 'task', taskId: 'model-cannot-grant-origin' },
          },
          readContextChoice: {
            episodeId: 'episode',
            selection: { version: 1, hBoundary: 'whole-book-author-plan', pov: 'author' },
          },
        };
      } else if (step === 2) {
        name = 'discover_tools';
        params = { toolIds: ['scene_graph_update'] };
      } else if (step <= phase.changes.length + 2) {
        name = 'scene_graph_update';
        params = parameters(await phase.changes[step - 3]());
      }
      if (step > 3) {
        const preceding = objects(body.messages).filter(
          (message) =>
            message.role === 'tool' && message.tool_call_id === `TEST-${phase.name}-${step - 1}`,
        );
        expect(preceding).toHaveLength(1);
        const actual = observations.filter((item) => item.id === 'scene_graph_update').at(-1)!;
        expect(preceding[0].content).toBe(actual.result.output);
        modelToolTexts.push(text(preceding[0].content));
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(
        `data: ${JSON.stringify({
          id: `TEST-${phase.name}-${step}`,
          model: model.modelId,
          choices: [
            {
              index: 0,
              delta: name
                ? {
                    tool_calls: [
                      {
                        index: 0,
                        id: `TEST-${phase.name}-${step}`,
                        type: 'function',
                        function: { name, arguments: JSON.stringify(params) },
                      },
                    ],
                  }
                : { content: `TEST ${phase.name} finished from actual tool results.` },
              finish_reason: name ? 'tool_calls' : 'stop',
            },
          ],
          usage: { prompt_tokens: 8, completion_tokens: 3, total_tokens: 11 },
        })}\n\ndata: [DONE]\n\n`,
      );
    })().catch((error) => {
      failures.push(error);
      if (!response.headersSent) response.writeHead(500);
      response.end('TEST HTTP failure retained');
    });
    joins.push(work);
  });
  servers.push(server);
  server.on('connection', (socket) => {
    joins.push(new Promise<void>((resolve) => socket.once('close', () => resolve())));
  });
  await listenLoopback(server);
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('TEST loopback address missing');
  const endpoint = `http://127.0.0.1:${address.port}`;
  vi.stubGlobal('fetch', exactLoopbackFetch(endpoint, physicalFetch));
  fixture.config = {
    keys: [
      {
        id: model.keyId,
        name: 'TEST loopback',
        protocol: 'openai-compatible',
        baseUrl: endpoint,
        apiKey: 'TEST-no-provider',
        models: [
          { id: model.modelId, alias: 'TEST finite responder', capability: 'text', enabled: true },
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
            domain: 'TEST calendar recovery',
            point: 'TEST retained receipt',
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
  function turn(name: string, changes: Array<() => Promise<unknown>>, refused = false) {
    if (tearingDown) throw new Error('TEST cannot start another turn during teardown');
    const session = runtime.createSession({
      agentName: 'writer',
      projectPath: current.root,
      mode: 'discussion',
    });
    sessions.add(session.id);
    const abort = new AbortController();
    controllers.add(abort);
    const work = (async () => {
      const errors: unknown[] = [];
      let running: ReturnType<typeof terminalTurn> | undefined;
      let outcome: Awaited<ReturnType<typeof terminalTurn>> | undefined;
      try {
        expect(session.permissionMode).toBe('discussion');
        expect(
          await nativeDialoguePorts.readNativeWorkbench!({
            projectPath: current.root,
            sessionId: session.id,
          }),
        ).toBeUndefined();
        phase = { name, sessionId: session.id, step: 0, ready: deferred(), changes };
        const deliveredBefore = modelToolTexts.length;
        running = terminalTurn(
          runtime.streamMessage({
            sessionId: session.id,
            content: `TEST original ${name} calendar request; ask me first.`,
            runPlan: prepareOrdinaryAuthorRunPlan(current.root),
            abortSignal: abort.signal,
            sendEvent: () => undefined,
          }),
        );
        await Promise.race([
          phase.ready.promise,
          running.then((result) => {
            throw new Error(`TEST execution question missing: ${JSON.stringify(result)}`);
          }),
        ]);
        const owner = { projectPath: current.root, sessionId: session.id };
        const authority = await nativeDialoguePorts.readNativeWorkbench!(owner);
        expect(authority?.state).toBe('discussion');
        const question = authority!.question!;
        const actual = observations
          .filter((item) => item.id === 'workbench_request_execution')
          .at(-1)!.context.nativeTurnReference!;
        expect(question.proposedScope.taskId).toBe(actual.originalRequestId);
        expect(question.proposedScope.targets).toEqual(targets);
        expect(question.proposedScope.toolIds).toEqual(['scene_graph_update']);
        expect(question.readContextQuestion!.choices[0].selection).toEqual({
          version: 1,
          hBoundary: 'whole-book-author-plan',
          pov: 'author',
        });
        const bytes = readFileSync(current.file);
        await expect(
          nativeDialoguePorts.assertNativeWorkbenchEffect!({
            ...owner,
            originalRequestId: actual.originalRequestId,
            effect: { taskId: actual.originalRequestId, toolId: 'scene_graph_update', targets },
          }),
        ).rejects.toThrow('workbench-discussion');
        const unapproved = await nativeDialoguePorts.readNativeReadContext!({
          ...owner,
          originalRequestId: actual.originalRequestId,
          source: 'ordinary',
        });
        expect(unapproved.status).toBe('unavailable');
        expect(readFileSync(current.file)).toEqual(bytes);
        await nativeDialoguePorts.answerNativeWorkbenchExecution!({
          ...owner,
          id: `TEST-${name}-answer`,
          questionId: question.id,
          text: 'TEST author approves only the displayed original task, targets and tools.',
          allow: true,
          scope: question.proposedScope,
          readContext: question.readContextQuestion!.choices[0].selection,
          expectedRevision: authority!.revision,
        });
        expect((await nativeDialoguePorts.readNativeWorkbench!(owner))?.state).toBe('execution');
        await runtime.refreshWorkbenchAuthority(session.id);
        runtime.resolveQuestion(session.id, `workbench-execution:${question.id}`, {
          kind: 'write',
          text: 'TEST author approved.',
        });
        outcome = await running;
        expect(failures, failures.map(String).join('\n')).toEqual([]);
        if (refused) {
          // Since Wave 10, effect==='none' authorPlanRefusal settles as nativeLeafDisposition='failed-no-effect',
          // allowing the refusal output to reach the model without disk effect or replay.
          expect(outcome.status, outcome.status === 'rejected' ? String(outcome.error) : '').toBe(
            'fulfilled',
          );
          expect(phase.step).toBe(changes.length + 3);
          expect(modelToolTexts).toHaveLength(deliveredBefore + 1);
          expect(readFileSync(current.file)).toEqual(bytes);
        } else {
          expect(outcome.status, outcome.status === 'rejected' ? String(outcome.error) : '').toBe(
            'fulfilled',
          );
          expect(phase.step).toBe(changes.length + 3);
        }
      } catch (error) {
        errors.push(error);
        throw error;
      } finally {
        await finishAuthorityFixture(errors, () => undefined, [
          async () => {
            if (!outcome) {
              abort.abort();
              for (const server of servers) server.closeAllConnections();
            }
            if (running) await running;
          },
          () => flushSessionTranscript(session.id),
          () => {
            evictSession(session.id);
            sessions.delete(session.id);
          },
          () => controllers.delete(abort),
        ]);
      }
      abort.signal.throwIfAborted();
      return session.id;
    })();
    turns.add(work);
    void work.then(
      () => turns.delete(work),
      () => turns.delete(work),
    );
    return work;
  }

  const host = await ensureDialogueHost(current.root);
  hosts.push(host);
  const firstSession = await turn('migrate', [async () => migrate]);
  const migrated = observations.filter((item) => item.id === 'scene_graph_update');
  expect(migrated).toHaveLength(1);
  const committed = migrated[0];
  expect(committed.params).toEqual(parameters(migrate));
  expect(committed.result.metadata).toMatchObject({
    type: 'author_time_plan_commit',
    ok: true,
    status: 'committed',
  });
  expect(committed.result.effectEvidence).toBeDefined();
  const output = parsed(committed.result.output);
  expect(output).toMatchObject({
    status: 'committed',
    committed: true,
    receiptAvailability: {
      output: 'omitted',
      metadata: 'complete',
      outputOnlyRollback: 'unavailable',
      contextFit: 'not-guaranteed',
    },
  });
  expect(output).not.toHaveProperty('receipt');
  const afterMigration = projectDocumentSchema.parse(
    readNativeChapterProjectDocumentWithSha(current.root).doc,
  );
  expect(afterMigration.scene_graph!.narrativeTime!.calendars).toEqual(
    expect.arrayContaining(before.calendars),
  );
  expect(afterMigration.scene_graph!.narrativeTime!.calendars).toHaveLength(
    before.calendars.length + 1,
  );
  expect(readFileSync(path.join(current.root, 'chapters/chapter.md'))).toEqual(prose);

  const history = await readSessionPresentationHistory({
    projectPath: current.root,
    sessionId: firstSession,
    limit: 100,
  });
  expect(history.status).toBe('ok');
  if (history.status !== 'ok') throw new Error('TEST original history unavailable');
  const callId = 'TEST-migrate-3';
  const rows = history.entries.filter(
    (entry) =>
      Array.isArray(entry.raw.model) &&
      objects(entry.raw.model).some(
        (message) => message.role === 'toolResult' && message.toolCallId === callId,
      ),
  );
  expect(rows).toHaveLength(1);
  const ref = { conversationId: history.conversationId, entryId: rows[0].entryId };
  const original = { projectPath: current.root, sessionId: firstSession, ref };
  const warmRaw = await nativeDialoguePorts.readNativeWorkbenchDiscussion!(original);
  const rawTool = toolMessage(parsed(warmRaw), callId);
  expect(rawTool.content).toEqual([{ type: 'text', text: committed.result.output }]);
  const { nativeLeafDisposition, ...handlerMetadata } = object(rawTool.details);
  expect(handlerMetadata).toEqual(committed.result.metadata);
  expect(nativeLeafDisposition).toEqual({
    status: 'confirmed',
    evidence: {
      kind: 'native-chapter-source-mutation',
      version: 1,
      operation: {
        projectPath: current.root,
        sessionId: firstSession,
        originalRequestId: committed.context.nativeTurnReference!.originalRequestId,
      },
      occurrenceKey: expect.any(String),
      toolId: 'scene_graph_update',
      paramsHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      manifestRevision: expect.stringMatching(/^[a-f0-9]{64}$/),
      mutation: handlerMetadata.nativeChapterSourceMutation,
    },
  });
  const user = history.entries.find((entry) => entry.raw.kind === 'pi.user');
  if (!user) throw new Error('TEST original native user entry missing');
  const coldBytes = readFileSync(current.file);
  const counts = () => ({
    requests: requests.length,
    tools: observations.length,
    contexts: contextCalls.mock.calls.length,
  });
  const coldCounts = counts();
  await host.close();
  await closeDialogueHostsForProject(current.root);
  hosts.splice(hosts.indexOf(host), 1);
  await closeAgentDb(current.root);
  expect(counts()).toEqual(coldCounts);
  const reopened = await ensureDialogueHost(current.root);
  hosts.push(reopened);
  expect(reopened).not.toBe(host);
  // Existing reader returns exact entries.record; no SQL insertion, custom receipt store or replay.
  const coldRaw = await nativeDialoguePorts.readNativeWorkbenchDiscussion!(original);
  expect(coldRaw).toBe(warmRaw);
  expect(counts()).toEqual(coldCounts);
  expect(readFileSync(current.file)).toEqual(coldBytes);
  const recovered = authorCalendarRollbackSchema.parse(
    object(toolMessage(parsed(coldRaw), callId).details).receipt,
  );
  expect(recovered.before).toEqual(before);
  expect(recovered.after).toEqual(afterMigration.scene_graph!.narrativeTime);
  expect(recovered.engine.migrationId).toBe(migration.migrationId);
  expect(recovered.before.anchors[0].original.text).toHaveLength(8000);
  const receiptCopy = JSON.stringify(recovered);
  const noReceiptRaw = await nativeDialoguePorts.readNativeWorkbenchDiscussion!({
    ...original,
    ref: { conversationId: history.conversationId, entryId: user.entryId },
  });
  expect(parsed(noReceiptRaw).kind).toBe('pi.user');
  const userMessage = objects(parsed(noReceiptRaw).model)[0];
  expect(userMessage).not.toHaveProperty('details.receipt');
  expect(authorCalendarRollbackSchema.safeParse(userMessage.details).success).toBe(false);
  await expect(
    nativeDialoguePorts.readNativeWorkbenchDiscussion!({
      ...original,
      ref: { ...ref, entryId: String(Number(ref.entryId) + 1_000_000) },
    }),
  ).rejects.toThrow('workbench-discussion-entry-unavailable');
  hosts.push(await ensureDialogueHost(foreign.root));
  await expect(
    nativeDialoguePorts.readNativeWorkbenchDiscussion!({ ...original, projectPath: foreign.root }),
  ).rejects.toThrow('workbench-session-not-found');
  expect(counts()).toEqual(coldCounts);
  expect(readFileSync(current.file)).toEqual(coldBytes);

  const freshSource = await source(current.root);
  expect(freshSource).not.toEqual(initialSource);
  expect(output.sourceBasis).toEqual(freshSource);
  await turn('rollback', [
    async () => ({
      expectedSource: freshSource,
      operation: { kind: 'rollback-calendar', receipt: recovered },
    }),
  ]);
  const restoredBytes = readFileSync(current.file),
    restoredSource = await source(current.root);
  // Each negative gets its own genuine original, read-context answer and execution grant.
  // A refused native leaf may prevent a followup model request; it is never a continuation fixture.
  await turn(
    'missing-receipt',
    [async () => ({ expectedSource: restoredSource, operation: { kind: 'rollback-calendar' } })],
    true,
  );
  // This small old request exercises the same source-CAS gate shared by migration and rollback.
  await turn('stale-source', [async () => migrate], true);
  await turn(
    'stale-receipt',
    [
      async () => ({
        expectedSource: await source(current.root),
        operation: { kind: 'rollback-calendar', receipt: recovered },
      }),
    ],
    true,
  );
  const results = observations.filter((item) => item.id === 'scene_graph_update');
  expect(results).toHaveLength(5);
  expect(
    new Set(results.map((item) => item.context.nativeTurnReference!.originalRequestId)).size,
  ).toBe(5);
  expect(new Set(results.map((item) => item.context.nativeTurnReference!.sessionId)).size).toBe(5);
  expect(results[1].params).toEqual(
    parameters({
      expectedSource: freshSource,
      operation: { kind: 'rollback-calendar', receipt: recovered },
    }),
  );
  expect(results[1].result.metadata).toMatchObject({
    type: 'author_time_plan_commit',
    ok: true,
    status: 'committed',
    source: restoredSource,
  });
  expect(results[1].result.effectEvidence).toBeDefined();
  expect(results[2].params).toEqual(
    parameters({ expectedSource: restoredSource, operation: { kind: 'rollback-calendar' } }),
  );
  expect(results[2].result.metadata).toMatchObject({
    ok: false,
    code: 'invalid-input',
    effect: 'none',
  });
  expect(results[3].params).toEqual(parameters(migrate));
  expect(results[3].result.metadata).toMatchObject({ ok: false, code: 'conflict', effect: 'none' });
  expect(results[3].result.output).toContain('Project source revision or content changed');
  expect(results[4].result.metadata).toMatchObject({ ok: false, code: 'conflict', effect: 'none' });
  expect(results[4].result.output).toContain('Author plan rollback content baseline changed');
  expect(object(results[4].params.planChange).expectedSource).toEqual(await source(current.root));
  expect(readFileSync(current.file)).toEqual(restoredBytes);
  const final = projectDocumentSchema.parse(
    readNativeChapterProjectDocumentWithSha(current.root).doc,
  );
  expect(final.scene_graph).toEqual(originalGraph);
  expect(final.novel).toEqual(current.document.novel);
  expect(final.scene_graph!.narrativeTime!.calendars).toEqual(before.calendars);
  expect(readFileSync(path.join(current.root, 'chapters/chapter.md'))).toEqual(prose);
  expect(JSON.stringify(recovered)).toBe(receiptCopy);
  expect(await nativeDialoguePorts.readNativeWorkbenchDiscussion!(original)).toBe(warmRaw);
  expect(modelToolTexts).toEqual(results.map((item) => item.result.output));
}

it('recovers a complete original native calendar receipt after restart and rolls back with current source and execution authority', () => {
  caseWork = recoverCalendarReceipt();
  return caseWork;
}, 60_000);
