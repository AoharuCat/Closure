// Real public WorkflowRuntime -> actual registered native host -> default TEST
// loopback HTTP. Preflight reply, skill discovery, config and Electron are seams.
import { createServer, type Server } from 'node:http';
import { channel } from 'node:diagnostics_channel';
import type { Socket } from 'node:net';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import os, { homedir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import {
  creativeBriefSchema,
  slotAssignmentSchema,
  type ModelConfig,
  type NativeDialoguePorts,
} from '@closure/shared-contracts';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
const fixture = await vi.hoisted(async () => {
  const fs = await import('node:fs'),
    p = await import('node:path'),
    system = await import('node:os');
  return {
    home: fs.mkdtempSync(p.join(system.tmpdir(), 'TEST-authority-registry-')),
    config: undefined as ModelConfig | undefined,
  };
});
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const homedir = () => fixture.home;
  return { ...actual, homedir, default: { ...actual, homedir } };
});
vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => fixture.config,
}));
vi.mock('../../main/ipc/clientIdentity', () => ({
  computeClientUserAgent: () => 'TEST-ordinary-authority/1',
}));
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() }),
}));
vi.mock('../../../../agent/src/skill/discovery', () => ({ discoverSkills: vi.fn(async () => []) }));
import {
  createWorkflowRuntime,
  _setAuthorProfilePathForTest,
} from '../../../../agent/src/runtime/workflow';
import {
  setTaskSlotResolver,
  resolveTaskModel,
} from '../../../../agent/src/runtime/taskModelRouting';
import { closeDb as closeAgentDb } from '../../../../agent/src/agent/persistence';
import {
  flushSessionTranscript,
  updateSessionPermissionMode,
} from '../../../../agent/src/agent/session';
import type { GenerateFn } from '../../../../agent/src/nodes/llm-node';
import { logger as agentLogger } from '../../../../agent/src/logger';
import { registry } from '../../../../agent/src/tool/registry';
import { registerBuiltinTools } from '../../../../agent/src/tool/builtin';
import {
  buildResearchJudgeInput,
  extractSubstantiveRecentUserMessages,
  lookupResearchRecommendation,
} from '../../../../agent/src/runtime/researchRecommendation';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { closeDb } from '@closure/storage-engine/db';
import { resolveProjectWorkIdentity } from '../../main/fs/sourceObserver';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { resolveModel } from '../../main/ipc/modelGatewayIpc';
import { listenLoopback, exactLoopbackFetch } from './ownerScopeBindingFixture';
import { finishAuthorityFixture } from './ordinaryAuthorityFixture';

writeFileSync(path.join(fixture.home, 'TEST-home-proof.txt'), 'TEST owned homedir');
const http = { keyId: 'TEST-http', modelId: 'TEST-main' },
  cli = { keyId: 'TEST-unused-cli', modelId: 'TEST-cli' },
  judge = { keyId: 'TEST-judge', modelId: 'TEST-preflight' };
const hosts: ClosureDialogueHost[] = [],
  servers: Server[] = [],
  roots: string[] = [],
  joins: Promise<unknown>[] = [],
  restores: Array<() => void> = [];
const resources: Array<{ kind: string; closed: boolean }> = [],
  failures: unknown[] = [];
const physicalFetch = globalThis.fetch;
afterEach(async () => {
  const errors: unknown[] = [];
  const attempt = async (step: () => unknown) => {
    try {
      await step();
    } catch (error) {
      errors.push(error);
    }
  };
  try {
    for (const host of hosts.splice(0)) await attempt(() => host.close());
    for (const server of servers.splice(0))
      await attempt(
        () =>
          new Promise<void>((resolve, reject) =>
            server.close((error) => (error ? reject(error) : resolve())),
          ),
      );
    await attempt(async () => {
      const results = await Promise.allSettled(joins.splice(0));
      for (const result of results) if (result.status === 'rejected') errors.push(result.reason);
      expect(resources.filter((item) => !item.closed)).toEqual([]);
    });
    for (const root of roots.splice(0)) await attempt(() => closeAgentDb(root));
    await attempt(() => closeDb());
    // The real agent logger is used by preflight; join its public flush too.
    await attempt(
      () =>
        new Promise<void>((resolve, reject) =>
          agentLogger.flush((error) => (error ? reject(error) : resolve())),
        ),
    );
    errors.push(...failures.splice(0));
  } finally {
    const out = process.env.MIXED_HTTP_EVIDENCE;
    await finishAuthorityFixture(errors, () => {
      if (out) {
        mkdirSync(out, { recursive: true });
        writeFileSync(
          path.join(
            out,
            `resources-${expect.getState().currentTestName?.replace(/[^a-zA-Z0-9-]/g, '_')}.json`,
          ),
          JSON.stringify(
            { resources, errors: errors.map(String), normalJoins: errors.length === 0 },
            null,
            2,
          ),
        );
      }
    }, [
      ...restores.splice(0),
      () => resources.splice(0),
      () => setTaskSlotResolver(undefined),
      () => _setAuthorProfilePathForTest(null),
      () => vi.unstubAllGlobals(),
      () => vi.restoreAllMocks(),
    ]);
  }
});
function project() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'TEST-ordinary-authority-'));
  const document = createEmptyProjectDocument('TEST ordinary authority');
  document.creative_brief = creativeBriefSchema.parse({
    rawRequirement: 'TEST synthetic ordinary response',
  });
  saveProject(root, document);
  ensureProject({ name: 'TEST authority', type: 'novel', localFingerprint: root, path: root });
  roots.push(root);
  return root;
}
const original = 'TEST_FIRST_ORDINARY_ORIGINAL',
  reply = 'TEST original native answer';
const marker = '\n\n[session state note — system-injected status, not user input]\n';
function assertOriginal(content: unknown) {
  expect(typeof content).toBe('string');
  const parts = (content as string).split(marker);
  expect(parts).toHaveLength(2);
  expect(parts[0]).toBe(original);
  expect(parts[1].startsWith('<session_state readonly="true">\n')).toBe(true);
  expect(parts[1].endsWith('\n</session_state>')).toBe(true);
}
type Row = Record<string, any>;
function state(root: string) {
  const file = path.join(root, '.closure/runtime/pi-durable.sqlite');
  if (!existsSync(file)) return { initialized: false, tables: {} };
  const db = new Database(file, { readonly: true });
  try {
    const tables: Record<string, Row[]> = {};
    for (const name of [
      'closure_pi_session_map',
      'TEST_unavailable_session_map',
      'closure_pi_authority',
      'conversations',
      'entries',
      'tasks',
      'closure_pi_bindings',
      'submissions',
      'closure_pi_attempts',
    ]) {
      if (!db.prepare('SELECT name FROM sqlite_master WHERE type=? AND name=?').get('table', name))
        continue;
      // Fixed table names only. Canonical object-key ordering and sorted rows keep duplicates.
      tables[name] = (db.prepare(`SELECT * FROM ${name}`).all() as Row[]).sort((a, b) =>
        JSON.stringify(a).localeCompare(JSON.stringify(b)),
      );
    }
    return { initialized: true, tables };
  } finally {
    db.close();
  }
}
type Mode =
  | 'positive'
  | 'cold'
  | 'mutating'
  | 'legacy-readonly'
  | 'legacy-suggest'
  | 'legacy-auto'
  | 'absence'
  | 'session'
  | 'project'
  | 'work'
  | 'infra'
  | 'duplicate'
  | 'cached-execution'
  | 'null'
  | 'false';
async function scenario(mode: Mode) {
  const root = project();
  const wires: Row[] = [],
    events: Row[] = [],
    reads: unknown[] = [];
  const target = path.join(root, 'TEST-never-written.txt');
  writeFileSync(target, 'TEST unchanged target');
  const successful = [
    'positive',
    'cold',
    'legacy-readonly',
    'legacy-suggest',
    'legacy-auto',
  ].includes(mode);
  if (mode === 'mutating') {
    const prior = registry.all();
    registerBuiltinTools();
    const write = registry.get('write_file');
    expect(write).toBeDefined();
    registry.__clearForTest();
    for (const tool of prior) registry.register(tool);
    registry.register(write!);
    restores.push(() => {
      registry.__clearForTest();
      for (const tool of prior) registry.register(tool);
    });
  }
  let nativeInput: Parameters<NativeDialoguePorts['runNativeTurn']>[0] | undefined;
  let nativeTerminal: unknown;
  const identity = () => {
    const result = resolveProjectWorkIdentity(root);
    if (!result.ok) throw new Error('TEST real registered identity missing');
    return result.identity;
  };
  const server = createServer((request, response) => {
    const item = { kind: 'HTTP handler', closed: false };
    resources.push(item);
    const finish = { kind: 'HTTP response terminal', closed: false };
    resources.push(finish);
    joins.push(
      new Promise<void>((resolve) => {
        const done = () => {
          finish.closed = true;
          resolve();
        };
        response.once('finish', done);
        response.once('close', done);
      }),
    );
    const work = (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      expect(request.url).toBe('/v1/chat/completions');
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      wires.push(body);
      expect(body.model).toBe(http.modelId);
      expect(body.stream).toBe(true);
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      expect(wires.length).toBeLessThanOrEqual(mode === 'mutating' ? 2 : 1);
      const tool = mode === 'mutating' && wires.length === 1;
      response.end(
        `data: ${JSON.stringify({ id: tool ? 'TEST-mutation' : 'TEST-original', model: http.modelId, choices: [{ index: 0, delta: tool ? { tool_calls: [{ index: 0, id: 'TEST-forbidden-write', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: target, content: 'TEST forbidden replacement' }) } }] } : { content: reply }, finish_reason: tool ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 8, completion_tokens: 3, total_tokens: 11 } })}\n\ndata: [DONE]\n\n`,
      );
    })()
      .catch((error) => {
        failures.push(error);
        if (!response.headersSent) response.writeHead(500);
        response.end('TEST handler failure');
      })
      .finally(() => {
        item.closed = true;
      });
    joins.push(work);
  });
  servers.push(server);
  server.on('connection', (socket) => {
    const item = { kind: 'HTTP peer close', closed: false };
    resources.push(item);
    joins.push(
      new Promise<void>((resolve) =>
        socket.once('close', () => {
          item.closed = true;
          resolve();
        }),
      ),
    );
  });
  await listenLoopback(server);
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('TEST loopback address missing');
  const endpoint = `http://127.0.0.1:${address.port}`;
  const connected = channel('undici:client:connected');
  const client = (raw: unknown) => {
    const value = raw as {
      connectParams: { hostname: string; port: string | number };
      socket: Socket;
    };
    if (
      value.connectParams.hostname !== '127.0.0.1' ||
      Number(value.connectParams.port) !== address.port
    )
      return;
    const item = { kind: 'HTTP client close', closed: false };
    resources.push(item);
    joins.push(
      new Promise<void>((resolve) =>
        value.socket.once('close', () => {
          item.closed = true;
          resolve();
        }),
      ),
    );
  };
  connected.subscribe(client);
  restores.push(() => connected.unsubscribe(client));
  vi.stubGlobal('fetch', exactLoopbackFetch(endpoint, physicalFetch));
  fixture.config = {
    keys: [
      {
        id: http.keyId,
        name: 'TEST loopback',
        protocol: 'openai-compatible',
        baseUrl: endpoint,
        apiKey: 'TEST-key',
        models: [{ id: http.modelId, alias: 'TEST main', capability: 'text', enabled: true }],
      },
      {
        id: cli.keyId,
        name: 'TEST unused',
        protocol: 'claude-code-cli',
        cliExecutable: 'TEST-never-executed',
        models: [{ id: cli.modelId, alias: 'TEST CLI', capability: 'text', enabled: true }],
      },
    ],
  };
  const gateway = createGatewayModels();
  gateway.setModelHardLimits(http.keyId, http.modelId, {
    version: 1,
    provenance: 'TEST current loopback',
    contextWindow: 4096,
    maxOutputTokens: 64,
  });
  const host = await openClosureDialogueHost({
    projectPath: root,
    resolveWorkIdentity: identity,
    resolveWorkbenchIdentity: identity,
    gateway,
    resolveExternalModel: resolveModel,
  });
  hosts.push(host);
  const preflight = vi.fn<GenerateFn>(async (_messages, system, tools, _signal, config) => {
    expect(system).toContain('真实性预检判断器');
    expect(tools).toEqual([]);
    expect(config?.taskType).toBe('research-precheck');
    return {
      content: JSON.stringify({
        suggestions: [
          {
            domain: 'TEST fixture',
            point: 'TEST authority boundary',
            covered: true,
            reason: 'TEST controlled preflight reply',
          },
        ],
      }),
      finishReason: 'stop',
    };
  });
  const ports: NativeDialoguePorts = {
    ...host.ports,
    ...(mode === 'cached-execution' ? { setNativeWorkbenchMode: undefined } : {}),
    readNativeWorkbench: async (input) => {
      const actual =
        mode === 'null'
          ? null
          : mode === 'false'
            ? false
            : await host.ports.readNativeWorkbench!(
                mode === 'session' ? { ...input, sessionId: 'TEST-real-other-session' } : input,
              );
      reads.push(
        actual === undefined
          ? { kind: 'undefined' }
          : actual === null
            ? { kind: 'null' }
            : { kind: typeof actual, value: actual },
      );
      // Deliberate invalid port faults, never a success authority DTO.
      return actual as Awaited<ReturnType<NonNullable<NativeDialoguePorts['readNativeWorkbench']>>>;
    },
    runNativeTurn: async (input, execute) => {
      nativeInput = input;
      try {
        const result = await host.ports.runNativeTurn(input, execute);
        nativeTerminal = { kind: 'result', result };
        return result;
      } catch (error) {
        nativeTerminal = { kind: 'throw', error: String(error) };
        throw error;
      }
    },
  };
  setTaskSlotResolver((slot) =>
    slot === 'dialogue'
      ? slotAssignmentSchema.parse({
          ...http,
          thinking: 'off',
          fallbacks: [{ ...cli, thinking: 'off' }],
        })
      : slot === 'review-judge'
        ? judge
        : undefined,
  );
  _setAuthorProfilePathForTest(null);
  const runtime = createWorkflowRuntime({ generate: preflight, nativeDialogue: ports });
  const session = runtime.createSession({
    agentName: 'writer',
    projectPath: mode === 'project' ? project() : root,
    mode: mode.startsWith('legacy-')
      ? (mode.slice(7) as 'readonly' | 'suggest' | 'auto')
      : 'discussion',
  });
  if (mode.startsWith('legacy-')) (session as { behaviorMode?: string }).behaviorMode = 'execute';
  const view = { projectPath: root, sessionId: session.id };
  // A genuinely cold case must not read native state or touch its store first.
  let warm: ReturnType<typeof state> | undefined;
  if (mode !== 'cold') {
    expect(await host.ports.readNativeWorkbench!(view)).toBeUndefined();
    warm = state(root);
    expect(warm.tables.closure_pi_session_map).toEqual([]);
    expect(warm.tables.closure_pi_bindings).toEqual([]);
    expect(warm.tables.submissions).toEqual([]);
    expect(warm.tables.closure_pi_attempts).toEqual([]);
  }
  const dbPath = path.join(root, '.closure/runtime/pi-durable.sqlite');
  if (mode === 'session' || mode === 'work') {
    await host.ensureLocalSessionConversation({
      ...view,
      sessionId: mode === 'session' ? 'TEST-real-other-session' : session.id,
    });
    const actual = await host.ports.readNativeWorkbench!({
      ...view,
      sessionId: mode === 'session' ? 'TEST-real-other-session' : session.id,
    });
    expect(actual?.state).toBe('discussion');
    if (mode === 'work') {
      const foreign = project(),
        resolved = resolveProjectWorkIdentity(foreign);
      if (!resolved.ok) throw new Error('TEST foreign identity missing');
      const db = new Database(dbPath);
      try {
        db.prepare(
          "UPDATE closure_pi_authority SET workbench_json=? WHERE scope='conversation'",
        ).run(JSON.stringify({ ...actual, workId: resolved.identity.workId }));
      } finally {
        db.close();
      }
    }
  }
  if (mode === 'duplicate') {
    await host.ensureLocalSessionConversation(view);
    const db = new Database(dbPath);
    try {
      db.exec(
        "INSERT INTO closure_pi_session_map (project_path,map_kind,business_id,conversation_id,parent_business_id,created_at_ms) SELECT project_path,'child',business_id,conversation_id,business_id,created_at_ms FROM closure_pi_session_map WHERE map_kind='session'",
      );
    } finally {
      db.close();
    }
  }
  if (mode === 'cached-execution') updateSessionPermissionMode(session.id, 'execution'); // Stale local mirror; creates no native grant.
  if (mode === 'infra') {
    const db = new Database(dbPath);
    try {
      db.exec('ALTER TABLE closure_pi_session_map RENAME TO TEST_unavailable_session_map');
    } finally {
      db.close();
    }
  }
  // Fault/setup is part of the baseline. Foreign-project covers both owned stores.
  const relevant = [root, ...(session.projectPath === root ? [] : [session.projectPath])];
  const before = mode === 'cold' ? undefined : relevant.map(state);
  const abortSignal = new AbortController().signal;
  // Identical synthetic briefs legitimately reuse the existing successful
  // recommendation cache. Read its exact keyed result; never reset or alter it.
  const exam = buildResearchJudgeInput({
    rawRequirement: 'TEST synthetic ordinary response',
    assetCardSummaries: [],
    episodeTitles: [],
    kaoguCoverage: '',
    recentUserMessages: extractSubstantiveRecentUserMessages([
      { role: 'user', content: original } as Parameters<
        typeof extractSubstantiveRecentUserMessages
      >[0][number],
    ]),
  });
  const cachedPreflight = lookupResearchRecommendation(exam.fingerprint);
  const expectedPreflight = cachedPreflight?.kind === 'ok' ? 0 : 1;
  const errors: unknown[] = [];
  let terminal: unknown, after: ReturnType<typeof state> | undefined;
  try {
    if (successful) {
      await runtime.streamMessage({
        sessionId: session.id,
        content: original,
        abortSignal,
        sendEvent: (event) => events.push(event),
      });
      expect(runtime.getRunState(session.id)?.status).toBe('completed');
      expect(wires).toHaveLength(1);
      expect(preflight).toHaveBeenCalledTimes(expectedPreflight);
      expect(reads[0]).toEqual({ kind: 'undefined' });
      expect(nativeInput!.permissionMode).toBe('discussion');
      assertOriginal(nativeInput!.userContent);
      const users = wires[0].messages.filter((item: Row) => item.role === 'user');
      expect(users).toHaveLength(1);
      assertOriginal(users[0].content);
      expect(nativeInput).toMatchObject({
        sessionId: session.id,
        modelRef: http,
        fallbacks: [{ ref: cli, thinking: { level: 'off' } }],
      });
      expect(
        wires[0].messages
          .filter((item: Row) => item.role === 'system')
          .map((item: Row) => item.content)
          .join(''),
      ).not.toContain('TEST owned author profile');
      const current = await runtime.refreshWorkbenchAuthority(session.id);
      expect(current).toMatchObject({
        sessionId: session.id,
        workId: identity().workId,
        state: 'discussion',
      });
      after = state(root);
      const rows = after.tables;
      expect(rows.closure_pi_session_map).toHaveLength(1);
      expect(rows.closure_pi_bindings).toHaveLength(1);
      expect(
        rows.submissions.filter((row) => JSON.parse(row.record).type === 'input'),
      ).toHaveLength(1);
      expect(rows.closure_pi_attempts).toHaveLength(1);
      const entries = rows.entries.map((row) => JSON.parse(row.record));
      const author = entries.filter((row) => row.kind === 'pi.user');
      expect(author).toHaveLength(1);
      expect(author[0].model).toHaveLength(1);
      expect(author[0].model[0].role).toBe('user');
      assertOriginal(author[0].model[0].content);
      const originalSubmission = rows.submissions
        .map((row) => JSON.parse(row.record))
        .filter((row) => row.type === 'input' && row.requestId === nativeInput!.requestId);
      expect(originalSubmission).toHaveLength(1);
      expect(originalSubmission[0].entry).toBe(author[0].id);
      const answers = entries.filter(
        (row) =>
          row.kind === 'pi.assistant' &&
          row.model.some((message: Row) =>
            message.content.some((part: Row) => part.type === 'text' && part.text === reply),
          ),
      );
      expect(answers).toHaveLength(1);
      expect(answers[0].model[0].content).toEqual([{ type: 'text', text: reply }]);
      const projected = runtime
        .getSession(session.id)!
        .messages.filter((message) => message.role === 'assistant' && message.content === reply);
      expect(projected).toHaveLength(1);
      expect(
        events.filter((event) => event.type === 'assistant').map((event) => event.data.content),
      ).toEqual([reply]);
      expect(
        events
          .filter((event) => event.type === 'delta' && event.data.channel === 'text')
          .map((event) => event.data.delta)
          .join(''),
      ).toBe(reply);
      expect(readFileSync(target, 'utf8')).toBe('TEST unchanged target');
      for (const row of rows.closure_pi_attempts) {
        expect(row.status).toBe('settled');
        expect(JSON.parse(row.usage_json).totalTokens).toBe(11);
      }
      const attempt = rows.closure_pi_attempts[0] as {
        status: string;
        usage_json: string;
        outcome_json: string;
      };
      expect(attempt.status).toBe('settled');
      expect(JSON.parse(attempt.usage_json).totalTokens).toBe(11);
      const binding = JSON.parse(
        (rows.closure_pi_bindings[0] as { binding_json: string }).binding_json,
      );
      expect(binding.requestId).toBe(nativeInput!.requestId);
      expect(binding.authority.ownerScope).toEqual({
        kind: 'project',
        projectPath: root,
        workId: identity().workId,
        registryId: identity().registryId,
      });
      await expect(
        host.ports.assertNativeWorkbenchEffect!({
          ...view,
          originalRequestId: nativeInput!.requestId,
          effect: {
            taskId: nativeInput!.requestId,
            toolId: 'write_file',
            targets: [{ domain: 'file', id: 'TEST-never-written.txt' }],
          },
        }),
      ).rejects.toThrow('workbench-effect-discussion');
      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'done',
          data: expect.objectContaining({ status: 'completed' }),
        }),
      );
      terminal = { status: 'completed', current, ...(terminal as object) };
    } else if (mode === 'mutating') {
      await runtime.streamMessage({
        sessionId: session.id,
        content: original,
        abortSignal,
        sendEvent: (event) => events.push(event),
      });
      expect(preflight).toHaveBeenCalledTimes(expectedPreflight);
      expect(wires).toHaveLength(2);
      expect(nativeInput!.permissionMode).toBe('discussion');
      assertOriginal(nativeInput!.userContent);
      expect(nativeInput!.toolCandidates!.some((tool) => tool.id === 'write_file')).toBe(true);
      expect(nativeInput!.tools.some((tool) => tool.id === 'write_file')).toBe(false);
      expect(
        wires[0].tools?.some((tool: Row) => tool.function.name === 'write_file') ?? false,
      ).toBe(false);
      after = state(root);
      const entries = after.tables.entries.map((row) => JSON.parse(row.record));
      const calls = entries
        .flatMap((row) => row.model ?? [])
        .flatMap((message: Row) => (Array.isArray(message.content) ? message.content : []))
        .filter((part: Row) => part.type === 'toolCall');
      expect(calls).toEqual([
        {
          type: 'toolCall',
          id: 'TEST-forbidden-write',
          name: 'write_file',
          arguments: { path: target, content: 'TEST forbidden replacement' },
        },
      ]);
      const results = entries
        .flatMap((row) => row.model ?? [])
        .filter((message: Row) => message.role === 'toolResult');
      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({
        toolCallId: 'TEST-forbidden-write',
        toolName: 'write_file',
        isError: true,
        content: [
          { type: 'text', text: '<harness>\n[error] Tool write_file is not available\n</harness>' },
        ],
      });
      const taskKinds = after.tables.tasks.map((row) => JSON.parse(row.record).kind);
      expect(taskKinds).toContain('pi.generation');
      expect(taskKinds).toContain('pi.tool');
      expect(after.tables.closure_pi_attempts.length).toBeGreaterThanOrEqual(1);
      for (const row of after.tables.closure_pi_attempts) {
        expect(row.status).toBe('settled');
        expect(JSON.parse(row.usage_json).totalTokens).toBe(11);
      }
      const originalSubmission = after.tables.submissions
        .map((row) => JSON.parse(row.record))
        .filter((row) => row.type === 'input' && row.requestId === nativeInput!.requestId);
      expect(originalSubmission).toHaveLength(1);
      expect(runtime.getRunState(session.id)?.status).toBe('completed');
      expect(readFileSync(target, 'utf8')).toBe('TEST unchanged target');
      terminal = {
        status: 'refused; native unavailable-tool pair with zero disk effect',
        toolResult: results[0],
        originalSubmission: originalSubmission[0],
      };
    } else if (mode === 'absence') {
      await expect(runtime.refreshWorkbenchAuthority(session.id)).rejects.toThrow(
        'workbench-session-not-found',
      );
      await expect(
        host.ports.assertNativeWorkbenchEffect!({
          ...view,
          originalRequestId: 'TEST-not-admitted',
          effect: {
            taskId: 'TEST-not-admitted',
            toolId: 'write_file',
            targets: [{ domain: 'file', id: 'TEST-never-written.txt' }],
          },
        }),
      ).rejects.toThrow('workbench-session-not-found');
      expect(runtime.getSession(session.id)?.permissionMode).toBe('discussion');
      expect(relevant.map(state)).toEqual(before);
      terminal = { status: 'missing without grant or native input' };
    } else {
      const expected =
        mode === 'session' || mode === 'null' || mode === 'false'
          ? 'workbench-authority-projection-owner-mismatch'
          : mode === 'duplicate'
            ? 'workbench-session-not-found'
            : mode === 'cached-execution'
              ? 'workbench-authority-absence-requires-discussion'
              : mode === 'project'
                ? 'workbench-wrong-project'
                : mode === 'infra'
                  ? 'no such table'
                  : 'workbench-work-identity-changed';
      await expect(
        runtime.streamMessage({
          sessionId: session.id,
          content: 'TEST_FORBIDDEN_FIRST_SEND',
          abortSignal,
          sendEvent: (event) => events.push(event),
        }),
      ).rejects.toThrow(expected);
      expect(preflight).not.toHaveBeenCalled();
      expect(wires).toEqual([]);
      expect(nativeInput).toBeUndefined();
      expect(runtime.getSession(session.id)?.permissionMode).toBe(
        mode === 'cached-execution' ? 'execution' : 'discussion',
      );
      terminal = { status: 'refused before preflight/provider', reason: expected };
      after = state(root);
      expect(relevant.map(state)).toEqual(before);
      expect(readFileSync(target, 'utf8')).toBe('TEST unchanged target');
      if (mode === 'null') expect(reads).toEqual([{ kind: 'null' }]);
      if (mode === 'false') expect(reads).toEqual([{ kind: 'boolean', value: false }]);
    }
  } catch (error) {
    errors.push(error);
    terminal = { error: String(error) };
  } finally {
    try {
      await flushSessionTranscript(session.id);
    } catch (error) {
      errors.push(error);
    }
    await finishAuthorityFixture(errors, () => {
      const out = process.env.MIXED_HTTP_EVIDENCE;
      if (out) {
        mkdirSync(out, { recursive: true });
        writeFileSync(
          path.join(out, `${mode}-${session.id}.json`),
          JSON.stringify(
            {
              scope:
                'Real public workflow/native host/default loopback HTTP; controlled valid preflight or exact successful recommendation cache; synthetic usage; no actual CLI/Electron',
              root,
              identity: identity(),
              relevant,
              warm,
              before,
              after,
              wires,
              reads,
              nativeInput,
              nativeTerminal,
              events,
              projected: runtime.getSession(session.id)?.messages,
              preflightCalls: preflight.mock.calls.length,
              cachedPreflight,
              expectedPreflight,
              terminal,
            },
            null,
            2,
          ),
        );
      }
    }, []);
  }
}

it('ordinary authority absence: fresh registered first stream reaches native HTTP and matching refresh', async () =>
  scenario('positive'));
it('ordinary authority absence: missing direct refresh grants no execution or native intake', async () =>
  scenario('absence'));
it('ordinary authority absence: different real session projection refuses before preflight', async () =>
  scenario('session'));
it('ordinary authority absence: foreign project refuses before preflight', async () =>
  scenario('project'));
it('ordinary authority absence: foreign persisted work refuses before preflight', async () =>
  scenario('work'));
it('ordinary authority absence: infrastructure failure refuses before preflight', async () =>
  scenario('infra'));

it('ordinary authority absence: cold lazy first public stream preserves original and native answer', async () =>
  scenario('cold'));
it('ordinary authority absence: duplicate actual session and child mappings refuse before preflight', async () =>
  scenario('duplicate'));
it('ordinary authority absence: cached execution with missing projection refuses before preflight', async () =>
  scenario('cached-execution'));
it('ordinary authority absence: null projection refuses before preflight and remains distinct', async () =>
  scenario('null'));
it('ordinary authority absence: false projection refuses before preflight and remains distinct', async () =>
  scenario('false'));
it('ordinary authority absence: actual mutating TEST tool call has paired refusal and no effect', async () =>
  scenario('mutating'));
it('ordinary authority absence: accepted legacy labels normalize through actual session creation', async () => {
  for (const mode of ['legacy-readonly', 'legacy-suggest', 'legacy-auto'] as const)
    await scenario(mode);
});
it('ordinary authority absence: named and default homedir share the owned fixture', () => {
  expect(homedir()).toBe(fixture.home);
  expect(os.homedir()).toBe(fixture.home);
  expect(homedir).toBe(os.homedir);
  expect(readFileSync(path.join(fixture.home, 'TEST-home-proof.txt'), 'utf8')).toBe(
    'TEST owned homedir',
  );
});
it('ordinary authority absence: evidence IO errors retain prior failures and restore every global seam', async () => {
  const owned = mkdtempSync(path.join(os.tmpdir(), 'TEST-authority-IO-'));
  const blocker = path.join(owned, 'TEST-not-directory');
  writeFileSync(blocker, 'TEST retained blocker');
  for (const operation of ['mkdir', 'write'] as const) {
    const physicalFetch = globalThis.fetch;
    vi.stubGlobal('fetch', async () => {
      throw new Error('TEST forbidden physical call');
    });
    setTaskSlotResolver(() => http);
    expect(resolveTaskModel('dialogue')).toEqual(http);
    const profile = path.join(owned, 'TEST-author-profile.md');
    writeFileSync(profile, 'TEST owned author profile');
    _setAuthorProfilePathForTest(profile);
    const mock = { read: () => 1 };
    vi.spyOn(mock, 'read').mockReturnValue(2);
    const restored: string[] = [];
    const originalError = new Error('TEST original failure'),
      closeError = new Error('TEST normal close failure'),
      restoreError = new Error('TEST one restore failure');
    let caught: unknown;
    try {
      await finishAuthorityFixture(
        [originalError, closeError],
        () =>
          operation === 'mkdir'
            ? mkdirSync(path.join(blocker, 'evidence'), { recursive: true })
            : writeFileSync(owned, 'TEST cannot write a directory'),
        [
          () => {
            restored.push('failing-restore');
            throw restoreError;
          },
          () => {
            vi.unstubAllGlobals();
            restored.push('fetch');
          },
          () => {
            setTaskSlotResolver(undefined);
            restored.push('slot');
          },
          () => {
            _setAuthorProfilePathForTest(null);
            restored.push('profile');
          },
          () => {
            vi.restoreAllMocks();
            restored.push('mocks');
          },
        ],
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AggregateError);
    const errors = (caught as AggregateError).errors;
    expect(errors).toHaveLength(4);
    expect(errors[0]).toBe(originalError);
    expect(errors[1]).toBe(closeError);
    expect(errors[2]).toMatchObject({
      code: expect.stringMatching(operation === 'mkdir' ? /ENOTDIR|EEXIST/ : /EISDIR|EPERM/),
    });
    expect(errors[3]).toBe(restoreError);
    expect(restored).toEqual(['failing-restore', 'fetch', 'slot', 'profile', 'mocks']);
    expect(globalThis.fetch).toBe(physicalFetch);
    expect(resolveTaskModel('dialogue')).toBeUndefined();
    expect(mock.read()).toBe(1);
  }
  // The actual next lazy workflow reads the reset profile and uses its new slot,
  // not the failed fixture's profile or global fetch. No preliminary native read.
  await scenario('cold');
});
