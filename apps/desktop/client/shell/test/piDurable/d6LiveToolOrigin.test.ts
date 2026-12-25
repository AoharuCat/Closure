import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import Database from 'better-sqlite3';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { LiveDoc, type ConversationId } from '@earendil-works/pi-durable';
import type {
  PiNativeLiveToolOccurrence,
  PiNativeOneShotInput,
  PiNativeToolCall,
  PiNativeTurnInput,
  TextGenerationResponse,
} from '@closure/shared-contracts';
import { modelConfigSchema, WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import type { DocSummaryTarget } from '../../main/db/docSummaryNativeRoute';
import type { ClosurePiDurableRuntime } from '../../main/runtime/piDurable/factory';
const captured = vi.hoisted(() => ({ runtime: undefined as ClosurePiDurableRuntime | undefined }));
vi.mock('../../main/runtime/piDurable/factory', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../main/runtime/piDurable/factory')>();
  return {
    ...actual,
    openClosurePiDurableRuntime: async (
      options: Parameters<typeof actual.openClosurePiDurableRuntime>[0],
    ) => {
      const runtime = await actual.openClosurePiDurableRuntime(options);
      captured.runtime = runtime;
      return runtime;
    },
  };
});
vi.mock('../../main/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveModel: (ref: { keyId: string; modelId: string }) => {
      if (ref.keyId !== 'live-origin-key' || ref.modelId !== 'live-origin-model')
        throw new Error('unconfigured fixture model');
      return {
        ...ref,
        protocol: 'openai-compatible',
        baseUrl: 'https://fixture.invalid/v1',
        apiKey: 'synthetic',
      };
    },
    resolveSummaryModel: () => ({
      keyId: 'live-origin-key',
      modelId: 'live-origin-model',
      protocol: 'openai-compatible',
      baseUrl: 'https://fixture.invalid/v1',
      apiKey: 'offline-fixture',
    }),
    handleGenerateText: async () => {
      throw new Error('unqualified real model dispatch');
    },
    handleGenerateTextStream: async () => {
      throw new Error('unqualified real model dispatch');
    },
  })),
);
vi.mock('../../main/core/watchedProjectRegistry', () => ({
  getSenderWatchedProjectDir: () => undefined,
}));
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import {
  createGatewayModels,
  type GatewayDispatchCall,
} from '../../main/runtime/piDurable/modelsGateway';
import {
  parseNativeLiveToolOccurrence,
  qualifyNativeLiveToolProducer,
  qualifyNativeLiveToolSnapshot,
} from '../../main/runtime/piDurable/nativeOriginalRequestWitness';
import { __setNativeRoutingPortsForTest } from '../../main/runtime/piDurable/nativeOneShotRouting';
import { DOC_SUMMARY_PROMPT } from '../../main/db/docSummary';
import { rmBestEffort } from './piDurableFixture';
import { _setModelConfigDirForTest } from '../../main/ipc/configIpc';
import * as modelConfig from '../../main/ipc/configIpc';
import { captureNativeOperation } from '../../main/runtime/piDurable/nativeOperation';
const root = mkdtempSync(join(tmpdir(), 'live-tool-origin-'));
// hermetic 模型配置（10-17 依赖现代化）：native vision intake 的
// readModelConfigFromDisk 默认读真实 ~/.orison/model——开发机存 safeStorage v10
// 密钥时 Electron-as-Node 车道无 safeStorage，decrypt 抛 SecretDecryptionError
// （结果对机器状态敏感）。重定向到空 temp 模型目录（sidecar 全走 getModelDir()，
// 一处覆盖全部读路径；空目录 = 夹具预期态）。
const modelConfigDir = mkdtempSync(join(tmpdir(), 'live-tool-origin-modelcfg-'));
_setModelConfigDirForTest(modelConfigDir);
const hosts: ClosureDialogueHost[] = [];
const model = { keyId: 'live-origin-key', modelId: 'live-origin-model' };
const tool = {
  id: 'lookup',
  description: 'Offline live origin proof',
  parametersJson: { type: 'object', properties: {}, additionalProperties: false },
};
const object = (value: unknown): Record<string, unknown> => {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Error('fixture record unavailable');
  return value as Record<string, unknown>;
};
const withDb = <T>(project: string, use: (db: Database.Database) => T): T => {
  const db = new Database(join(project, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'));
  try {
    return use(db);
  } finally {
    db.close();
  }
};
const occurrence = (call: PiNativeToolCall): PiNativeLiveToolOccurrence =>
  Object.freeze({
    kind: 'live-tool',
    sourceMessageId: call.sourceMessageId,
    callId: call.callId,
    callIndex: call.callIndex,
    toolName: call.toolName,
  });

async function fixture(
  name: string,
  options: {
    ceiling?: number;
    zero?: boolean;
    unknown?: boolean;
    calls?: number;
    blockChild?: Promise<void>;
    summary?: true;
  } = {},
) {
  const project = join(root, name);
  const selectedTool = options.summary ? { ...tool, id: 'setting_md_update' } : tool;
  // D6 exercises a derived read during an actual tool occurrence, not the setting
  // writer (covered by nativeEnhancedSummaryWorkflow). Prepare its unchanged
  // source before the turn; an unreceipted write inside this callback is unknown.
  if (options.summary) {
    mkdirSync(join(project, 'settings'), { recursive: true });
    writeFileSync(join(project, 'settings/current.md'), 'fresh source body');
  }
  if (options.summary)
    vi.spyOn(modelConfig, 'readModelConfigFromDisk').mockReturnValue(
      modelConfigSchema.parse({
        keys: [
          {
            id: model.keyId,
            name: 'Offline live origin',
            protocol: 'openai-compatible',
            baseUrl: 'https://fixture.invalid/v1',
            apiKey: 'offline-fixture',
            models: [{ id: model.modelId, alias: 'Offline', capability: 'text', enabled: true }],
          },
        ],
      }),
    );
  const operationCapture = options.summary
    ? captureNativeOperation(
        {
          projectPath: project,
          roles: {
            'setting-summary': {
              slot: 'configured-default',
              permissionMode: 'readonly',
              maxRounds: 1,
              maxOutputTokens: 64,
            },
          },
          runPlan: { planId: 'plan-a' },
        },
        () => ({ ceilingTokens: options.ceiling ?? 10_000 }),
      )
    : undefined;
  const calls: GatewayDispatchCall[] = [];
  let parentRounds = 0;
  const gateway = createGatewayModels({
    gatewayDispatch: async (call): Promise<TextGenerationResponse> => {
      calls.push(call);
      const parent = (call.payload.request.tools?.length ?? 0) > 0;
      const firstParent = parent && parentRounds++ === 0;
      if (!parent && options.blockChild !== undefined) await options.blockChild;
      return {
        model: model.modelId,
        text: firstParent ? '' : parent ? 'parent completed' : 'native summary',
        finishReason: firstParent ? 'tool_use' : 'stop',
        ...(options.unknown && firstParent
          ? {}
          : {
              usage: options.zero
                ? { promptTokens: 0, completionTokens: 0, totalTokens: 0 }
                : { promptTokens: 4, completionTokens: 6, totalTokens: 10 },
            }),
        ...(firstParent
          ? {
              toolCalls: Array.from({ length: options.calls ?? 1 }, (_, index) => ({
                id: `lookup-${index}`,
                name: selectedTool.id,
                arguments: '{}',
              })),
            }
          : {}),
      };
    },
  });
  gateway.setModelHardLimits(model.keyId, model.modelId, {
    version: 1,
    provenance: 'live-origin-installed-native-fixture',
    contextWindow: 256,
    maxOutputTokens: 128,
  });
  const host = await openClosureDialogueHost({
    projectPath: project,
    gateway,
    runBudgetPlans: { resolve: () => ({ ceilingTokens: options.ceiling ?? 10_000 }) },
  });
  hosts.push(host);
  const turn = (extra: Partial<PiNativeTurnInput> = {}): PiNativeTurnInput => ({
    projectPath: project,
    sessionId: 'source',
    requestId: 'A',
    userContent: 'original question',
    systemPrompt: 'parent-only system',
    modelRef: model,
    role: 'writer',
    tools: [selectedTool],
    permissionMode: options.summary ? 'auto' : 'suggest',
    sourceRevisions: { source: 'version-1' },
    thinkingLevel: 'off',
    ...(operationCapture ? { operationCapture } : {}),
    maxRounds: 2,
    runPlan: { planId: 'plan-a' },
    toolErrorPolicy: 'three-consecutive-all-error-rounds',
    abort: new AbortController().signal,
    onEvent: () => undefined,
    ...extra,
  });
  const shot = (
    call: PiNativeToolCall,
    extra: Partial<PiNativeOneShotInput> = {},
  ): PiNativeOneShotInput => ({
    projectPath: project,
    source: 'doc-summary',
    invocationKey: `doc-${call.callIndex}`,
    attempt: 1,
    userContent: 'fresh source body',
    modelRef: model,
    origin: {
      sessionId: 'source',
      originalRequestId: 'A',
      requireNativeParent: true,
      toolOccurrence: occurrence(call),
    },
    runPlan: { planId: 'plan-a' },
    maxOutputTokens: 64,
    abort: new AbortController().signal,
    ...extra,
  });
  const run = (
    execute: (call: PiNativeToolCall) => Promise<void>,
    extra: Partial<PiNativeTurnInput> = {},
  ) =>
    host.ports.runNativeTurn(turn(extra), async (call) => {
      const before = options.summary
        ? readFileSync(join(project, 'settings/current.md'), 'utf8')
        : undefined;
      await execute(call);
      if (options.summary)
        expect(readFileSync(join(project, 'settings/current.md'), 'utf8')).toBe(before);
      return {
        output: 'paired summary result',
        isError: false,
        ...(options.summary ? { metadata: { applied: false, reason: 'no_change' } } : {}),
      };
    });
  return { project, calls, host, gateway, turn, shot, run };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

function records(f: Fixture, call: PiNativeToolCall) {
  return withDb(f.project, (db) => {
    const submissionRow = db
      .prepare('SELECT record FROM submissions WHERE request_id = ?')
      .get('A') as { record: string };
    const submission = object(JSON.parse(submissionRow.record));
    const read = (table: 'entries' | 'tasks', id: unknown) => {
      const row = db.prepare(`SELECT record FROM ${table} WHERE id = ?`).get(id) as {
        record: string;
      };
      return object(JSON.parse(row.record));
    };
    const assistant = read('entries', Number(call.sourceMessageId.slice(3)));
    const generation = read('tasks', assistant.byTaskId);
    const checkpoint = object(object(generation.state).checkpoint);
    return {
      conversationId: String(submission.conversationId),
      originalRequestId: 'A',
      occurrence: occurrence(call),
      submission,
      inputEntry: read('entries', submission.entry),
      assistant,
      generation,
      tools: (checkpoint.tools as number[]).map((id) => read('tasks', id)),
    };
  });
}
function editRecord(
  f: Fixture,
  table: 'tasks' | 'entries' | 'submissions',
  id: unknown,
  change: (record: Record<string, unknown>) => void,
) {
  return withDb(f.project, (db) => {
    const row = db.prepare(`SELECT record FROM ${table} WHERE id = ?`).get(id) as {
      record: string;
    };
    const record = object(JSON.parse(row.record));
    change(record);
    db.prepare(`UPDATE ${table} SET record = ? WHERE id = ?`).run(JSON.stringify(record), id);
    return () =>
      withDb(f.project, (restore) =>
        restore.prepare(`UPDATE ${table} SET record = ? WHERE id = ?`).run(row.record, id),
      );
  });
}
async function expectRefusal(
  f: Fixture,
  input: PiNativeOneShotInput,
  pattern: RegExp = /native-one-shot-original/,
) {
  const before = f.calls.length;
  await expect(f.host.ports.runNativeOneShot(input)).rejects.toThrow(pattern);
  expect(f.calls).toHaveLength(before);
}
afterEach(async () => {
  vi.restoreAllMocks();
  __setNativeRoutingPortsForTest(undefined);
  while (hosts.length) await hosts.pop()!.close();
  captured.runtime = undefined;
});
afterAll(() => {
  _setModelConfigDirForTest(null);
  rmBestEffort(root);
  rmBestEffort(modelConfigDir);
});

describe('installed native live TOOL original-run one-shot', () => {
  it.each([false, true])(
    'runs inside the real committed tool callback with known-zero=%s and pairs the parent result',
    async (zero) => {
      const f = await fixture(`positive-${zero}`, { zero, summary: true });
      let helperEntry = '';
      let callbackError: unknown;
      const result = await f.run(async (call) => {
        try {
          const current = records(f, call);
          expect(current.submission).toMatchObject({ status: 'placed', type: 'input' });
          expect(current.submission.answer).toBeUndefined();
          expect(current.generation).toMatchObject({
            abortRequested: false,
            state: { status: 'waiting', checkpoint: { phase: 'tools' } },
          });
          expect(current.tools[0]).toMatchObject({
            owner: current.generation.id,
            state: { status: 'running', checkpoint: { phase: 'execute', replay: 'unsafe' } },
          });
          const producer = qualifyNativeLiveToolProducer(current);
          const live = await captured.runtime!.harness.snapshot(
            LiveDoc,
            Number(current.conversationId) as ConversationId,
            BACKGROUND_CONTEXT,
          );
          qualifyNativeLiveToolSnapshot(live, producer, current.occurrence);
          const source = readFileSync(new URL('../../main/index.ts', import.meta.url), 'utf8');
          expect(source).toContain('setDocSummaryNativeRouter(routeNativeDocSummaryForProject)');
          const filePath = join(f.project, 'settings/current.md'),
            body = 'fresh source body';
          expect(readFileSync(filePath, 'utf8')).toBe(body);
          const signal = new AbortController().signal;
          const context = await f.host.prepareNativeDocSummaryContext({
            toolId: 'setting_md_update',
            filePath,
            context: {
              projectDir: f.project,
              sessionId: 'source',
              params: {},
              abort: signal,
              nativeTurnReference: {
                sessionId: 'source',
                originalRequestId: 'A',
                runPlan: { planId: 'plan-a' },
                toolOccurrence: occurrence(call),
              },
            },
          });
          expect(context).toBeDefined();
          const hash = createHash('sha256').update(body).digest('hex');
          const target: DocSummaryTarget = {
            version: 1,
            kind: 'setting-md',
            projectId: 'fixture',
            settingId: 'current',
            filePath,
            relativePath: 'settings/current.md',
            fileSha256: hash,
            bodySha256: hash,
            assemblyHash: hash,
            baselineSha256: hash,
            baseline: { projection: 'null', vectors: '[]' },
            source: JSON.stringify({ filePath, hash }),
          };
          const request = {
            ...context!,
            docKey: 'setting-current',
            body,
            model: {
              ...model,
              protocol: 'openai-compatible' as const,
              baseUrl: 'https://example.invalid/v1',
              apiKey: 'sk-test',
              capability: 'text' as const,
            },
            target,
            indexPublication: {
              assertCurrent: () => {
                expect(readFileSync(filePath, 'utf8')).toBe(body);
              },
              publish: async () => {
                throw new Error(
                  'ordinary router must return the candidate to the original indexer',
                );
              },
              validatePublished: async () => false,
            },
          };
          const before = f.calls.length;
          await expect(
            f.host.routeNativeDocSummary({ ...request, originalRequestId: 'B' }),
          ).rejects.toThrow('native-summary-original-context-unqualified');
          await expect(
            f.host.routeNativeDocSummary({ ...request, origin: { ...request.origin } }),
          ).rejects.toThrow('native-summary-original-context-unqualified');
          await expect(
            f.host.routeNativeDocSummary({ ...request, runPlan: { planId: 'foreign' } }),
          ).rejects.toThrow('native-summary-original-context-changed');
          expect(f.calls).toHaveLength(before);
          expect(await f.host.routeNativeDocSummary(request)).toEqual({
            kind: 'candidate',
            text: 'native summary',
          });
          const child = f.calls[1].payload.request;
          expect(child.tools ?? []).toEqual([]);
          expect(child.maxTokens).toBe(64);
          expect(child.messages).toEqual([
            {
              role: 'system',
              content: `\n<section name="instructions">\n<instructions>\n${DOC_SUMMARY_PROMPT}\n</instructions>\n</section>`,
            },
            { role: 'user', content: body },
          ]);
          withDb(f.project, (db) => {
            const rows = db
              .prepare(
                'SELECT conversation_id, binding_json FROM closure_pi_bindings ORDER BY rowid',
              )
              .all() as { conversation_id: string; binding_json: string }[];
            expect(rows).toHaveLength(2);
            const original = object(JSON.parse(rows[0].binding_json));
            const childBinding = object(JSON.parse(rows[1].binding_json));
            expect(rows[1].conversation_id).not.toBe(rows[0].conversation_id);
            expect(childBinding.runBudget).toEqual(original.runBudget);
            const controls = JSON.parse(
              String(object(object(childBinding.authority).revisions)['closure.turn-controls']),
            );
            expect(controls.maxRounds).toBe(1);
            const charges = db
              .prepare(
                "SELECT json_extract(outcome_json, '$.runBudget.budgetRef') AS ref, json_extract(outcome_json, '$.runBudget.settledTokens') AS settled FROM closure_pi_attempts WHERE status != 'denied'",
              )
              .all();
            expect(charges).toEqual([
              { ref: object(original.runBudget).budgetRef, settled: zero ? 0 : 10 },
              { ref: object(original.runBudget).budgetRef, settled: zero ? 0 : 10 },
            ]);
            const answer = db
              .prepare(
                "SELECT record FROM entries WHERE conversation_id = ? AND json_extract(record, '$.kind') = 'pi.assistant'",
              )
              .get(Number(rows[1].conversation_id)) as { record: string };
            helperEntry = String(object(JSON.parse(answer.record)).id);
          });
        } catch (error) {
          callbackError = error;
          throw error;
        }
      });
      if (callbackError) throw callbackError;
      expect(
        result,
        `native parent result: ${inspect(result, { depth: 6, colors: false })}`,
      ).toEqual({ status: 'completed', answerEntryId: expect.any(String) });
      expect(helperEntry).not.toBe('');
      expect(f.calls).toHaveLength(3);
      expect(f.calls[2].payload.request.messages.some((message) => message.role === 'tool')).toBe(
        true,
      );
    },
  );

  it('keeps distinct native occurrences in independent children without copying parent tool history', async () => {
    const f = await fixture('two-occurrences', { calls: 2 });
    expect(
      (
        await f.run(async (call) => {
          expect((await f.host.ports.runNativeOneShot(f.shot(call))).content).toBe(
            'native summary',
          );
        })
      ).status,
    ).toBe('completed');
    expect(f.calls).toHaveLength(4);
    const children = f.calls.filter((call) => (call.payload.request.tools?.length ?? 0) === 0);
    expect(children).toHaveLength(2);
    for (const child of children)
      expect(child.payload.request.messages).toEqual([
        { role: 'user', content: 'fresh source body' },
      ]);
  });

  it.each([
    'kind',
    'source',
    'call-id',
    'index',
    'name',
    'extra',
    'missing-tuple',
    'missing-original',
    'missing-session',
    'model',
    'plan',
    'thinking',
    'generation',
    'cap',
    'history',
    'file-image',
  ] as const)('refuses explicit %s before any child dispatch', async (failure) => {
    const f = await fixture(`reference-${failure}`);
    expect(
      (
        await f.run(async (call) => {
          const input = f.shot(call);
          object(input.origin).toolOccurrence = structuredClone(input.origin!.toolOccurrence);
          const ref = object(input.origin!.toolOccurrence);
          if (failure === 'kind') ref.kind = 'completed';
          if (failure === 'source') ref.sourceMessageId = 'pi@999999';
          if (failure === 'call-id') ref.callId = 'foreign';
          if (failure === 'index') ref.callIndex = 1;
          if (failure === 'name') ref.toolName = 'foreign';
          if (failure === 'extra') ref.taskId = 1;
          if (failure === 'missing-tuple') delete object(input.origin).toolOccurrence;
          if (failure === 'missing-original') object(input.origin).originalRequestId = undefined;
          if (failure === 'missing-session') object(input.origin).sessionId = undefined;
          if (failure === 'model')
            object(input).modelRef = { keyId: 'foreign', modelId: model.modelId };
          if (failure === 'plan') object(input).runPlan = { planId: 'foreign' };
          if (failure === 'thinking') object(input).thinkingLevel = 'high';
          if (failure === 'generation') object(input).generation = { temperature: 0.2 };
          if (failure === 'cap') object(input).maxOutputTokens = 129;
          if (failure === 'history')
            object(input).history = [{ role: 'assistant', content: 'unpaired parent' }];
          if (failure === 'file-image')
            object(input).userContent = [
              { type: 'image-reference', path: 'missing.png', sha256: 'a'.repeat(64) },
            ];
          await expectRefusal(f, input);
        })
      ).status,
    ).toBe('completed');
  });

  it.each([
    'memo',
    'task-id',
    'checkpoint',
    'dependency',
    'owner',
    'intent',
    'pending',
    'tool-abort',
    'generation-abort',
    'assistant-owner',
    'assistant-conversation',
    'duplicate-call',
    'submission-answer',
    'input-kind',
  ] as const)('refuses damaged native %s and preserves the original records', async (failure) => {
    const f = await fixture(`native-${failure}`);
    expect(
      (
        await f.run(async (call) => {
          const r = records(f, call);
          const producer = qualifyNativeLiveToolProducer(r);
          let table: 'tasks' | 'entries' | 'submissions' = 'tasks';
          let id: unknown = producer.taskId;
          if (['owner', 'intent', 'tool-abort'].includes(failure)) id = producer.toolTaskId;
          if (failure.startsWith('assistant') || failure === 'duplicate-call') {
            table = 'entries';
            id = r.assistant.id;
          }
          if (failure === 'submission-answer') {
            table = 'submissions';
            id = r.submission.id;
          }
          if (failure === 'input-kind') {
            table = 'entries';
            id = r.inputEntry.id;
          }
          const restore = editRecord(f, table, id, (record) => {
            if (failure === 'memo') record.memos = {};
            if (failure === 'task-id') record.id = 999999;
            if (failure === 'checkpoint')
              object(object(record.state).checkpoint).assistant = 999999;
            if (failure === 'dependency') object(record.state).on = [];
            if (failure === 'owner') record.owner = 999999;
            if (failure === 'intent') object(object(record.state).checkpoint).phase = 'resolve';
            if (failure === 'pending')
              object(object(record.state).checkpoint).pending = [call.callId];
            if (failure.endsWith('abort')) record.abortRequested = true;
            if (failure === 'assistant-owner') record.byTaskId = 999999;
            if (failure === 'assistant-conversation') record.conversationId = 999999;
            if (failure === 'duplicate-call') {
              const message = object((record.model as unknown[])[0]);
              const content = message.content as unknown[];
              message.content = [
                ...content,
                ...content.filter((part) => object(part).type === 'toolCall'),
              ];
            }
            if (failure === 'submission-answer') record.answer = r.assistant.id;
            if (failure === 'input-kind') record.kind = 'pi.assistant';
          });
          try {
            await expectRefusal(f, f.shot(call));
          } finally {
            restore();
          }
          expect(records(f, call)).toEqual(r);
        })
      ).status,
    ).toBe('completed');
  });

  it('rejects an ended explicit live reference without switching to completed-origin mode', async () => {
    const f = await fixture('ended');
    let input: PiNativeOneShotInput | undefined;
    await f.run(async (call) => {
      input = f.shot(call);
    });
    await expectRefusal(f, input!);
    expect(f.calls).toHaveLength(2);
  });

  it('retains the full original unknown charge and refuses despite large headroom', async () => {
    const f = await fixture('unknown', { unknown: true, ceiling: 1_000_000 });
    await f.run(async (call) => {
      const before = withDb(f.project, (db) =>
        db.prepare('SELECT * FROM closure_pi_attempts').all(),
      );
      await expectRefusal(f, f.shot(call), /attempt-unsettled/);
      expect(
        withDb(f.project, (db) => db.prepare('SELECT * FROM closure_pi_attempts').all()),
      ).toEqual(before);
      const hold = object(JSON.parse(String(object(before[0]).outcome_json))).runBudget;
      expect(hold).toMatchObject({ reservedTokens: 384 });
      expect(object(hold).settledTokens).toBeUndefined();
    });
  });

  it.each([
    'binding',
    'budget',
    'controls',
    'control-version',
    'native-parents',
    'nested-origin',
    'hold',
    'hold-domain',
    'hold-bound',
    'hold-reservation',
    'violation',
    'unknown',
    'unsettled',
    'submission-status',
    'window',
  ] as const)('refuses unsupported original %s without repairing its facts', async (failure) => {
    const f = await fixture(`original-${failure}`);
    expect(
      (
        await f.run(async (call) => {
          const r = records(f, call);
          const producer = qualifyNativeLiveToolProducer(r);
          const restore = withDb(f.project, (db) => {
            if (failure === 'submission-status') {
              db.prepare("UPDATE submissions SET status = 'done' WHERE id = ?").run(
                r.submission.id,
              );
              return () =>
                withDb(f.project, (d) =>
                  d
                    .prepare("UPDATE submissions SET status = 'placed' WHERE id = ?")
                    .run(r.submission.id),
                );
            }
            if (failure === 'window')
              return editRecord(f, 'tasks', producer.taskId, (record) => {
                object(object(record.state).checkpoint).tools = Array.from(
                  { length: 129 },
                  (_, index) => index + 1,
                );
              });
            if (
              [
                'hold',
                'hold-domain',
                'hold-bound',
                'hold-reservation',
                'violation',
                'unknown',
                'unsettled',
              ].includes(failure)
            ) {
              const row = db
                .prepare(
                  'SELECT attempt_id, outcome_json, status FROM closure_pi_attempts WHERE task_id = ?',
                )
                .get(String(producer.taskId)) as {
                attempt_id: string;
                outcome_json: string;
                status: string;
              };
              const outcome = object(JSON.parse(row.outcome_json));
              const hold = object(outcome.runBudget);
              if (failure === 'hold') delete outcome.runBudget;
              if (failure === 'hold-domain') hold.budgetRef = 'foreign';
              if (failure === 'hold-bound') object(hold.bound).provenance = 'foreign';
              if (failure === 'hold-reservation') {
                hold.reservedTokens = 257;
                object(hold.bound).requestAmount = 257;
              }
              if (failure === 'violation')
                hold.violation = { actualTokens: 999, reservedTokens: 384, atMs: 1 };
              if (failure === 'unknown' || failure === 'unsettled') delete hold.settledTokens;
              db.prepare(
                'UPDATE closure_pi_attempts SET outcome_json = ?, status = ? WHERE attempt_id = ?',
              ).run(
                JSON.stringify(outcome),
                failure === 'unknown' ? 'unknown' : row.status,
                row.attempt_id,
              );
              return () =>
                withDb(f.project, (d) =>
                  d
                    .prepare(
                      'UPDATE closure_pi_attempts SET outcome_json = ?, status = ? WHERE attempt_id = ?',
                    )
                    .run(row.outcome_json, row.status, row.attempt_id),
                );
            }
            const row = db
              .prepare("SELECT binding_json FROM closure_pi_bindings WHERE request_id = 'A'")
              .get() as { binding_json: string };
            const binding = object(JSON.parse(row.binding_json));
            const revisions = object(object(binding.authority).revisions);
            const controls = object(JSON.parse(String(revisions['closure.turn-controls'])));
            if (failure === 'budget') delete binding.runBudget;
            if (failure === 'controls') delete controls.thinkingLevel;
            if (failure === 'control-version') controls.version = 999;
            if (failure === 'native-parents')
              controls.nativeParents = [{ conversationId: '999999', cancelGeneration: 0 }];
            if (failure === 'nested-origin') revisions['origin-original-request'] = 'foreign';
            revisions['closure.turn-controls'] = JSON.stringify(controls);
            db.prepare(
              "UPDATE closure_pi_bindings SET binding_json = ? WHERE request_id = 'A'",
            ).run(failure === 'binding' ? 'damaged' : JSON.stringify(binding));
            return () =>
              withDb(f.project, (d) =>
                d
                  .prepare("UPDATE closure_pi_bindings SET binding_json = ? WHERE request_id = 'A'")
                  .run(row.binding_json),
              );
          });
          const before = withDb(f.project, (db) => ({
            binding: db
              .prepare("SELECT binding_json FROM closure_pi_bindings WHERE request_id = 'A'")
              .get(),
            charges: db
              .prepare('SELECT * FROM closure_pi_attempts WHERE task_id = ?')
              .all(String(producer.taskId)),
          }));
          try {
            await expectRefusal(f, f.shot(call));
            expect(
              withDb(f.project, (db) => ({
                binding: db
                  .prepare("SELECT binding_json FROM closure_pi_bindings WHERE request_id = 'A'")
                  .get(),
                charges: db
                  .prepare('SELECT * FROM closure_pi_attempts WHERE task_id = ?')
                  .all(String(producer.taskId)),
              })),
            ).toEqual(before);
          } finally {
            restore();
          }
        })
      ).status,
    ).toBe('completed');
  });

  it('checks the original native ancestor during live child preparation', async () => {
    const f = await fixture('ancestor');
    const seed = await f.host.ports.runNativeTurn(
      f.turn({ sessionId: 'ancestor', requestId: 'seed', tools: [] }),
      async () => {
        throw new Error('unexpected seed tool');
      },
    );
    expect(seed.status).toBe('completed');
    if (seed.status !== 'completed') throw new Error('seed failed');
    expect(
      (
        await f.host.ports.forkNativeSession!({
          projectPath: f.project,
          sourceSessionId: 'ancestor',
          targetSessionId: 'branch',
          entryId: seed.answerEntryId,
          sourceRevisions: { source: 'version-1' },
        })
      ).status,
    ).toBe('ok');
    expect(
      (
        await f.run(
          async (call) => {
            const ensure = f.gateway.ensureModel.bind(f.gateway);
            let restore: (() => void) | undefined;
            const spy = vi.spyOn(f.gateway, 'ensureModel').mockImplementation((args) => {
              const result = ensure(args);
              if (restore === undefined)
                restore = withDb(f.project, (db) => {
                  const parent = db
                    .prepare(
                      "SELECT conversation_id FROM closure_pi_session_map WHERE business_id = 'ancestor'",
                    )
                    .get() as { conversation_id: string };
                  const row = db
                    .prepare(
                      'SELECT cancelled, cancel_generation FROM closure_pi_authority WHERE scope_id = ?',
                    )
                    .get(parent.conversation_id) as {
                    cancelled: number;
                    cancel_generation: number;
                  };
                  db.prepare(
                    'UPDATE closure_pi_authority SET cancelled = 1, cancel_generation = cancel_generation + 1 WHERE scope_id = ?',
                  ).run(parent.conversation_id);
                  return () =>
                    withDb(f.project, (d) =>
                      d
                        .prepare(
                          'UPDATE closure_pi_authority SET cancelled = ?, cancel_generation = ? WHERE scope_id = ?',
                        )
                        .run(row.cancelled, row.cancel_generation, parent.conversation_id),
                    );
                });
              return result;
            });
            try {
              await expectRefusal(
                f,
                f.shot(call, {
                  origin: {
                    sessionId: 'branch',
                    originalRequestId: 'A',
                    requireNativeParent: true,
                    toolOccurrence: occurrence(call),
                  },
                  runPlan: undefined,
                }),
                /parent|cancel|native-one-shot-original/,
              );
            } finally {
              spy.mockRestore();
              restore?.();
            }
          },
          { sessionId: 'branch', runPlan: undefined },
        )
      ).status,
    ).toBe('completed');
    expect(f.calls.filter((call) => (call.payload.request.tools?.length ?? 0) === 0)).toHaveLength(
      1,
    );
  });

  it('honors an abort signalled during preparation and keeps the native original live', async () => {
    const f = await fixture('abort-preparation');
    expect(
      (
        await f.run(async (call) => {
          const controller = new AbortController();
          const ensure = f.gateway.ensureModel.bind(f.gateway);
          const spy = vi.spyOn(f.gateway, 'ensureModel').mockImplementation((args) => {
            const result = ensure(args);
            controller.abort();
            return result;
          });
          try {
            await expectRefusal(f, f.shot(call, { abort: controller.signal }), /abort|cancel/i);
          } finally {
            spy.mockRestore();
          }
          qualifyNativeLiveToolProducer(records(f, call));
        })
      ).status,
    ).toBe('completed');
  });

  it('uses the frozen finite ceiling and cannot overbook two simultaneous helpers', async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const f = await fixture('concurrent-finite', { ceiling: 640, blockChild: blocked });
    await f.run(async (call) => {
      let refusals = 0;
      const invoke = (key: string) =>
        f.host.ports
          .runNativeOneShot(f.shot(call, { invocationKey: key }))
          .catch((error: unknown) => {
            refusals++;
            throw error;
          });
      const pending = Promise.allSettled([invoke('one'), invoke('two')]);
      try {
        await vi.waitFor(() => expect(refusals).toBe(1));
      } finally {
        release();
      }
      const results = await pending;
      expect(results.filter((item) => item.status === 'fulfilled')).toHaveLength(1);
      expect(results.filter((item) => item.status === 'rejected')).toHaveLength(1);
      expect(f.calls).toHaveLength(2);
    });
  });

  it('keeps the legacy ceiling observational for a settled live helper', async () => {
    const f = await fixture('exhausted', { ceiling: 384 });
    expect(
      (
        await f.run(async (call) => {
          await f.host.ports.runNativeOneShot(f.shot(call, { maxOutputTokens: 128 }));
        })
      ).status,
    ).toBe('completed');
    expect(f.calls.filter((call) => (call.payload.request.tools?.length ?? 0) === 0)).toHaveLength(
      1,
    );
    withDb(f.project, (db) => {
      const rows = db.prepare('SELECT binding_json FROM closure_pi_bindings').all() as {
        binding_json: string;
      }[];
      for (const row of rows) {
        const budget = JSON.parse(row.binding_json).runBudget;
        expect(budget.ceilingTokens).toBe(384);
        expect(budget.multiUnit).toBeUndefined();
      }
    });
  });

  it.each(['source', 'actor', 'cancel', 'readonly', 'binding', 'tool-ended'] as const)(
    'rechecks %s after child preparation before physical I/O',
    async (drift) => {
      const f = await fixture(`prepared-${drift}`);
      expect(
        (
          await f.run(async (call) => {
            const r = records(f, call);
            let restore: (() => void) | undefined;
            const ensure = f.gateway.ensureModel.bind(f.gateway);
            const spy = vi.spyOn(f.gateway, 'ensureModel').mockImplementation((args) => {
              const result = ensure(args);
              if (restore === undefined) {
                if (drift === 'tool-ended')
                  restore = editRecord(
                    f,
                    'tasks',
                    qualifyNativeLiveToolProducer(r).toolTaskId,
                    (record) => {
                      object(record.state).status = 'terminal';
                    },
                  );
                else
                  restore = withDb(f.project, (db) => {
                    if (drift === 'binding') {
                      const row = db
                        .prepare(
                          "SELECT binding_json FROM closure_pi_bindings WHERE request_id = 'A'",
                        )
                        .get() as { binding_json: string };
                      db.prepare(
                        "UPDATE closure_pi_bindings SET binding_json = 'damaged' WHERE request_id = 'A'",
                      ).run();
                      return () =>
                        withDb(f.project, (d) =>
                          d
                            .prepare(
                              "UPDATE closure_pi_bindings SET binding_json = ? WHERE request_id = 'A'",
                            )
                            .run(row.binding_json),
                        );
                    }
                    const row = db
                      .prepare('SELECT * FROM closure_pi_authority WHERE scope_id = ?')
                      .get(r.conversationId) as Record<string, unknown>;
                    if (drift === 'source')
                      db.prepare(
                        "UPDATE closure_pi_authority SET revisions_json = json_set(revisions_json, '$.source', 'changed') WHERE scope_id = ?",
                      ).run(r.conversationId);
                    if (drift === 'actor')
                      db.prepare(
                        "UPDATE closure_pi_authority SET actor = 'foreign' WHERE scope_id = ?",
                      ).run(r.conversationId);
                    if (drift === 'cancel')
                      db.prepare(
                        'UPDATE closure_pi_authority SET cancelled = 1, cancel_generation = cancel_generation + 1 WHERE scope_id = ?',
                      ).run(r.conversationId);
                    if (drift === 'readonly')
                      db.prepare(
                        "UPDATE closure_pi_authority SET permissions_json = '[]' WHERE scope_id = ?",
                      ).run(r.conversationId);
                    return () =>
                      withDb(f.project, (d) =>
                        d
                          .prepare(
                            'UPDATE closure_pi_authority SET revisions_json = ?, actor = ?, cancelled = ?, cancel_generation = ?, permissions_json = ? WHERE scope_id = ?',
                          )
                          .run(
                            row.revisions_json,
                            row.actor,
                            row.cancelled,
                            row.cancel_generation,
                            row.permissions_json,
                            r.conversationId,
                          ),
                      );
                  });
              }
              return result;
            });
            try {
              await expectRefusal(
                f,
                f.shot(call),
                /native-one-shot-original|parent|policy|source|qualification/,
              );
            } finally {
              spy.mockRestore();
              restore?.();
            }
          })
        ).status,
      ).toBe('completed');
    },
  );

  it('captures caller-owned live locator and assignment before the first await', async () => {
    const f = await fixture('caller-mutation');
    expect(
      (
        await f.run(async (call) => {
          const input = f.shot(call);
          const pending = f.host.ports.runNativeOneShot(input);
          object(input.origin).originalRequestId = 'foreign';
          object(input).userContent = 'changed';
          object(input).runPlan = { planId: 'foreign' };
          object(input).maxOutputTokens = 100000;
          expect((await pending).content).toBe('native summary');
          expect(f.calls[1].payload.request.messages).toEqual([
            { role: 'user', content: 'fresh source body' },
          ]);
          expect(f.calls[1].payload.request.maxTokens).toBe(64);
        })
      ).status,
    ).toBe('completed');
  });

  it('keeps validated inline image content in the fresh live child request', async () => {
    const f = await fixture('inline-image');
    const content = [
      { type: 'text' as const, text: 'fresh source body' },
      {
        type: 'image' as const,
        image: {
          b64Json:
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII=',
          mimeType: 'image/png',
        },
      },
    ];
    expect(
      (
        await f.run(async (call) => {
          expect(
            (await f.host.ports.runNativeOneShot(f.shot(call, { userContent: content }))).content,
          ).toBe('native summary');
          expect(f.calls[1].payload.request.messages).toEqual([{ role: 'user', content }]);
        })
      ).status,
    ).toBe('completed');
  });

  it('bounds malformed locators without selecting a latest native entry', () => {
    for (const sourceMessageId of ['pi@0', 'pi@01', 'pi@-1', 'pi@9007199254740992', 'latest']) {
      expect(() =>
        parseNativeLiveToolOccurrence({
          kind: 'live-tool',
          sourceMessageId,
          callId: 'a',
          callIndex: 0,
          toolName: 'lookup',
        }),
      ).toThrow(/live-reference-invalid/);
    }
  });
});
