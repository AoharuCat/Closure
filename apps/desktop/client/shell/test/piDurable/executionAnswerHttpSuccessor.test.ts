// Real workflow/question channel, native author records, default HTTP driver and
// loopback SSE. Only config/logging/Electron and the remote-tool routing seam are
// fixtures. No native record or tool result is manufactured in the happy path.
import { createServer, type Server } from 'node:http';
import { mkdtempSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import type { ModelConfig, WorkbenchAuthority } from '@closure/shared-contracts';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import {
  createWorkflowRuntime,
  registerBuiltinTools,
  setTaskSlotResolver,
} from '@closure/desktop-agent';
import { setExecuteToolFn } from '../../../../agent/src/tool/remote';
import { _setAuthorProfilePathForTest } from '../../../../agent/src/runtime/workflow';
const fixture = vi.hoisted(() => ({ config: undefined as ModelConfig | undefined }));
vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => fixture.config,
}));
vi.mock('../../main/ipc/clientIdentity', () => ({
  computeClientUserAgent: () => 'owned-TEST-author-answer/1',
}));
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() }),
}));
import { captureNativeAuthorOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import {
  readWorkbenchInputOrigin,
  workbenchInputOriginSchema,
} from '@closure/pi-runtime-host/runtime/piDurable/workbenchInputOrigin';
import { assertWorkbenchExecutionSuccessor } from '@closure/pi-runtime-host/runtime/piDurable/workbenchExecutionSuccessor';
import type { SqliteValue } from '@earendil-works/pi-durable/storage/sqlite';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { assertNativeToolLoadoutDelta } from '@closure/pi-runtime-host/runtime/piDurable/workbenchExternalSuccessor';
import { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import type { Message } from '@earendil-works/pi-ai';
import type { ToolCall } from '@earendil-works/pi-ai';
import { resolveModel } from '../../main/ipc/modelGatewayIpc';
import { exactLoopbackFetch, listenLoopback } from './ownerScopeBindingFixture';

const hosts: ClosureDialogueHost[] = [],
  servers: Server[] = [],
  aborts: AbortController[] = [];
afterEach(async () => {
  for (const abort of aborts.splice(0)) abort.abort();
  setExecuteToolFn(undefined);
  setTaskSlotResolver(undefined);
  const failures: unknown[] = [];
  try {
    for (const host of hosts.splice(0)) {
      try {
        await host.close();
      } catch (error) {
        failures.push(error);
      }
    }
    for (const server of servers.splice(0)) {
      try {
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
      } catch (error) {
        failures.push(error);
      }
    }
  } finally {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  }
  if (failures.length)
    throw new AggregateError(failures, 'TEST author-answer normal close failures');
});
type Wire = {
  stream?: boolean;
  messages: Array<{
    role: string;
    content?: string;
    tool_call_id?: string;
    tool_calls?: Array<{ id: string }>;
  }>;
  tools?: Array<{ function: { name: string } }>;
};
const ref = { keyId: 'TEST-author-http', modelId: 'TEST-author-model' };
const cli = { keyId: 'TEST-never-selected-cli', modelId: 'TEST-never-selected-cli-model' };

it.each([
  { allow: false, tamper: false, supplement: false },
  { allow: true, tamper: false, supplement: false },
  { allow: false, tamper: true, supplement: false },
  { allow: false, tamper: false, supplement: true },
  { allow: true, tamper: false, supplement: true },
  { allow: false, tamper: true, supplement: true },
])(
  'default native HTTP after real author answer allow=$allow tamper=$tamper supplement=$supplement preserves native evidence',
  async ({ allow, tamper, supplement }) => {
    const root = mkdtempSync(path.join(tmpdir(), 'TEST-execution-answer-'));
    saveProject(root, createEmptyProjectDocument('TEST author-answer owned work'));
    const formalBefore = readFileSync(path.join(root, 'project.yaml'));
    _setAuthorProfilePathForTest(path.join(root, 'owned-author.md'));
    registerBuiltinTools();
    setTaskSlotResolver(() => ({ ...ref, fallbacks: [cli] }));
    const wires: Wire[] = [],
      rawBodies: string[] = [],
      handlerErrors: unknown[] = [];
    const nativeEvents: unknown[] = [];
    let initial: WorkbenchAuthority | undefined,
      continued: WorkbenchAuthority | undefined,
      scopeTaskId: string | undefined,
      published = false;
    const server = createServer((request, response) => {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const raw = Buffer.concat(chunks).toString('utf8');
        rawBodies.push(raw);
        expect(request.url).toBe('/v1/chat/completions');
        expect(request.headers.authorization).toBe('Bearer TEST-author-key');
        const wire = JSON.parse(raw) as Wire;
        wires.push(wire);
        const index = wires.length;
        let call:
          | { id: string; type: string; function: { name: string; arguments: string } }
          | undefined;
        if (index === 1)
          call = {
            id: 'discover-workbench',
            type: 'function',
            function: {
              name: 'discover_tools',
              arguments: JSON.stringify({ toolIds: ['workbench_read', 'rewrite_passage'] }),
            },
          };
        else if (index === 2)
          call = {
            id: 'read-authority',
            type: 'function',
            function: { name: 'workbench_read', arguments: '{}' },
          };
        else if (index === 3) {
          const result = wire.messages.filter((m) => m.role === 'tool');
          expect(result).toHaveLength(2);
          expect(result[1].tool_call_id).toBe('read-authority');
          initial = JSON.parse(result[1].content!) as WorkbenchAuthority;
          expect(initial.state).toBe('discussion');
          expect(initial.grant).toBeUndefined();
          call = {
            id: 'request-authority',
            type: 'function',
            function: {
              name: 'workbench_request_execution',
              arguments: JSON.stringify({
                id: 'TEST-author-question',
                text: 'TEST may I rewrite chapter one?',
                expectedRevision: initial.revision,
                scope: {
                  taskId: 'model-placeholder',
                  goal: 'TEST only rewrite chapter one',
                  targets: [{ domain: 'chapter', id: '1' }],
                  toolIds: ['rewrite_passage'],
                  termination: { kind: 'task', taskId: 'model-placeholder' },
                },
              }),
            },
          };
        } else {
          expect(index).toBe(4);
          if (supplement)
            expect(
              wire.messages.some(
                (message) =>
                  message.role === 'user' &&
                  message.content?.includes('TEST D4 exact supplemental condition.'),
              ),
            ).toBe(true);
          const results = wire.messages.filter((m) => m.role === 'tool');
          expect(results.map((m) => m.tool_call_id)).toEqual([
            'discover-workbench',
            'read-authority',
            'request-authority',
          ]);
          const actual = JSON.parse(results[2].content!) as WorkbenchAuthority;
          expect(actual).toMatchObject({
            workId: initial!.workId,
            sessionId: initial!.sessionId,
            state: allow ? 'execution' : 'discussion',
            revision: initial!.revision + 2,
          });
          expect(actual.question).toBeUndefined();
          continued = actual;
          const effect = {
            projectPath: root,
            sessionId: session.id,
            originalRequestId: scopeTaskId!,
            effect: {
              taskId: scopeTaskId!,
              toolId: 'rewrite_passage',
              targets: [{ domain: 'chapter' as const, id: '1' }],
            },
          };
          // Prove effects while the original native task is still active, before
          // its final response naturally retires a task-scoped grant.
          if (allow) {
            await host.ports.assertNativeWorkbenchEffect!(effect);
            await expect(
              host.ports.assertNativeWorkbenchEffect!({
                ...effect,
                effect: {
                  ...effect.effect,
                  targets: [{ domain: 'chapter', id: 'foreign-chapter' }],
                },
              }),
            ).rejects.toThrow('workbench-scope-exceeded');
          } else
            await expect(host.ports.assertNativeWorkbenchEffect!(effect)).rejects.toThrow(
              'workbench-discussion',
            );

          if (allow) expect(actual.grant?.scope.taskId).not.toBe('model-placeholder');
          else expect(actual.grant).toBeUndefined();
          expect(wire.tools?.some((t) => t.function.name === 'rewrite_passage')).toBe(allow);
        }
        const id = `TEST-author-response-${index}`;
        const delta = call
          ? { role: 'assistant', tool_calls: [{ index: 0, ...call }] }
          : { role: 'assistant', content: 'TEST actual author answer continued.' };
        const frame = {
          id,
          object: 'chat.completion.chunk',
          model: ref.modelId,
          choices: [{ index: 0, delta, finish_reason: call ? 'tool_calls' : 'stop' }],
          usage: { prompt_tokens: 8, completion_tokens: 3, total_tokens: 11 },
        };
        response.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' });
        response.end(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`);
      })().catch((error) => {
        handlerErrors.push(error);
        if (!response.headersSent) response.writeHead(500, { 'content-type': 'text/plain' });
        response.end('TEST author-answer handler failed');
      });
    });
    servers.push(server);
    await listenLoopback(server);
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('TEST missing loopback address');
    const endpoint = `http://127.0.0.1:${address.port}`;
    vi.stubGlobal('fetch', exactLoopbackFetch(endpoint, globalThis.fetch));
    fixture.config = {
      keys: [
        {
          id: ref.keyId,
          name: 'TEST author loopback',
          protocol: 'openai-compatible',
          baseUrl: endpoint,
          apiKey: 'TEST-author-key',
          models: [{ id: ref.modelId, alias: 'TEST HTTP', capability: 'text', enabled: true }],
        },
        {
          id: cli.keyId,
          name: 'TEST never selected',
          protocol: 'claude-code-cli',
          cliExecutable: 'TEST-never-executed',
          models: [
            { id: cli.modelId, alias: 'TEST unused CLI', capability: 'text', enabled: true },
          ],
        },
      ],
    };
    const gateway = createGatewayModels();
    gateway.setModelHardLimits(ref.keyId, ref.modelId, {
      version: 1,
      provenance: 'TEST-author-answer-loopback',
      contextWindow: 32768,
      maxOutputTokens: 4096,
    });
    const host = await openClosureDialogueHost({
      projectPath: root,
      gateway,
      resolveExternalModel: resolveModel,
      runBudgetPlans: { resolve: () => ({ ceilingTokens: 100000 }) },
    });
    hosts.push(host);
    const runtime = createWorkflowRuntime({
      nativeDialogue: {
        ...host.ports,
        captureNativeAuthorOperation: (input) =>
          captureNativeAuthorOperation(input, { planId: 'TEST-author-plan' }, () => ({
            ceilingTokens: 100000,
          })),
      },
      generate: async () => {
        throw new Error('TEST no second model executor');
      },
    });
    const session = runtime.createSession({
      agentName: 'TEST author',
      projectPath: root,
      mode: 'discussion',
    });
    setExecuteToolFn(async (id, params, ctx) => {
      const owner = { projectPath: ctx.projectDir, sessionId: ctx.sessionId };
      if (id === 'workbench_request_execution') {
        const actual = await host.ports.requestNativeWorkbenchExecution!({
          ...(params as object),
          ...owner,
        } as Parameters<NonNullable<typeof host.ports.requestNativeWorkbenchExecution>>[0]);
        published = true;
        return { title: id, output: JSON.stringify(actual) };
      }
      if (id === 'workbench_read')
        return { title: id, output: JSON.stringify(await host.ports.readNativeWorkbench!(owner)) };
      throw new Error(`TEST forbidden effect tool ${id}`);
    });
    const abort = new AbortController();
    aborts.push(abort);
    let done = false,
      failure: unknown;
    const run = runtime.streamMessage({
      sessionId: session.id,
      content: 'TEST ask permission before any chapter change.',
      runPlan: { planId: 'TEST-author-plan' },
      abortSignal: abort.signal,
      sendEvent: (event) => nativeEvents.push(event),
    });
    void run.then(
      () => {
        done = true;
      },
      (error) => {
        failure = error;
      },
    );
    try {
      await vi.waitFor(
        () => {
          if (failure || (done && !published))
            throw new Error(`TEST ended before question: ${String(failure)}`);
          expect(published).toBe(true);
        },
        { timeout: 15000 },
      );
      expect(wires).toHaveLength(3);
      const current = await host.ports.readNativeWorkbench!({
        projectPath: root,
        sessionId: session.id,
      });
      expect(current?.question?.proposedScope.taskId).not.toBe('model-placeholder');
      scopeTaskId = current!.question!.proposedScope.taskId;
      if (supplement) {
        const target = await host.ports.readNativeWorkbenchTarget!({
          projectPath: root,
          sessionId: session.id,
        });
        expect(target).toBeDefined();
        const receipt = await host.ports.sendNativeWorkbenchMessage!({
          id: 'TEST-D4-extra',
          target: target!,
          text: 'TEST D4 exact supplemental condition.',
        });
        expect(['queued', 'admitted']).toContain(receipt.state);
      }
      const answerText = allow
        ? 'TEST yes, only that scoped chapter.'
        : 'TEST no, stay in discussion.';
      await host.ports.answerNativeWorkbenchExecution!({
        projectPath: root,
        sessionId: session.id,
        id: 'TEST-real-answer',
        questionId: 'TEST-author-question',
        text: answerText,
        allow,
        ...(allow ? { scope: current!.question!.proposedScope } : {}),
        expectedRevision: current!.revision,
      });
      if (tamper) {
        // Fault injection touches only this fixture DB, after genuine author CAS.
        const db = new Database(path.join(root, '.closure/runtime/pi-durable.sqlite'));
        try {
          db.prepare(
            "UPDATE entries SET record=json_set(record,'$.kind','TEST-unknown-metadata') WHERE json_extract(record,'$.kind')='closure.workbench-execution-answer'",
          ).run();
          if (supplement)
            db.prepare(
              "UPDATE entries SET record=json_set(record,'$.kind','TEST-renamed-question') WHERE json_extract(record,'$.kind')='closure.workbench-execution-question'",
            ).run();
        } finally {
          db.close();
        }
      }
      await runtime.refreshWorkbenchAuthority(session.id);
      runtime.resolveQuestion(session.id, 'workbench-execution:TEST-author-question', {
        kind: 'write',
        text: answerText,
      });
      if (tamper) {
        await expect(run).rejects.toThrow('native-http-successor-execution-metadata-kind');
        expect(wires).toHaveLength(3);
        expect(handlerErrors).toEqual([]);
        expect(readFileSync(path.join(root, 'project.yaml'))).toEqual(formalBefore);
        return;
      }
      await run;
      const actualAuthority = await host.ports.readNativeWorkbench!({
        projectPath: root,
        sessionId: session.id,
      });
      expect(actualAuthority?.state).toBe(allow ? 'execution' : 'discussion');
      expect(actualAuthority?.revision).toBe(initial!.revision + 2);
      if (allow) expect(actualAuthority?.grant?.revokedAtMs).toBeUndefined();
      expect(handlerErrors).toEqual([]);
      expect(wires).toHaveLength(4);
      expect(readFileSync(path.join(root, 'project.yaml'))).toEqual(formalBefore);
      const db = new Database(path.join(root, '.closure/runtime/pi-durable.sqlite'), {
        readonly: true,
      });
      try {
        const attempts = db
          .prepare(
            "SELECT * FROM closure_pi_attempts WHERE phase='generation' ORDER BY admitted_at_ms,attempt_id",
          )
          .all() as Array<{ status: string; usage_json: string; outcome_json: string }>;
        expect(attempts).toHaveLength(4);
        expect(attempts.every((r) => r.status === 'settled')).toBe(true);
        expect(attempts.map((r) => JSON.parse(r.usage_json).totalTokens)).toEqual([11, 11, 11, 11]);
        const entries = db.prepare('SELECT record FROM entries ORDER BY id').all() as Array<{
          record: string;
        }>;
        expect(
          entries.filter((r) => JSON.parse(r.record).kind === 'closure.workbench-input'),
        ).toHaveLength(supplement ? 1 : 0);
        expect(
          entries.filter((r) => JSON.parse(r.record).kind === 'closure.workbench-execution-answer'),
        ).toHaveLength(1);
        if (!supplement) {
          // Reuse the actual committed native batch for focused hostile-data cases;
          // do not manufacture a second permission ledger or an accepted tool result.
          const actual = (
            db.prepare('SELECT id,record FROM entries ORDER BY id').all() as Array<{
              id: number;
              record: string;
            }>
          ).map((row) => ({ id: row.id, entry: JSON.parse(row.record) }));
          const question = actual.find(
            (row) => row.entry.kind === 'closure.workbench-execution-question',
          )!;
          const assistant = actual
            .filter((row) => row.id < question.id && row.entry.kind === 'pi.assistant')
            .at(-1)!;
          const lastAssistant = actual.filter((row) => row.entry.kind === 'pi.assistant').at(-1)!;
          const batch = actual.filter((row) => row.id > assistant.id && row.id < lastAssistant.id);
          const calls = assistant.entry.model[0].content.filter(
            (part: { type: string }) => part.type === 'toolCall',
          ) as ToolCall[];
          const tx: Pick<BetterSqliteTransactionContext, 'getSync' | 'allSync'> = {
            getSync: <T extends object>(sql: string, ...params: SqliteValue[]) =>
              db.prepare(sql).get(...params) as T | undefined,
            allSync: <T extends object>(sql: string, ...params: SqliteValue[]) =>
              db.prepare(sql).all(...params) as T[],
          };
          const check = (rows: typeof batch, authority = continued) =>
            assertWorkbenchExecutionSuccessor(tx, {
              rows: rows.map((row) => ({ id: row.id, record: JSON.stringify(row.entry) })),
              calls,
              conversationId: String(question.entry.conversationId),
              originalRequestId: current!.question!.proposedScope.taskId,
              projectPath: root,
              authority,
            });
          expect(() => check(batch)).not.toThrow();
          if (allow) {
            const messages = actual
              .filter((row) => row.id < lastAssistant.id)
              .flatMap((row) => row.entry.model ?? []) as Message[];
            const expectedTools = getCurrentTools(messages).map((tool) => ({
              id: tool.name,
              description: tool.description,
              parametersJson: { ...tool.parameters },
            }));
            const rows = batch.filter((row) => row.entry.kind === 'pi.system');
            expect(rows).toHaveLength(1);
            const validate = (systems: typeof rows) =>
              assertNativeToolLoadoutDelta({
                rows: systems.map((row) => ({ record: JSON.stringify(row.entry) })),
                messages,
                expectedTools,
                carrier: {
                  conversationId: String(question.entry.conversationId),
                  task: String(lastAssistant.entry.byTaskId),
                },
              });
            expect(() => validate(rows)).not.toThrow();
            const deltas: Array<(rows: typeof batch) => void> = [
              (rows) => {
                rows[0].entry.byTaskId = 99999;
              },
              (rows) => {
                rows[0].entry.conversationId = 99999;
              },
              (rows) => {
                rows[0].entry.model[0].content = 'unproved system instruction';
              },
              (rows) => {
                rows[0].entry.model[0].toolsAdded[0].description += ' forged';
              },
              (rows) => {
                rows[0].entry.model[0].toolsRemoved.pop();
              },
              (rows) => {
                rows[0].entry.model[0].toolsAdded.push({
                  name: 'foreign-tool',
                  description: 'forged',
                  parameters: {},
                });
              },
            ];
            for (const mutate of deltas) {
              const changed = structuredClone(rows);
              mutate(changed);
              expect(() => validate(changed)).toThrow();
            }
          }

          const mutations: Array<(rows: typeof batch) => void> = [
            (rows) => {
              rows[0].entry.kind = 'TEST-unrelated-metadata';
            },
            (rows) => {
              rows[1].entry.model = [];
            },
            (rows) => {
              rows[1].entry.data.text = ' ' + rows[1].entry.data.text;
            },
            (rows) => {
              rows[1].entry.byTaskId = 99999;
            },
            (rows) => {
              rows[0].entry.data.workId = 'foreign-work';
            },
            (rows) => {
              rows[1].entry.data.sessionId = 'foreign-session';
            },
            (rows) => {
              rows[1].entry.data.requestId = 'uncommitted-answer';
            },
            (rows) => {
              rows[0].entry.data.scope.taskId = 'foreign-original';
            },
            (rows) => {
              rows.push(rows[1]);
            },
            (rows) => {
              [rows[0], rows[1]] = [rows[1], rows[0]];
            },
            (rows) => {
              rows.splice(0, 1);
            },
            (rows) => {
              rows.splice(1, 1);
            },
            (rows) => {
              rows[1].id = rows[2].id + 1;
              rows[1].entry.id = rows[1].id;
            },
            (rows) => {
              rows[2].entry.model[0].content[0].text = JSON.stringify({
                ...continued,
                revision: continued!.revision - 1,
              });
            },
            (rows) => {
              rows[2].entry.model[0].toolCallId = 'foreign-call';
            },
          ];
          for (const mutate of mutations) {
            const rows = structuredClone(batch);
            mutate(rows);
            expect(() => check(rows)).toThrow();
          }
          expect(() => check(batch, { ...continued!, revision: continued!.revision + 1 })).toThrow(
            'execution-authority',
          );
        } else {
          // Read the actual dispatched preparation proof, not a manufactured intake
          // receipt. The same native reader independently qualifies its frozen rows.
          const actual = (
            db.prepare('SELECT id,record FROM entries ORDER BY id').all() as Array<{
              id: number;
              record: string;
            }>
          ).map((row) => ({ id: row.id, entry: JSON.parse(row.record) }));
          const question = actual.find(
            (row) => row.entry.kind === 'closure.workbench-execution-question',
          )!;
          const assistant = actual
            .filter((row) => row.id < question.id && row.entry.kind === 'pi.assistant')
            .at(-1)!;
          const dispatched = db
            .prepare(
              "SELECT task_id,cutoff,outcome_json FROM closure_pi_attempts WHERE phase='generation' ORDER BY admitted_at_ms DESC LIMIT 1",
            )
            .get() as { task_id: string; cutoff: string; outcome_json: string };
          const origin = workbenchInputOriginSchema.parse(
            JSON.parse(dispatched.outcome_json).workbenchInputOrigin,
          );
          const tx: Pick<BetterSqliteTransactionContext, 'getSync' | 'allSync'> = {
            getSync: <T extends object>(sql: string, ...params: SqliteValue[]) =>
              db.prepare(sql).get(...params) as T | undefined,
            allSync: <T extends object>(sql: string, ...params: SqliteValue[]) =>
              db.prepare(sql).all(...params) as T[],
          };
          expect(
            readWorkbenchInputOrigin(tx, {
              candidate: origin,
              conversationId: origin.conversationId,
              taskId: dispatched.task_id,
              originalRequestId: scopeTaskId!,
              projectPath: root,
            }),
          ).toEqual(origin);
          const proof = {
            origin,
            taskId: dispatched.task_id,
            afterEntryId: assistant.id,
            cutoff: Number(dispatched.cutoff),
          };
          const batch = actual.filter(
            (row) =>
              row.id > proof.afterEntryId &&
              row.id <= proof.cutoff &&
              row.entry.kind !== 'closure.workbench-input',
          );
          const calls = assistant.entry.model[0].content.filter(
            (part: { type: string }) => part.type === 'toolCall',
          ) as ToolCall[];
          const check = (rows: typeof batch, supplementProof: typeof proof | null = proof) =>
            assertWorkbenchExecutionSuccessor(tx, {
              rows: rows.map((row) => ({ id: row.id, record: JSON.stringify(row.entry) })),
              calls,
              conversationId: origin.conversationId,
              originalRequestId: scopeTaskId!,
              projectPath: root,
              authority: continued,
              supplement: supplementProof ?? undefined,
            });
          expect(() => check(batch)).not.toThrow();
          expect(() => check(batch, null)).toThrow('intake-proof');
          expect(() => check(batch, { ...proof, origin: { ...origin, taskId: '99999' } })).toThrow(
            'intake-origin',
          );
          const intakeIndex = batch.findIndex(
            (row) => row.entry.kind === 'closure.workbench-input-accepted',
          );
          expect(intakeIndex).toBeGreaterThanOrEqual(0);
          const mutations: Array<(rows: typeof batch) => void> = [
            (rows) => {
              rows[intakeIndex].entry.data.inputHash = 'foreign-payload';
            },
            (rows) => {
              rows.push(rows[intakeIndex]);
            },
            (rows) => {
              rows.splice(intakeIndex, 1);
            },
            (rows) => {
              rows[intakeIndex].entry.kind = 'TEST-renamed-intake';
            },
            (rows) => {
              rows.find(
                (row) => row.entry.kind === 'closure.workbench-execution-question',
              )!.entry.data.workId = 'foreign-work';
            },
            (rows) => {
              for (let i = rows.length - 1; i >= 0; i--)
                if (
                  [
                    'closure.workbench-execution-question',
                    'closure.workbench-execution-answer',
                  ].includes(rows[i].entry.kind)
                )
                  rows.splice(i, 1);
            },
          ];
          for (const mutate of mutations) {
            const rows = structuredClone(batch);
            mutate(rows);
            expect(() => check(rows)).toThrow();
          }
        }
      } finally {
        db.close();
      }
    } finally {
      const evidence = process.env.AUTHOR_ANSWER_EVIDENCE;
      if (evidence) {
        const db = new Database(path.join(root, '.closure/runtime/pi-durable.sqlite'), {
          readonly: true,
        });
        try {
          mkdirSync(evidence, { recursive: true });
          writeFileSync(
            path.join(
              evidence,
              `answer-${allow}${supplement ? '-supplement' : ''}${tamper ? '-tampered' : ''}.json`,
            ),
            JSON.stringify(
              {
                allow,
                scope:
                  'Actual native workflow/author answer/default loopback HTTP; no UI/App; synthetic usage only',
                root,
                wires,
                rawBodies,
                nativeEvents,
                handlerErrors: handlerErrors.map(String),
                failure: String(failure),
                entries: db.prepare('SELECT id,record FROM entries ORDER BY id').all(),
                tasks: db.prepare('SELECT id,record FROM tasks ORDER BY id').all(),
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
    }
  },
  30000,
);

// CR-10-17-dependency-vector-modernization-1: no persisted delta is not proof
// that the previously prepared declarations still equal the trusted host face.
it('native no-delta loadout must equal the current ordered full host selection', () => {
  const specs = [
    {
      id: 'TEST-first',
      description: 'TEST first declaration',
      parametersJson: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
      },
    },
    {
      id: 'TEST-second',
      description: 'TEST second declaration',
      parametersJson: { type: 'object', properties: {} },
    },
  ];
  const messages = [
    {
      role: 'system',
      content: '',
      timestamp: 1,
      toolsAdded: specs.map((spec) => ({
        name: spec.id,
        description: spec.description,
        parameters: spec.parametersJson,
      })),
    },
    { role: 'assistant', content: [], timestamp: 2 },
  ] as Message[];
  const base = { rows: [], carrier: { conversationId: '1', task: '2' }, messages };
  expect(() => assertNativeToolLoadoutDelta({ ...base, expectedTools: specs })).not.toThrow();
  const changed = structuredClone(specs);
  changed[0].description += ' changed';
  const parameters = structuredClone(specs);
  parameters[0].parametersJson.properties.text = { type: 'number' };
  for (const expectedTools of [changed, parameters, [...specs].reverse(), specs.slice(0, 1)]) {
    expect(() => assertNativeToolLoadoutDelta({ ...base, expectedTools })).toThrow(
      'workbench-external-successor-tool-loadout',
    );
  }
});

// Wave U3 P0-1: write_chapter + file:project.yaml request normalized by workbench_request_execution
// must pass assertWorkbenchExecutionSuccessor on the next native HTTP model step without mismatch.
it('default native HTTP successor accepts write_chapter + file:project.yaml normalized execution scope after author allow', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'TEST-u3-write-chapter-scope-'));
  saveProject(root, createEmptyProjectDocument('TEST write_chapter normalized scope'));
  _setAuthorProfilePathForTest(path.join(root, 'owned-author.md'));
  registerBuiltinTools();
  setTaskSlotResolver(() => ({ ...ref, fallbacks: [cli] }));
  const wires: Wire[] = [],
    handlerErrors: unknown[] = [];
  let initial: WorkbenchAuthority | undefined,
    published = false;
  const server = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const wire = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Wire;
      wires.push(wire);
      const index = wires.length;
      let call:
        | { id: string; type: string; function: { name: string; arguments: string } }
        | undefined;
      if (index === 1)
        call = {
          id: 'discover-workbench',
          type: 'function',
          function: {
            name: 'discover_tools',
            arguments: JSON.stringify({ toolIds: ['workbench_read'] }),
          },
        };
      else if (index === 2)
        call = {
          id: 'read-auth',
          type: 'function',
          function: { name: 'workbench_read', arguments: '{}' },
        };
      else if (index === 3) {
        const result = wire.messages.filter((m) => m.role === 'tool');
        initial = JSON.parse(result[1].content!) as WorkbenchAuthority;
        call = {
          id: 'req-write-chapter',
          type: 'function',
          function: {
            name: 'workbench_request_execution',
            arguments: JSON.stringify({
              id: 'TEST-u3-write-chapter-q',
              text: '申请进入执行态写第1章并补齐设定字段',
              expectedRevision: initial.revision,
              scope: {
                taskId: 'model-placeholder',
                goal: '写第1章',
                targets: [
                  { domain: 'file', id: 'project.yaml' },
                  { domain: 'chapter', id: '1' },
                ],
                toolIds: ['write_chapter'],
                termination: { kind: 'task', taskId: 'model-placeholder' },
              },
            }),
          },
        };
      } else {
        expect(index).toBe(4);
        expect(wire.tools?.some((t) => t.function.name === 'write_chapter')).toBe(true);
        expect(wire.tools?.some((t) => t.function.name === 'creative_brief_update')).toBe(true);
      }
      const delta = call
        ? { role: 'assistant', tool_calls: [{ index: 0, ...call }] }
        : { role: 'assistant', content: 'Normalized write_chapter grant continued cleanly.' };
      const frame = {
        id: `TEST-u3-resp-${index}`,
        object: 'chat.completion.chunk',
        model: ref.modelId,
        choices: [{ index: 0, delta, finish_reason: call ? 'tool_calls' : 'stop' }],
        usage: { prompt_tokens: 8, completion_tokens: 3, total_tokens: 11 },
      };
      response.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' });
      response.end(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`);
    })().catch((error) => {
      handlerErrors.push(error);
      if (!response.headersSent) response.writeHead(500, { 'content-type': 'text/plain' });
      response.end('TEST handler failed');
    });
  });
  servers.push(server);
  await listenLoopback(server);
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('TEST missing loopback address');
  const endpoint = `http://127.0.0.1:${address.port}`;
  vi.stubGlobal('fetch', exactLoopbackFetch(endpoint, globalThis.fetch));
  fixture.config = {
    keys: [
      {
        id: ref.keyId,
        name: 'TEST u3 loopback',
        protocol: 'openai-compatible',
        baseUrl: endpoint,
        apiKey: 'TEST-author-key',
        models: [{ id: ref.modelId, alias: 'TEST HTTP', capability: 'text', enabled: true }],
      },
      {
        id: cli.keyId,
        name: 'TEST never selected',
        protocol: 'claude-code-cli',
        cliExecutable: 'TEST-never-executed',
        models: [{ id: cli.modelId, alias: 'TEST unused CLI', capability: 'text', enabled: true }],
      },
    ],
  };
  const gateway = createGatewayModels();
  gateway.setModelHardLimits(ref.keyId, ref.modelId, {
    version: 1,
    provenance: 'TEST-u3-loopback',
    contextWindow: 32768,
    maxOutputTokens: 4096,
  });
  const host = await openClosureDialogueHost({
    projectPath: root,
    gateway,
    resolveExternalModel: resolveModel,
    runBudgetPlans: { resolve: () => ({ ceilingTokens: 100000 }) },
  });
  hosts.push(host);
  const runtime = createWorkflowRuntime({
    nativeDialogue: {
      ...host.ports,
      captureNativeAuthorOperation: (input) =>
        captureNativeAuthorOperation(input, { planId: 'TEST-u3-plan' }, () => ({
          ceilingTokens: 100000,
        })),
    },
    generate: async () => {
      throw new Error('TEST no second model executor');
    },
  });
  const session = runtime.createSession({
    agentName: 'TEST author',
    projectPath: root,
    mode: 'discussion',
  });
  setExecuteToolFn(async (id, params, ctx) => {
    const owner = { projectPath: ctx.projectDir, sessionId: ctx.sessionId };
    if (id === 'workbench_request_execution') {
      const actual = await host.ports.requestNativeWorkbenchExecution!({
        ...(params as object),
        ...owner,
      } as Parameters<NonNullable<typeof host.ports.requestNativeWorkbenchExecution>>[0]);
      published = true;
      return { title: id, output: JSON.stringify(actual) };
    }
    if (id === 'workbench_read')
      return { title: id, output: JSON.stringify(await host.ports.readNativeWorkbench!(owner)) };
    throw new Error(`TEST forbidden effect tool ${id}`);
  });
  const abort = new AbortController();
  aborts.push(abort);
  let done = false,
    failure: unknown;
  const run = runtime.streamMessage({
    sessionId: session.id,
    content: '请写第1章。',
    runPlan: { planId: 'TEST-u3-plan' },
    abortSignal: abort.signal,
    sendEvent: () => {},
  });
  void run.then(
    () => {
      done = true;
    },
    (error) => {
      failure = error;
    },
  );
  await vi.waitFor(
    () => {
      if (failure || (done && !published))
        throw new Error(`TEST ended before question: ${String(failure)}`);
      expect(published).toBe(true);
    },
    { timeout: 15000 },
  );
  const current = await host.ports.readNativeWorkbench!({
    projectPath: root,
    sessionId: session.id,
  });
  expect(current?.question?.proposedScope.toolIds).toContain('write_chapter');
  expect(current?.question?.proposedScope.toolIds).toContain('creative_brief_update');
  expect(current?.question?.proposedScope.targets).toContainEqual({
    domain: 'field',
    id: 'creative_brief',
  });
  expect(current?.question?.proposedScope.targets).toContainEqual({
    domain: 'file',
    id: 'settings/writing-rules.json',
  });
  await host.ports.answerNativeWorkbenchExecution!({
    projectPath: root,
    sessionId: session.id,
    id: 'TEST-u3-answer',
    questionId: 'TEST-u3-write-chapter-q',
    text: '允许写第1章并补齐就绪字段',
    allow: true,
    scope: current!.question!.proposedScope,
    expectedRevision: current!.revision,
  });
  await runtime.refreshWorkbenchAuthority(session.id);
  runtime.resolveQuestion(session.id, 'workbench-execution:TEST-u3-write-chapter-q', {
    kind: 'write',
    text: '允许写第1章并补齐就绪字段',
  });
  await run;
  expect(handlerErrors).toEqual([]);
  expect(wires).toHaveLength(4);
}, 30000);
