// Public workflow, registered native host, physical TEST loopback HTTP and real graph writes.
// Model/config/precheck/Electron and owned-home isolation are the only controlled seams.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import os, { homedir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { setGenerationUsageSink, type GenerationCallRecord } from '@closure/model-protocols';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import {
  creativeBriefSchema,
  episodeOutlinesSchema,
  projectDocumentSchema,
  slotAssignmentSchema,
  workbenchAuthoritySchema,
  type ModelConfig,
  type PiNativeOperationRef,
  type PiNativeOperationUsage,
  type PiNativePreparationWitness,
} from '@closure/shared-contracts';

const fixture = await vi.hoisted(async () => {
  const fs = await import('node:fs'),
    p = await import('node:path'),
    system = await import('node:os');
  const temp = fs.realpathSync.native(system.tmpdir());
  return {
    temp,
    home: fs.mkdtempSync(p.join(temp, 'TEST-calendar-model-read-home-')),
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
  computeClientUserAgent: () => 'TEST-calendar-model-read/1',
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
import { currentNativePreparationWitness } from '@closure/pi-runtime-host/runtime/piDurable/nativePreparationWitness';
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
const model = { keyId: 'TEST-calendar-model-http', modelId: 'TEST-calendar-model-main' };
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
  const root = mkdtempSync(path.join(fixture.temp, 'TEST-calendar-model-read-'));
  roots.push(root);
  allowPath(root);
  const document = createEmptyProjectDocument('TEST model calendar read', 'novel');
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
    'TEST model-only original ' + 'x'.repeat(4000 - 'TEST model-only original '.length);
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

async function modelReadRecovery() {
  const current = project(),
    originalGraph = structuredClone(current.document.scene_graph!);
  const before = originalGraph.narrativeTime!,
    prose = readFileSync(path.join(current.root, 'chapters/chapter.md'));
  const initialSource = await source(current.root);
  const migration = {
    migrationId: 'TEST-model-read-migration',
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
  const parameters = (planChange: unknown) => ({ actions: [], planChange });
  const targets = workbenchEffectTargets('scene_graph_update', parameters(migrate), current.root);
  expect(targets).toEqual([{ domain: 'field', id: 'scene_graph' }]);
  const priorTools = registry.all();
  restores.push(() => {
    registry.__clearForTest();
    for (const tool of priorTools) registry.register(tool);
  });
  registerBuiltinTools();
  const selected = [
    'workbench_request_execution',
    'workbench_read',
    'workbench_read_discussion',
    'scene_graph_update',
    'chapter_read',
  ].map((id) => {
    const tool = registry.get(id);
    if (!tool) throw new Error(`TEST builtin missing: ${id}`);
    return tool;
  });
  expect(registry.get('workbench_read')!.parameters.safeParse({}).success).toBe(true);
  expect(registry.get('workbench_read')!.parameters.safeParse({ ref: {} }).success).toBe(false);
  registry.__clearForTest();
  for (const tool of selected) registry.register(tool);
  installGatewayServices({
    gatewayMode: 'compat',
    durableMode: 'off',
    applicationEvidenceAdapters: [SHELL_EFFECT_EVIDENCE_ADAPTER],
  });
  const records: GenerationCallRecord[] = [];
  restores.push(() => setGenerationUsageSink(undefined));
  setGenerationUsageSink((record) => records.push(record));
  const observations: Observation[] = [];
  const dispatches: PiNativePreparationWitness[] = [];
  const wires: Array<{
    phase: string;
    step: number;
    body: ObjectValue;
    witness: PiNativePreparationWitness;
    reportedUsage: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
    requestBodyUtf8Bytes: number;
    responseBodyUtf8Bytes: number;
  }> = [];
  const decodes: Array<{ step: number; entryBodyUtf8Bytes: number }> = [];
  const contextCalls = vi.spyOn(nativeDialoguePorts, 'readNativeReadContext');
  let phase: {
    name: 'migrate' | 'recover';
    sessionId: string;
    step: number;
    ready: ReturnType<typeof deferred>;
  };
  let issuedRollback: ObjectValue | undefined;
  const migrationCallId = 'TEST-migrate-2',
    discussionCallId = 'TEST-recover-2';
  const observation = (id: string, callId: string) => {
    const found = observations.filter(
      (item) =>
        item.id === id && item.context.nativeTurnReference?.toolOccurrence?.callId === callId,
    );
    expect(found).toHaveLength(1);
    return found[0];
  };
  function toolText(body: ObjectValue, callId: string): string {
    const found = objects(body.messages).filter(
      (message) => message.role === 'tool' && message.tool_call_id === callId,
    );
    expect(found).toHaveLength(1);
    return text(found[0].content);
  }
  // This is the ONLY receipt decoder. Its input is a body just read from the physical HTTP request.
  // History and captured commit metadata are comparison or locator evidence, never rollback input.
  function receiptFromModelRequest(body: ObjectValue) {
    if (!originalRef || !expectedEntry || !migratedCarrier)
      throw new Error('TEST original locator/equality evidence missing');
    const raw = toolText(body, discussionCallId),
      entry = parsed(raw);
    const actualRead = observation('workbench_read_discussion', discussionCallId);
    expect(actualRead.params).toEqual({ ref: originalRef });
    expect(raw).toBe(actualRead.result.output);
    expect(String(entry.id)).toBe(originalRef.entryId);
    expect(String(entry.conversationId)).toBe(originalRef.conversationId);
    expect(entry).toEqual(expectedEntry);
    const delivered = toolMessage(entry, migrationCallId);
    const commit = observation('scene_graph_update', migrationCallId);
    expect(delivered.content).toEqual([{ type: 'text', text: commit.result.output }]);
    const { nativeLeafDisposition, ...handlerMetadata } = object(delivered.details);
    expect(handlerMetadata).toEqual(commit.result.metadata);
    expect(nativeLeafDisposition).toEqual({
      status: 'confirmed',
      evidence: {
        kind: 'native-chapter-source-mutation',
        version: 1,
        toolId: 'scene_graph_update',
        operation: {
          projectPath: current.root,
          sessionId: commit.context.nativeTurnReference!.sessionId,
          originalRequestId: commit.context.nativeTurnReference!.originalRequestId,
        },
        mutation: handlerMetadata.nativeChapterSourceMutation,
        occurrenceKey: expect.any(String),
        paramsHash: expect.stringMatching(/^[a-f0-9]{64}$/),
        manifestRevision: expect.stringMatching(/^[a-f0-9]{64}$/),
      },
    });
    const recovered = authorCalendarRollbackSchema.parse(object(delivered.details).receipt);
    expect(recovered.before).toEqual(before);
    expect(recovered.after).toEqual(migratedCarrier);
    expect(recovered.before.anchors[0].original.text).toHaveLength(4000);
    expect(recovered.engine.migrationId).toBe(migration.migrationId);
    decodes.push({ step: phase.step, entryBodyUtf8Bytes: Buffer.byteLength(raw, 'utf8') });
    return recovered;
  }
  setExecuteToolFn(async (id, params, context) => {
    const value = object(params),
      ref = context.nativeTurnReference,
      bytes = readFileSync(current.file);
    if (id === 'scene_graph_update') {
      if (!ref?.sessionId || !ref.toolOccurrence)
        throw new Error('TEST genuine native writer locator missing');
      const scope = await nativeDialoguePorts.readNativeReadContext!({
        projectPath: current.root,
        sessionId: ref.sessionId,
        originalRequestId: ref.originalRequestId,
        source: 'ordinary',
        toolOccurrence: ref.toolOccurrence,
      });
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
    }
    const result = await handleToolExecute({ toolId: id, params: value, ...context });
    observations.push({ id, params: structuredClone(value), context, result });
    if (id === 'workbench_read' || id === 'workbench_read_discussion') {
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
      const requestBytes = Buffer.concat(chunks),
        body = parsed(requestBytes.toString('utf8'));
      expect(body.model).toBe(model.modelId);
      expect(body.stream).toBe(true);
      expect(body.max_tokens).toBe(4096);
      const step = ++phase.step;
      expect(step).toBeLessThanOrEqual(phase.name === 'migrate' ? 3 : 5);
      expect(dispatches).toHaveLength(wires.length + 1);
      const witness = dispatches[wires.length];
      expect(witness.projectPath).toBe(current.root);
      let name: string | undefined, params: unknown;
      const asking = phase.name === 'migrate' ? step === 1 : step === 3;
      if (asking) {
        const authority =
          phase.name === 'recover'
            ? workbenchAuthoritySchema.parse(parsed(toolText(body, 'TEST-recover-1')))
            : await nativeDialoguePorts.readNativeWorkbench!({
                projectPath: current.root,
                sessionId: phase.sessionId,
              });
        if (phase.name === 'recover')
          expect(toolText(body, 'TEST-recover-1')).toBe(
            observation('workbench_read', 'TEST-recover-1').result.output,
          );
        expect(authority).toMatchObject({
          workId: current.document.meta.id,
          sessionId: phase.sessionId,
          state: 'discussion',
        });
        name = 'workbench_request_execution';
        params = {
          id: `TEST-${phase.name}-question`,
          text: 'TEST human: approve only the displayed original calendar task.',
          expectedRevision: authority!.revision,
          scope: {
            taskId: 'model-cannot-grant-origin',
            goal: 'TEST author calendar migration or recovered rollback',
            targets,
            toolIds: ['scene_graph_update'],
            termination: { kind: 'task', taskId: 'model-cannot-grant-origin' },
          },
          readContextChoice: {
            episodeId: 'episode',
            selection: { version: 1, hBoundary: 'whole-book-author-plan', pov: 'author' },
          },
        };
      }
      if (phase.name === 'migrate') {
        if (step === 2) {
          name = 'scene_graph_update';
          params = parameters(migrate);
        }
        if (step === 3)
          expect(toolText(body, migrationCallId)).toBe(
            observation('scene_graph_update', migrationCallId).result.output,
          );
      } else {
        if (step === 1) {
          name = 'workbench_read';
          params = {};
        }
        if (step === 2) {
          const status = toolText(body, 'TEST-recover-1');
          expect(status).toBe(observation('workbench_read', 'TEST-recover-1').result.output);
          expect(parsed(status)).toMatchObject({
            workId: current.document.meta.id,
            sessionId: phase.sessionId,
            state: 'discussion',
          });
          expect(parsed(status)).not.toHaveProperty('receipt');
          if (!originalRef) throw new Error('TEST actual original reference missing');
          name = 'workbench_read_discussion';
          params = { ref: originalRef };
        }
        if (step === 3) receiptFromModelRequest(body);
        if (step === 4) {
          expect(parsed(toolText(body, 'TEST-recover-3')).state).toBe('execution');
          const recovered = receiptFromModelRequest(body),
            freshSource = await source(current.root);
          expect(freshSource).toEqual(
            parsed(observation('scene_graph_update', migrationCallId).result.output).sourceBasis,
          );
          // The emitted rollback consumes ONLY the receipt parsed above from THIS HTTP body.
          name = 'scene_graph_update';
          params = parameters({
            expectedSource: freshSource,
            operation: { kind: 'rollback-calendar', receipt: recovered },
          });
          issuedRollback = object(params);
        }
        if (step === 5)
          expect(toolText(body, 'TEST-recover-4')).toBe(
            observation('scene_graph_update', 'TEST-recover-4').result.output,
          );
      }
      if (name) {
        const advertised = objects(body.tools).filter(
          (tool) => tool.type === 'function' && object(tool.function).name === name,
        );
        expect(advertised).toHaveLength(1);
        const schema = object(object(advertised[0].function).parameters);
        if (name === 'workbench_read') {
          expect(schema).toMatchObject({ type: 'object', additionalProperties: false });
          expect(schema.properties).toEqual({});
          expect(schema.required ?? []).toEqual([]);
        } else if (name === 'workbench_read_discussion') {
          expect(schema).toMatchObject({
            type: 'object',
            additionalProperties: false,
            required: ['ref'],
          });
          expect(Object.keys(object(schema.properties))).toEqual(['ref']);
          expect(object(schema.properties).ref).toMatchObject({
            type: 'object',
            additionalProperties: false,
            required: ['conversationId', 'entryId'],
            properties: {
              conversationId: { type: 'string' },
              entryId: { type: 'string' },
              lcmSummaryEntryId: { type: 'string' },
            },
          });
        } else if (name === 'workbench_request_execution') {
          expect(schema).toMatchObject({
            type: 'object',
            additionalProperties: false,
            required: ['id', 'text', 'scope', 'expectedRevision'],
          });
          expect(object(schema.properties)).toMatchObject({
            id: { type: 'string' },
            text: { type: 'string' },
            scope: { type: 'object' },
            expectedRevision: { type: 'integer', minimum: 0 },
          });
        }
      }
      // Root-authorized TEST-only synthetic accounting reports, not inference measurements or byte-derived tokens.
      // Distinct reports also correlate each physical response with its machine usage row.
      const sequence = wires.length + 1;
      const reportedUsage = {
        prompt_tokens: 100 + sequence,
        completion_tokens: 10 + sequence,
        total_tokens: 110 + 2 * sequence,
      };
      const frame = {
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
              : { content: `TEST ${phase.name} finished from actual model tool results.` },
            finish_reason: name ? 'tool_calls' : 'stop',
          },
        ],
        usage: reportedUsage,
      };
      const payload = `data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`;
      wires.push({
        phase: phase.name,
        step,
        body,
        witness,
        reportedUsage,
        requestBodyUtf8Bytes: requestBytes.length,
        responseBodyUtf8Bytes: Buffer.byteLength(payload, 'utf8'),
      });
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(payload);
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
  if (!address || typeof address === 'string')
    throw new Error('TEST physical loopback address missing');
  const endpoint = `http://127.0.0.1:${address.port}`;
  const loopbackFetch = exactLoopbackFetch(endpoint, physicalFetch);
  const observedFetch: typeof fetch = (input, init) => {
    const witness = currentNativePreparationWitness();
    if (!witness) throw new Error('TEST physical generation native usage locator missing');
    dispatches.push({ ...witness });
    return loopbackFetch(input, init);
  };
  vi.stubGlobal('fetch', observedFetch);
  fixture.config = {
    keys: [
      {
        id: model.keyId,
        name: 'TEST loopback',
        protocol: 'openai-compatible',
        baseUrl: endpoint,
        apiKey: 'TEST-no-provider',
        models: [
          {
            id: model.modelId,
            alias: 'TEST finite model read responder',
            capability: 'text',
            enabled: true,
          },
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
            domain: 'TEST model receipt read',
            point: 'TEST original entry rollback',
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
  function turn(name: 'migrate' | 'recover') {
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
      let running: ReturnType<typeof terminalTurn> | undefined,
        outcome: Awaited<ReturnType<typeof terminalTurn>> | undefined;
      try {
        expect(session.permissionMode).toBe('discussion');
        expect(
          await nativeDialoguePorts.readNativeWorkbench!({
            projectPath: current.root,
            sessionId: session.id,
          }),
        ).toBeUndefined();
        phase = { name, sessionId: session.id, step: 0, ready: deferred() };
        running = terminalTurn(
          runtime.streamMessage({
            sessionId: session.id,
            content:
              name === 'migrate'
                ? 'TEST original calendar migration; ask me first.'
                : `TEST read the original entry ${JSON.stringify(originalRef)} with workbench status/discussion tools, then ask me before rollback.`,
            runPlan: prepareOrdinaryAuthorRunPlan(current.root),
            abortSignal: abort.signal,
            sendEvent: () => undefined,
          }),
        );
        await Promise.race([
          phase.ready.promise,
          running.then((result) => {
            throw new Error(`TEST native author question missing: ${JSON.stringify(result)}`);
          }),
        ]);
        const owner = { projectPath: current.root, sessionId: session.id },
          authority = await nativeDialoguePorts.readNativeWorkbench!(owner);
        expect(authority?.state).toBe('discussion');
        const question = authority!.question!,
          actual = observations.filter((item) => item.id === 'workbench_request_execution').at(-1)!
            .context.nativeTurnReference!;
        expect(question.proposedScope.taskId).toBe(actual.originalRequestId);
        expect(question.proposedScope.targets).toEqual(targets);
        expect(question.proposedScope.toolIds).toEqual(['scene_graph_update']);
        const bytes = readFileSync(current.file);
        if (name === 'recover') {
          expect(
            observations.filter((item) => item.id === 'workbench_read_discussion'),
          ).toHaveLength(1);
          expect(decodes.map((item) => item.step)).toEqual([3]);
          expect(observations.filter((item) => item.id === 'scene_graph_update')).toHaveLength(1);
        }
        await expect(
          nativeDialoguePorts.assertNativeWorkbenchEffect!({
            ...owner,
            originalRequestId: actual.originalRequestId,
            effect: { taskId: actual.originalRequestId, toolId: 'scene_graph_update', targets },
          }),
        ).rejects.toThrow('workbench-discussion');
        expect(
          (
            await nativeDialoguePorts.readNativeReadContext!({
              ...owner,
              originalRequestId: actual.originalRequestId,
              source: 'ordinary',
            })
          ).status,
        ).toBe('unavailable');
        expect(readFileSync(current.file)).toEqual(bytes);
        await nativeDialoguePorts.answerNativeWorkbenchExecution!({
          ...owner,
          id: `TEST-${name}-answer`,
          questionId: question.id,
          text: 'TEST author approves only this new original task and its displayed scope.',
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
        expect(outcome.status, outcome.status === 'rejected' ? String(outcome.error) : '').toBe(
          'fulfilled',
        );
        expect(phase.step).toBe(name === 'migrate' ? 3 : 5);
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
  const operationOf = (item: Observation): PiNativeOperationRef => {
    const ref = item.context.nativeTurnReference;
    if (!ref?.sessionId) throw new Error('TEST actual original native usage locator missing');
    return {
      projectPath: current.root,
      sessionId: ref.sessionId,
      originalRequestId: ref.originalRequestId,
    };
  };
  function assertReportedUsage(usage: PiNativeOperationUsage, name: 'migrate' | 'recover') {
    const reports = wires.filter((wire) => wire.phase === name),
      attempts = usage.byCallKey.flatMap((group) => group.attempts);
    expect(usage).toMatchObject({
      complete: true,
      calls: reports.length,
      hasUnknown: false,
      estimated: false,
      hasViolation: false,
      heldTokens: 0,
      totalTokens: reports.reduce((sum, wire) => sum + wire.reportedUsage.total_tokens, 0),
    });
    expect(attempts).toHaveLength(reports.length);
    for (const { witness, reportedUsage } of reports) {
      const matching = attempts.filter((attempt) => attempt.attemptId === witness.attemptId);
      expect(matching).toHaveLength(1);
      expect(matching[0]).toMatchObject({
        attemptId: witness.attemptId,
        conversationId: witness.conversationId,
        taskId: witness.taskId,
        phase: witness.phase,
        ordinal: witness.ordinal,
        status: 'settled',
        heldTokens: 0,
        tokens: reportedUsage.total_tokens,
        usage: {
          promptTokens: reportedUsage.prompt_tokens,
          completionTokens: reportedUsage.completion_tokens,
          totalTokens: reportedUsage.total_tokens,
        },
      });
      expect(matching[0].reservedTokens).toBeGreaterThanOrEqual(reportedUsage.total_tokens);
      const machine = records.filter(
        (record) =>
          record.inputTokens === reportedUsage.prompt_tokens &&
          record.outputTokens === reportedUsage.completion_tokens &&
          record.totalTokens === reportedUsage.total_tokens,
      );
      expect(machine).toHaveLength(1);
      expect(machine[0]).toMatchObject({
        protocol: 'openai-compatible',
        keyId: model.keyId,
        modelId: model.modelId,
        stream: true,
        success: true,
      });
      expect(machine[0]).not.toHaveProperty('thinkingTokens');
      expect(machine[0]).not.toHaveProperty('cacheReadTokens');
    }
  }

  const host = await ensureDialogueHost(current.root);
  hosts.push(host);
  const firstSession = await turn('migrate'),
    commit = observation('scene_graph_update', migrationCallId);
  expect(commit.params).toEqual(parameters(migrate));
  expect(commit.result.effectEvidence).toBeDefined();
  expect(commit.result.metadata).toMatchObject({
    type: 'author_time_plan_commit',
    ok: true,
    status: 'committed',
  });
  const output = parsed(commit.result.output);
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
  expect(JSON.stringify(object(commit.result.metadata).receipt).length).toBeGreaterThan(16000);
  const migratedCarrier = projectDocumentSchema.parse(
    readNativeChapterProjectDocumentWithSha(current.root).doc,
  ).scene_graph!.narrativeTime!;
  expect(migratedCarrier.calendars).toEqual(expect.arrayContaining(before.calendars));
  expect(migratedCarrier.calendars).toHaveLength(before.calendars.length + 1);
  expect(migratedCarrier.revision).toBe(migration.nextRevision);
  expect(migratedCarrier.calendars).toContainEqual(migration.to);
  expect(
    migratedCarrier.anchors.map(({ anchorId, revision, calendar }) => ({
      anchorId,
      revision,
      calendar,
    })),
  ).toEqual(
    migration.choices.map((choice) => ({
      anchorId: choice.anchorId,
      revision: choice.nextRevision,
      calendar: { calendarId: migration.to.calendarId, revision: migration.to.revision },
    })),
  );
  expect(migratedCarrier.plans.map(({ planId, revision }) => ({ planId, revision }))).toEqual(
    before.plans.map((plan) => ({ planId: plan.planId, revision: migration.nextRevision })),
  );
  const history = await readSessionPresentationHistory({
    projectPath: current.root,
    sessionId: firstSession,
    limit: 100,
  });
  expect(history.status).toBe('ok');
  if (history.status !== 'ok') throw new Error('TEST original native history unavailable');
  const entries = history.entries.filter(
    (entry) =>
      Array.isArray(entry.raw.model) &&
      objects(entry.raw.model).some(
        (message) => message.role === 'toolResult' && message.toolCallId === migrationCallId,
      ),
  );
  expect(entries).toHaveLength(1);
  const originalRef = { conversationId: history.conversationId, entryId: entries[0].entryId };
  const expectedEntry = { ...entries[0].raw };
  delete expectedEntry.presentationTask; // Display-only task projection is not entries.record.
  const firstOperation = operationOf(commit),
    firstUsage = await nativeDialoguePorts.readNativeOperationUsage!({ operation: firstOperation });
  expect(firstOperation.sessionId).toBe(firstSession);
  assertReportedUsage(firstUsage, 'migrate');
  const coldBytes = readFileSync(current.file);
  const counts = () => ({
    http: wires.length,
    tools: observations.length,
    contexts: contextCalls.mock.calls.length,
    machineRecords: records.length,
  });
  const coldCounts = counts();
  await host.close();
  await closeDialogueHostsForProject(current.root);
  hosts.splice(hosts.indexOf(host), 1);
  await closeAgentDb(current.root);
  const reopened = await ensureDialogueHost(current.root);
  hosts.push(reopened);
  expect(reopened).not.toBe(host);
  expect(counts()).toEqual(coldCounts);
  expect(readFileSync(current.file)).toEqual(coldBytes);
  expect(
    await nativeDialoguePorts.readNativeOperationUsage!({ operation: firstOperation }),
  ).toEqual(firstUsage);

  const secondSession = await turn('recover'),
    rollback = observation('scene_graph_update', 'TEST-recover-4');
  const secondOperation = operationOf(rollback),
    secondUsage = await nativeDialoguePorts.readNativeOperationUsage!({
      operation: secondOperation,
    });
  expect(secondSession).not.toBe(firstSession);
  expect(secondOperation.originalRequestId).not.toBe(firstOperation.originalRequestId);
  expect(secondOperation.sessionId).toBe(secondSession);
  assertReportedUsage(secondUsage, 'recover');
  expect(rollback.params).toEqual(issuedRollback);
  expect(rollback.result.effectEvidence).toBeDefined();
  expect(rollback.result.metadata).toMatchObject({
    type: 'author_time_plan_commit',
    ok: true,
    status: 'committed',
    source: await source(current.root),
  });
  expect(observations.filter((item) => item.id === 'scene_graph_update')).toHaveLength(2);
  expect(observations.filter((item) => item.id === 'workbench_request_execution')).toHaveLength(2);
  expect(observations.filter((item) => item.id === 'workbench_read_discussion')).toHaveLength(1);
  expect(decodes.map((item) => item.step)).toEqual([3, 4]);
  expect(wires).toHaveLength(8);
  expect(records).toHaveLength(8);
  expect(dispatches).toHaveLength(wires.length);
  expect(new Set(dispatches.map((witness) => witness.attemptId)).size).toBe(wires.length);
  const final = projectDocumentSchema.parse(
    readNativeChapterProjectDocumentWithSha(current.root).doc,
  );
  expect(final.scene_graph).toEqual(originalGraph);
  expect(final.novel).toEqual(current.document.novel);
  expect(final.scene_graph!.narrativeTime!.calendars).toEqual(before.calendars);
  expect(readFileSync(path.join(current.root, 'chapters/chapter.md'))).toEqual(prose);
  const finalHistory = await readSessionPresentationHistory({
    projectPath: current.root,
    sessionId: firstSession,
    limit: 100,
  });
  expect(finalHistory.status).toBe('ok');
  if (finalHistory.status !== 'ok') throw new Error('TEST immutable original history unavailable');
  const finalEntry = {
    ...finalHistory.entries.find((entry) => entry.entryId === originalRef!.entryId)!.raw,
  };
  delete finalEntry.presentationTask;
  expect(finalEntry).toEqual(expectedEntry);
  process.stdout.write(
    `TEST_NATIVE_CALENDAR_MODEL_READ ${JSON.stringify({
      version: 2,
      usagePolicy:
        'TEST-only synthetic provider-reported accounting fixture; not real inference tokens or measured financial cost; UTF8 bytes measured independently',
      measuredInferenceTokens: null,
      measuredFinancialCost: null,
      providerReportedUsage: wires.map(({ phase, step, witness, reportedUsage }) => ({
        phase,
        step,
        responseId: `TEST-${phase}-${step}`,
        nativeAttemptId: witness.attemptId,
        ...reportedUsage,
      })),
      originalRef,
      requestCount: wires.length,
      responseCount: wires.length,
      bodyBytes: wires.map(({ phase, step, requestBodyUtf8Bytes, responseBodyUtf8Bytes }) => ({
        phase,
        step,
        requestBodyUtf8Bytes,
        responseBodyUtf8Bytes,
      })),
      receiptDecodesFromActualHttp: decodes,
      machineUsage: records.map(
        ({
          callId,
          success,
          inputTokens,
          outputTokens,
          totalTokens,
          thinkingTokens,
          cacheReadTokens,
        }) => ({
          callId,
          success,
          inputTokens,
          outputTokens,
          totalTokens,
          thinkingTokens,
          cacheReadTokens,
        }),
      ),
      nativeAccounting: [firstUsage, secondUsage].map(
        ({ calls, totalTokens, heldTokens, hasUnknown, estimated, hasViolation, byCallKey }) => ({
          calls,
          fixtureReportedTokenTotal: totalTokens,
          heldTokens,
          hasUnknown,
          estimated,
          hasViolation,
          attempts: byCallKey.flatMap((group) => group.attempts),
        }),
      ),
    })}\n`,
  );
}

it('recovers the original large calendar receipt through model workbench reads and rolls back with fresh native authority', () => {
  caseWork = modelReadRecovery();
  return caseWork;
}, 60_000);
