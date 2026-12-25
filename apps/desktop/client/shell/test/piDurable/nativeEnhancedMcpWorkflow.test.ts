import Database from 'better-sqlite3';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { inspect } from 'node:util';
import { afterEach, expect, it, vi } from 'vitest';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import {
  enhancedGenerationConfigSchema,
  flatQuoted,
  stringifyFlatYaml,
  WORKSPACE_DIRECTORY_NAME,
  type PiNativeToolSpec,
  type PiNativeTurnEvent,
  type TextGenerationRequest,
  type TextGenerationResponse,
} from '@closure/shared-contracts';
import type { EnhancedRequirementIR } from '@closure/desktop-agent';
import { ENHANCED_TVD_BOOT_PROTOCOL } from '../../../../agent/src/runtime/enhancedGeneration/workspace';
import type { ClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';
import type { NativeEnhancedGoalState } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedGoalStore';
import type { NativeEnhancedConversationReceipt } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedConversation';
import { resolveTurnControlsToolManifest } from '@closure/pi-runtime-host/runtime/piDurable/piBlobStore';

const physical = vi.hoisted(() => ({
  home: '',
  generate: undefined as
    | ((request: TextGenerationRequest, wire: unknown) => Promise<TextGenerationResponse>)
    | undefined,
  decide: undefined as
    | typeof import('@closure/pi-runtime-host/runtime/piDurable/nativeDecisionHttp').dispatchNativeDecisionHttp
    | undefined,
}));
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const homedir = () => physical.home || actual.homedir();
  return { ...actual, homedir, default: { ...actual, homedir } };
});
vi.mock('electron', () => ({
  app: { getPath: () => physical.home || process.env.APPDATA!, isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn() },
}));
// Only the final model/decision physical I/O is scripted. Config, gateway wire
// preparation/parsing, registry capture, native tools, approvals, SDK stdio,
// compiler, validator, budget settlement and formal Pi publication stay real.
vi.mock('@closure/pi-runtime-host/runtime/piDurable/piTextCarrier', async (original) => {
  const actual = await original<typeof import('@closure/pi-runtime-host/runtime/piDurable/piTextCarrier')>();
  return {
    ...actual,
    generatePiTextAttempt: (...args: Parameters<typeof actual.generatePiTextAttempt>) => {
      const [resolved, request, context, ...rest] = args;
      return actual.generatePiTextAttempt(
        resolved,
        request,
        {
          ...context,
          fetch: async (url, init) => {
            expect(String(url)).toBe('https://offline-mcp.invalid/v1/chat/completions');
            const wire = JSON.parse(String(init?.body));
            if (!physical.generate) throw new Error('unexpected physical MCP-workflow model I/O');
            const response = await physical.generate(request, wire);
            const message = {
              role: 'assistant',
              content: response.text,
              ...(response.toolCalls
                ? {
                    tool_calls: response.toolCalls.map((tool, index) => ({
                      index,
                      id: tool.id,
                      type: 'function',
                      function: { name: tool.name, arguments: tool.arguments },
                    })),
                  }
                : {}),
            };
            const finish = response.toolCalls ? 'tool_calls' : 'stop';
            const usage = { prompt_tokens: 8, completion_tokens: 3, total_tokens: 11 };
            if (!wire.stream)
              return Response.json({
                id: 'TEST-mcp',
                model: resolved.modelId,
                choices: [{ index: 0, message, finish_reason: finish }],
                usage,
              });
            return new Response(
              `data: ${JSON.stringify({
                id: 'TEST-mcp',
                model: resolved.modelId,
                choices: [{ index: 0, delta: message, finish_reason: null }],
              })}\n\n` +
                `data: ${JSON.stringify({
                  id: 'TEST-mcp',
                  model: resolved.modelId,
                  choices: [{ index: 0, delta: {}, finish_reason: finish }],
                  usage,
                })}\n\ndata: [DONE]\n\n`,
              { headers: { 'content-type': 'text/event-stream' } },
            );
          },
        },
        ...rest,
      );
    },
  };
});
vi.mock('@closure/pi-runtime-host/runtime/piDurable/nativeDecisionHttp', async (original) => {
  const actual = await original<typeof import('@closure/pi-runtime-host/runtime/piDurable/nativeDecisionHttp')>();
  return {
    ...actual,
    dispatchNativeDecisionHttp: (...args: Parameters<typeof actual.dispatchNativeDecisionHttp>) => {
      if (!physical.decide) throw new Error('unexpected physical MCP-workflow decision I/O');
      return physical.decide(...args);
    },
  };
});

import { _setModelConfigDirForTest } from '@closure/shell-core/config/configPathsAndSecrets';
import { readModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import { closeDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import {
  closeDialogueHostsForProject,
  ensureDialogueHost,
  nativeDialoguePorts,
  prepareOrdinaryAuthorRunPlan,
} from '../../main/runtime/piDurable/dialogueHostRegistry';
import { extensionOccurrenceKey, mcpManifestRevision } from '@closure/pi-runtime-host/mcp/durableBinding';
import {
  countServerToolCalls,
  projectMcpJson,
  readLifecycleEvents,
  stdioServerEntry,
  waitForPidExit,
} from '../mcpBinding/bindingFixture';
import { rmBestEffort } from '../rmBestEffort';

const model = { keyId: 'TEST-mcp-model', modelId: 'TEST-mcp-text' };
const judge = { keyId: 'TEST-mcp-judge', modelId: 'gemini-decision-1' };
const serverId = 'TEST-selected-records';
const original =
  'TEST_PRIVATE_ORIGINAL_GOAL: Explain how harbor keepers maintain tide clocks, using the selected remote records tool.';
const failedDraft = 'TEST_PRIVATE_FAILED_DRAFT: I cannot produce the requested explanation.';
const explicitArgs = {
  text: 'TEST_EXPLICIT_REMOTE_RECORD: Keepers compare the tide clock with observed tides every day.',
};
const accepted =
  'Harbor keepers maintain tide clocks by comparing them with the observed tides every day.';
const solverProse = 'TEST_PRIVATE_SOLVER_PROSE: Remote record checked in the workspace.';
const remoteCallId = 'TEST-solver-remote-record';
const sessionId = 'TEST-mcp-author';
let project: string | undefined,
  host: ClosureDialogueHost | undefined,
  childPid: number | undefined;
let controller = new AbortController(),
  failure: unknown,
  evidence: (() => unknown) | undefined;

afterEach(async ({ task }) => {
  controller.abort();
  const home = physical.home,
    cleanupErrors: unknown[] = [];
  try {
    if (project) await closeDialogueHostsForProject(project);
  } catch (error) {
    cleanupErrors.push(error);
  }
  try {
    if (childPid !== undefined && !(await waitForPidExit(childPid)))
      throw new Error(`MCP fixture server still running: ${childPid}`);
  } catch (error) {
    cleanupErrors.push(error);
  }
  try {
    closeDb();
  } catch (error) {
    cleanupErrors.push(error);
  }
  try {
    if (home && (task.result?.state === 'fail' || cleanupErrors.length)) {
      // Close the actual host/server/databases first. Keep the original private
      // error/cause and the closed fixture itself for the first real blocker.
      const file =
        project && path.join(project, WORKSPACE_DIRECTORY_NAME, 'runtime/pi-durable.sqlite');
      let native: unknown;
      if (file && existsSync(file)) {
        const db = new Database(file, { readonly: true, fileMustExist: true });
        try {
          const tables = new Set(
            (
              db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all() as {
                name: string;
              }[]
            ).map((row) => row.name),
          );
          native = Object.fromEntries(
            [
              'tasks',
              'closure_pi_boundary',
              'closure_pi_attempts',
              'closure_pi_bindings',
              'closure_pi_session_map',
              'closure_pi_enhanced_goals',
              'closure_pi_occurrences',
              'closure_pi_decisions',
            ]
              .filter((table) => tables.has(table))
              .map((table) => [table, db.prepare(`SELECT * FROM ${table}`).all()]),
          );
        } finally {
          db.close();
        }
      }
      writeFileSync(
        path.join(home, 'failure.txt'),
        inspect(
          {
            failure: failure ?? task.result?.errors,
            cleanupErrors,
            evidence: evidence?.(),
            native,
          },
          { depth: 24, maxStringLength: null },
        ),
      );
      console.error(`[mcp-workflow-failure-fixture] ${home}`);
    } else if (home) rmBestEffort(home);
  } finally {
    if (project) revokePath(project);
    _setModelConfigDirForTest(null);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    physical.generate = undefined;
    physical.decide = undefined;
    physical.home = '';
    project = undefined;
    host = undefined;
    childPid = undefined;
    failure = undefined;
    evidence = undefined;
  }
  if (cleanupErrors.length)
    throw new AggregateError(cleanupErrors, 'MCP workflow fixture did not close cleanly.');
});

function proposal(prompt: string): EnhancedRequirementIR {
  const input = JSON.parse(prompt) as {
    sources: Array<{ id: string; revision: string; hash: string; text: string; kind: string }>;
    fields: EnhancedRequirementIR['fields'];
    materials: EnhancedRequirementIR['materials'];
  };
  const source = input.sources.find((item) => item.kind === 'requirements')!;
  expect(source.text).toContain(original);
  const identities = input.sources.map(({ id, revision, hash }) => ({ id, revision, hash }));
  const anchors = [
    {
      ...identities.find((item) => item.id === source.id)!,
      locator: `utf16:0:${source.text.length}`,
    },
  ];
  return {
    version: 'closure-requirements/1',
    revision: 'TEST-mcp-requirements-v1',
    sources: identities,
    fields: input.fields,
    materials: input.materials,
    requirements: [{ id: 'remote-clock-answer', interpretation: 'semantic', anchors }],
    assertions: [
      {
        id: 'content-string',
        requirementIds: ['remote-clock-answer'],
        anchors,
        predicate: { kind: 'type', path: ['content'], type: 'string' },
      },
      {
        id: 'remote-grounding',
        requirementIds: ['remote-clock-answer'],
        anchors,
        predicate: {
          kind: 'semantic',
          predicate: 'remote-record-grounded-clock-answer',
          revision: '1',
          operands: { topic: 'harbor tide clock maintenance' },
          materialIds: [],
        },
      },
    ],
    expression: {
      op: 'all',
      args: ['content-string', 'remote-grounding'].map((id) => ({ op: 'assertion', id })),
    },
  };
}

it('runs explicitly selected remote MCP through authored TVD red/edit/green and formal Pi readback with private arguments', async () => {
  try {
    controller = new AbortController();
    physical.home = mkdtempSync(path.join(tmpdir(), 'TEST-enhanced-mcp-'));
    const root = path.join(physical.home, 'work');
    project = root;
    mkdirSync(root);
    allowPath(root);
    const document = createEmptyProjectDocument('Selected remote MCP');
    saveProject(root, document);
    ensureProject({ name: document.meta.name, type: 'novel', localFingerprint: root, path: root });
    const workspace = path.join(root, WORKSPACE_DIRECTORY_NAME);
    mkdirSync(workspace, { recursive: true });
    writeFileSync(
      path.join(workspace, 'run-budget-plans.json'),
      JSON.stringify({
        schema: 1,
        defaultPlanId: 'TEST-mcp-author',
        plans: { 'TEST-mcp-author': { ceilingTokens: 8_000_000 } },
      }),
    );
    writeFileSync(
      path.join(workspace, 'model-hard-limits.json'),
      JSON.stringify({
        schemaVersion: 1,
        models: {
          [model.keyId]: {
            version: 1,
            provenance: 'TEST-offline-mcp',
            contextWindow: 200000,
            maxOutputTokens: 4096,
          },
        },
      }),
    );
    const configDir = path.join(physical.home, 'model');
    mkdirSync(path.join(configDir, 'keys'), { recursive: true });
    _setModelConfigDirForTest(configDir);
    writeFileSync(
      path.join(configDir, 'keys/text.yaml'),
      stringifyFlatYaml({
        id: model.keyId,
        name: model.keyId,
        protocol: 'openai-compatible',
        baseUrl: 'https://offline-mcp.invalid/v1',
        apiKey: 'TEST-not-an-account',
        'models.0.id': model.modelId,
        'models.0.alias': model.modelId,
        'models.0.capability': 'text',
        'models.0.enabled': true,
      }),
    );
    writeFileSync(
      path.join(configDir, 'keys/judge.yaml'),
      stringifyFlatYaml({
        id: judge.keyId,
        name: judge.keyId,
        protocol: 'openai-compatible',
        apiKey: 'TEST-not-an-account',
        decision: flatQuoted(
          JSON.stringify({
            backend: 'google-decisions',
            endpoint: 'https://generativelanguage.googleapis.com/v1beta/decisions',
          }),
        ),
        'models.0.id': judge.modelId,
        'models.0.alias': judge.modelId,
        'models.0.capability': 'decision',
        'models.0.enabled': true,
      }),
    );
    const enhanced = enhancedGenerationConfigSchema.parse({
      executionMode: 'tvd',
      manualEnabled: true,
      evaluator: judge,
    });
    writeFileSync(
      path.join(configDir, 'enhanced-generation.yaml'),
      stringifyFlatYaml({ enhancedGeneration: flatQuoted(JSON.stringify(enhanced)) }),
    );
    expect(readModelConfigFromDisk().enhancedGeneration).toEqual(enhanced);

    const sent: Array<{ id?: string | number; method?: string; params?: unknown }> = [];
    const send = StdioClientTransport.prototype.send;
    vi.spyOn(StdioClientTransport.prototype, 'send').mockImplementation(function (
      this: StdioClientTransport,
      ...args: Parameters<typeof send>
    ) {
      // Transparent observation at the actual SDK wire; the original transport
      // still sends every message to the unchanged stdio server fixture.
      const message = structuredClone(args[0]) as (typeof sent)[number];
      if (message.method === 'tools/call') sent.push(message);
      return send.apply(this, args);
    });
    host = await ensureDialogueHost(root);
    const lifecycleLog = path.join(physical.home, 'mcp-lifecycle.jsonl');
    await host.mcp.loadConfig(
      projectMcpJson({
        [serverId]: stdioServerEntry({ lifecycleLog, marker: 'TEST-enhanced-mcp-server' }),
      }),
    );
    const connected = await host.mcp.connectServer(serverId);
    childPid = connected.status.childPid;
    expect(connected.status.state).toBe('connected');
    expect(childPid).toBeDefined();
    const selected = connected.entries.find((entry) => entry.remoteName === 'echo');
    expect(selected).toBeDefined();
    if (!selected) throw new Error('actual MCP catalog has no echo tool');
    const unselected = connected.entries.filter((entry) => entry.hostId !== selected.hostId);
    expect(unselected.length).toBeGreaterThan(0);
    const selectedTools = host.mcp.selectNativeTools([selected.hostId]);
    expect(selectedTools).toHaveLength(1);
    const selectedSpec = selectedTools[0];
    expect(selectedSpec).toMatchObject({
      id: selected.providerSafeName,
      parametersJson: selected.inputSchema,
    });
    expect(selectedSpec.manifestRevision).toMatch(/^closure-mcp-selection-v1:/);
    const resolveSelectedTools = async () => {
      controller.signal.throwIfAborted();
      // The same production selector requalifies the connected catalog. Frozen
      // selection/currentness is enforced by native admission, not a local def.
      return host!.mcp.selectNativeTools([selected.hostId]);
    };
    const nativeFile = path.join(workspace, 'runtime/pi-durable.sqlite');
    const read = <T>(fn: (db: Database.Database) => T): T => {
      const db = new Database(nativeFile, { readonly: true, fileMustExist: true });
      try {
        return fn(db);
      } finally {
        db.close();
      }
    };
    const goal = () =>
      read((db) => {
        const rows = db.prepare('SELECT state_json FROM closure_pi_enhanced_goals').all() as {
          state_json: string;
        }[];
        expect(rows).toHaveLength(1);
        return JSON.parse(rows[0].state_json) as NativeEnhancedGoalState;
      });
    const history = async () => {
      const value = await nativeDialoguePorts.readNativeSessionHistory!({
        projectPath: root,
        sessionId,
        limit: 100,
      });
      expect(value.status, inspect(value)).toBe('ok');
      if (value.status !== 'ok')
        throw new Error('MCP workflow public history unavailable', { cause: value });
      return JSON.stringify(value.entries);
    };
    const timeline: string[] = [],
      events: PiNativeTurnEvent[] = [];
    let compiled: EnhancedRequirementIR | undefined,
      physicalFailure: unknown,
      normalCalls = 0,
      solverCalls = 0;
    let approval: { decisionId: string; payloadHash: string } | undefined,
      solverConversationId: string | undefined;
    evidence = () => ({
      timeline,
      normalCalls,
      solverCalls,
      approval,
      solverConversationId,
      sent,
      serverEvents: readLifecycleEvents(lifecycleLog),
      physicalFailure,
    });
    physical.decide = async (prepared, signal, _limits, onDispatch) => {
      try {
        signal.throwIfAborted();
        onDispatch();
        const request = prepared.request;
        const payload = JSON.parse(
          request.input
            .filter((part) => part.type === 'text')
            .map((part) => part.text)
            .join('\n'),
        );
        let choice: string;
        if (request.requestId.startsWith('fidelity-')) {
          expect(payload.ir).toEqual(compiled);
          choice = 'faithful';
        } else {
          choice = payload.candidate?.content === accepted ? 'completed' : 'not-completed';
          if (request.requestId.startsWith('released-goal-')) {
            expect(goal()).toMatchObject({
              completed: false,
              publication: { status: 'confirmed' },
            });
            expect(payload.nativeEffects.readbackConfirmed).toBe(true);
            expect(payload.nativeEffects.receipt.kind).toBe(
              'native-enhanced-conversation-publication',
            );
            expect(await history()).not.toContain(accepted);
            expect(JSON.stringify(events)).not.toContain(accepted);
            timeline.push('formal-readback-before-final-goal');
          }
        }
        return {
          status: 200,
          body: {
            answers: Object.fromEntries(
              request.questions.map((question) => {
                if (question.type !== 'choice' || !question.choices.includes(choice))
                  throw new Error(`unexpected MCP decision ${request.requestId}`);
                return [
                  question.id,
                  {
                    type: 'choice',
                    choice,
                    probabilities: Object.fromEntries(
                      question.choices.map((item) => [item, item === choice ? 1 : 0]),
                    ),
                  },
                ];
              }),
            ),
            usage: { total_input_tokens: 5, total_output_tokens: 0 },
          },
        };
      } catch (error) {
        physicalFailure = error;
        throw error;
      }
    };
    physical.generate = async (request, encoded) => {
      try {
        const messages = request.messages,
          serialized = JSON.stringify(messages);
        const system = messages
          .filter((message) => message.role === 'system')
          .map((message) => message.content)
          .join('\n');
        const wire = encoded as { tools?: { function: { name: string } }[] };
        const names = wire.tools?.map((tool) => tool.function.name) ?? [];
        for (const entry of unselected) expect(names).not.toContain(entry.providerSafeName);
        const result = (id: string) =>
          messages.find((message) => message.role === 'tool' && message.toolCallId === id);
        let text = '',
          toolCalls: TextGenerationResponse['toolCalls'];
        const tool = (name: string, id: string, args: Record<string, unknown> = {}) => {
          expect(names).toContain(name);
          toolCalls = [{ name, id, arguments: JSON.stringify(args) }];
        };
        if (system.includes('Compile the requested source-bound requirement IR.')) {
          expect(names).toEqual([]);
          const content = messages.filter((message) => message.role === 'user').at(-1)?.content;
          const prompt =
            typeof content === 'string'
              ? content
              : content
                  ?.filter((part) => part.type === 'text')
                  .map((part) => part.text)
                  .join('\n');
          compiled = proposal(prompt!);
          text = JSON.stringify(compiled);
          timeline.push('compiled');
        } else if (system.includes(ENHANCED_TVD_BOOT_PROTOCOL)) {
          solverCalls++;
          expect(serialized).not.toContain(original);
          expect(serialized).not.toContain(failedDraft);
          expect(
            names.filter((name) =>
              connected.entries.some((entry) => entry.providerSafeName === name),
            ),
          ).toEqual([selectedSpec.id]);
          const invalid = result('mcp-red'),
            remote = result(remoteCallId),
            data = result('mcp-data');
          const written = result('mcp-write'),
            valid = result('mcp-green');
          if (!invalid) tool('tvd_run_validator', 'mcp-red');
          else if (!remote) {
            expect(JSON.parse(String(invalid.content)).value.completed).toBe(false);
            timeline.push('workspace-red');
            expect(countServerToolCalls(readLifecycleEvents(lifecycleLog))).toBe(0);
            const mappings = read(
              (db) =>
                db
                  .prepare(
                    "SELECT conversation_id FROM closure_pi_session_map WHERE map_kind='child' AND business_id LIKE 'enhanced-tvd:%'",
                  )
                  .all() as { conversation_id: string }[],
            );
            expect(mappings).toHaveLength(1);
            solverConversationId = mappings[0].conversation_id;
            // Simulated author approves only these explicit params through the
            // real host API, after the actual native conversation was admitted.
            approval = host!.mcp.approveToolCall({
              sessionId: solverConversationId,
              hostId: selected.hostId,
              params: explicitArgs,
            });
            expect(approval.decisionId).toBeTruthy();
            timeline.push('author-approved-exact-call');
            tool(selectedSpec.id, remoteCallId, explicitArgs);
          } else if (!data) {
            expect(String(remote.content)).toContain(`echo: ${explicitArgs.text}`);
            expect(countServerToolCalls(readLifecycleEvents(lifecycleLog))).toBe(1);
            timeline.push('actual-remote-result-consumed');
            tool('tvd_read_data', 'mcp-data');
          } else if (!written)
            tool('tvd_write_data', 'mcp-write', {
              expectedRevision: JSON.parse(String(data.content)).value.revision,
              data: { content: accepted },
            });
          else if (!valid) {
            expect(JSON.parse(String(written.content)).ok).toBe(true);
            tool('tvd_run_validator', 'mcp-green');
          } else {
            expect(JSON.parse(String(valid.content)).value.completed).toBe(true);
            timeline.push('workspace-green');
            text = solverProse;
          }
        } else {
          normalCalls++;
          expect(normalCalls).toBe(1);
          expect(serialized).toContain(original);
          expect(names).toEqual([selectedSpec.id]);
          expect(countServerToolCalls(readLifecycleEvents(lifecycleLog))).toBe(0);
          text = failedDraft;
          timeline.push('normal-failed');
        }
        return {
          model: model.modelId,
          text,
          finishReason: toolCalls ? 'tool_use' : 'stop',
          ...(toolCalls ? { toolCalls } : {}),
          usage: { promptTokens: 8, completionTokens: 3, totalTokens: 11 },
        };
      } catch (error) {
        physicalFailure = error;
        throw error;
      }
    };
    vi.stubGlobal('fetch', () => {
      throw new Error('unexpected network outside owned physical I/O');
    });
    const tools = await resolveSelectedTools();
    const capture = nativeDialoguePorts.captureNativeAuthorOperation!({
      projectPath: root,
      permissionMode: 'readonly',
      tools,
      roleToolCandidates: {},
    });
    expect(capture).toBeDefined();
    // Native MCP uses the real installed extension; only local definitions need
    // an agent solver bridge. Selection itself grants no call approval.
    const outcome = await nativeDialoguePorts.runNativeTurn(
      {
        projectPath: root,
        sessionId,
        requestId: 'TEST-mcp-authored-1',
        userContent: original,
        systemPrompt: 'Answer accurately using the explicitly selected remote tool.',
        modelRef: model,
        tools,
        toolCandidates: tools,
        resolveTools: resolveSelectedTools,
        permissionMode: 'readonly',
        operationCapture: capture,
        runPlan: prepareOrdinaryAuthorRunPlan(root),
        abort: controller.signal,
        onEvent: (event) => events.push(event),
      },
      async () => {
        throw new Error('MCP tool escaped its actual installed native extension');
      },
    );
    if (physicalFailure) throw physicalFailure;
    expect(outcome.status, inspect(outcome, { depth: 20 })).toBe('completed');
    const completed = goal();
    expect(completed).toMatchObject({
      family: 'chat',
      completed: true,
      normalAttempts: 0,
      solverAttempts: 1,
      candidate: { data: { content: accepted } },
      publication: { status: 'confirmed' },
    });
    expect(normalCalls).toBe(0);
    expect(solverCalls).toBeGreaterThan(0);
    expect(timeline).toEqual([
      'compiled',
      'workspace-red',
      'author-approved-exact-call',
      'actual-remote-result-consumed',
      'workspace-green',
      'formal-readback-before-final-goal',
    ]);

    expect(sent).toHaveLength(1);
    expect(sent[0].params).toEqual({ name: 'echo', arguments: explicitArgs });
    const serverEvents = readLifecycleEvents(lifecycleLog);
    expect(countServerToolCalls(serverEvents)).toBe(1);
    expect(
      serverEvents
        .filter((event) => event.event === 'received' && event.method === 'tools/call')
        .map((event) => event.id),
    ).toEqual([sent[0].id]);
    expect(
      serverEvents
        .filter((event) => event.event === 'responded' && event.method === 'tools/call')
        .map((event) => event.id),
    ).toEqual([sent[0].id]);
    for (const privateText of [
      original,
      failedDraft,
      ENHANCED_TVD_BOOT_PROTOCOL,
      solverProse,
      'TEST-mcp-requirements-v1',
    ]) {
      expect(JSON.stringify(sent)).not.toContain(privateText);
    }
    const occurrenceKey = extensionOccurrenceKey(
      solverConversationId!,
      selected.hostId,
      remoteCallId,
    );
    read((db) => {
      expect(
        db
          .prepare(
            'SELECT tool_id,session_id,status,params_hash,manifest_revision FROM closure_pi_occurrences WHERE occurrence_key=?',
          )
          .get(occurrenceKey),
      ).toEqual({
        tool_id: selected.hostId,
        session_id: solverConversationId,
        status: 'confirmed',
        params_hash: approval!.payloadHash,
        manifest_revision: mcpManifestRevision(selected.catalogRevision),
      });
      expect(
        db
          .prepare(
            'SELECT scope,scope_id,tool_id,payload_hash,decision FROM closure_pi_decisions WHERE decision_id=?',
          )
          .get(approval!.decisionId),
      ).toEqual({
        scope: 'session',
        scope_id: solverConversationId,
        tool_id: selected.hostId,
        payload_hash: approval!.payloadHash,
        decision: 'approved',
      });
      const occurrence = db
        .prepare(
          'SELECT authority_json,evidence_json FROM closure_pi_occurrences WHERE occurrence_key=?',
        )
        .get(occurrenceKey) as { authority_json: string; evidence_json: string };
      expect(JSON.parse(occurrence.evidence_json)).toMatchObject({
        kind: 'mcp-call',
        serverId,
        hostId: selected.hostId,
        remoteName: selected.remoteName,
        catalogRevision: selected.catalogRevision,
        connectionGeneration: selected.connectionGeneration,
      });
      const authority = db
        .prepare(
          "SELECT actor,project_path FROM closure_pi_authority WHERE scope='session' AND scope_id=?",
        )
        .get(solverConversationId!) as { actor: string; project_path: string };
      expect(authority.actor).toBeTruthy();
      expect(authority.project_path).toBe(root);
      expect(JSON.parse(occurrence.authority_json)).toMatchObject({
        actor: authority.actor,
        projectPath: root,
      });
      expect(
        db
          .prepare('SELECT actor FROM closure_pi_decisions WHERE decision_id=?')
          .get(approval!.decisionId),
      ).toEqual({ actor: authority.actor });
    });
    type Binding = {
      authority: { revisions: Record<string, string> };
      runBudget: { budgetRef: string };
    };
    const bindings = read((db) =>
      (
        db
          .prepare('SELECT conversation_id,request_id,binding_json FROM closure_pi_bindings')
          .all() as { conversation_id: string; request_id: string; binding_json: string }[]
      ).map((row) => ({ ...row, value: JSON.parse(row.binding_json) as Binding })),
    );
    const parent = bindings.find(
      (row) => row.request_id === completed.ref.operation.originalRequestId,
    )!;
    const solver = bindings.find((row) => row.conversation_id === solverConversationId)!;
    expect(parent.value.runBudget.budgetRef).toBeTruthy();
    expect(solver.value.runBudget.budgetRef).toBe(parent.value.runBudget.budgetRef);
    for (const binding of [parent, solver]) {
      const controls = JSON.parse(binding.value.authority.revisions['closure.turn-controls']);
      const manifest = read((db) =>
        resolveTurnControlsToolManifest(controls, {
          resolveBlob: (sha256) =>
            (
              db.prepare('SELECT payload_json FROM closure_pi_blobs WHERE sha256=?').get(sha256) as
                | { payload_json: string }
                | undefined
            )?.payload_json,
        }),
      );
      expect(
        manifest.filter((tool: PiNativeToolSpec) =>
          connected.entries.some((entry) => entry.providerSafeName === tool.id),
        ),
      ).toEqual([selectedSpec]);
    }
    const decisions = read(
      (db) =>
        db
          .prepare(
            "SELECT attempt_id,conversation_id,status,outcome_json FROM closure_pi_attempts WHERE json_type(outcome_json,'$.nativeDecision') IS NOT NULL",
          )
          .all() as {
          attempt_id: string;
          conversation_id: string;
          status: string;
          outcome_json: string;
        }[],
    );
    expect(decisions.length).toBeGreaterThan(0);
    const publicHistory = await history(),
      publicEvents = JSON.stringify(events);
    expect(publicHistory).toContain(accepted);
    expect(publicEvents).toContain(accepted);
    for (const row of decisions) {
      const decision = JSON.parse(row.outcome_json).nativeDecision;
      expect(row.status).toBe('settled');
      expect(decision.budgetRef).toBe(parent.value.runBudget.budgetRef);
      expect(
        bindings.find(
          (binding) =>
            binding.conversation_id === row.conversation_id &&
            binding.request_id === decision.operation.originalRequestId,
        )?.value.runBudget.budgetRef,
      ).toBe(parent.value.runBudget.budgetRef);
      for (const privateId of [row.attempt_id, decision.requestId]) {
        expect(publicHistory).not.toContain(privateId);
        expect(publicEvents).not.toContain(privateId);
      }
    }
    const receipt = completed.publication.receipt as NativeEnhancedConversationReceipt;
    read((db) => {
      const entry = db
        .prepare('SELECT record FROM entries WHERE id=? AND conversation_id=?')
        .get(receipt.entryId, Number(receipt.conversationId)) as { record: string };
      expect(JSON.parse(entry.record)).toMatchObject({
        kind: 'closure.enhanced-answer',
        data: { candidateSha256: completed.candidate!.hash },
        model: [{ role: 'assistant', content: [{ type: 'text', text: accepted }] }],
      });
      expect(
        db.prepare('SELECT status FROM submissions WHERE id=?').get(receipt.submissionId),
      ).toEqual({ status: 'done' });
    });
    for (const privateText of [
      failedDraft,
      solverProse,
      ENHANCED_TVD_BOOT_PROTOCOL,
      'TEST-mcp-requirements-v1',
      remoteCallId,
      explicitArgs.text,
    ]) {
      expect(publicHistory).not.toContain(privateText);
      expect(publicEvents).not.toContain(privateText);
    }
  } catch (error) {
    failure = error;
    throw error;
  }
}, 150_000);
