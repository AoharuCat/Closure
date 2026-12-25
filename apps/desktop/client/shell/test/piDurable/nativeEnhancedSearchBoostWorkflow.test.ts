import Database from 'better-sqlite3';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import { afterEach, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import {
  enhancedGenerationConfigSchema,
  flatQuoted,
  stringifyFlatYaml,
} from '@closure/shared-contracts';
import {
  createWorkflowRuntime,
  installGatewayServices,
  registerBuiltinTools,
  setPromptsBaseDir,
  SHELL_EFFECT_EVIDENCE_ADAPTER,
  type EnhancedRequirementIR,
} from '@closure/desktop-agent';
import { setTaskSlotResolver } from '../../../../agent/src/runtime/taskModelRouting';
import { setExecuteToolFn } from '../../../../agent/src/tool/remote';
import { __clearGatewayServicesForTest } from '../../../../agent/src/gateway/seam';
import { _setAuthorProfilePathForTest } from '../../../../agent/src/runtime/workflow';
import { closeAllDbs } from '../../../../agent/src/agent/persistence';
import { flushSessionTranscript } from '../../../../agent/src/agent/session';
import { ENHANCED_TVD_BOOT_PROTOCOL } from '../../../../agent/src/runtime/enhancedGeneration/workspace';
import { WORKSPACE_DIRECTORY_NAME } from '../../../../../../packages/shared-contracts/src/contracts/workspace-paths';
import type { NativeEnhancedGoalState } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedGoalStore';
import type { NativeOperationSnapshot } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import type { NativeEnhancedConversationReceipt } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedConversation';

const physical = await vi.hoisted(async () => {
  const fs = await import('node:fs'),
    os = await import('node:os'),
    p = await import('node:path');
  return {
    home: fs.mkdtempSync(p.join(os.tmpdir(), 'TEST-enhanced-searchboost-')),
    model: undefined as typeof globalThis.fetch | undefined,
    page: undefined as typeof globalThis.fetch | undefined,
    decision: undefined as
      | typeof import('@closure/pi-runtime-host/runtime/piDurable/nativeDecisionHttp').dispatchNativeDecisionHttp
      | undefined,
  };
});
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const homedir = () => physical.home;
  return { ...actual, homedir, default: { ...actual, homedir } };
});
vi.mock('electron', () => {
  // Same dedicated partition identity for the real page service. Only its final
  // HTTP bytes are offline; no search handler, guard, parser or tool receipt is replaced.
  const researchSession = {
    fetch: (...args: Parameters<typeof globalThis.fetch>) => {
      if (!physical.page) throw new Error('unexpected physical research HTTP');
      return physical.page(...args);
    },
    cookies: { get: async () => [] },
    resolveProxy: async () => 'DIRECT',
    webRequest: { onBeforeRequest: vi.fn() },
    setProxy: async () => undefined,
  };
  return {
    app: { getPath: () => physical.home, isPackaged: false },
    BrowserWindow: { getAllWindows: () => [] },
    ipcMain: { handle: vi.fn() },
    safeStorage: {
      isEncryptionAvailable: () => true,
      getSelectedStorageBackend: () => 'gnome_libsecret',
      encryptString: (value: string) => Buffer.from(`enc:${value}`, 'utf8'),
      decryptString: (buf: Buffer) => buf.toString('utf8').replace(/^enc:/, ''),
    },
    session: {
      fromPartition: (partition: string) => {
        if (partition !== 'research')
          throw new Error(`unexpected Electron partition: ${partition}`);
        return researchSession;
      },
    },
  };
});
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
          fetch: (input, init) => {
            if (!physical.model) throw new Error('unexpected physical model HTTP');
            return physical.model(input, init);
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
      if (!physical.decision) throw new Error('unexpected physical decision HTTP');
      return physical.decision(...args);
    },
  };
});

import { _setModelConfigDirForTest } from '@closure/shell-core/config/configPathsAndSecrets';
import { readModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import { readTaskModelSlots } from '@closure/shell-core/config/taskModelSlots';
import { closeDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { handleToolExecute } from '../../main/ipc/toolExecution';
import {
  closeAllDialogueHosts,
  nativeDialoguePorts,
} from '../../main/runtime/piDurable/dialogueHostRegistry';
import { rmBestEffort } from '../rmBestEffort';

const model = { keyId: 'TEST-searchboost-original', modelId: 'TEST-searchboost-normal' };
const judge = { keyId: 'TEST-searchboost-judge', modelId: 'gemini-decision-1' };
const endpoint = 'https://offline-searchboost.invalid/v1/chat/completions';
// Public IP literals exercise the actual SSRF guard without DNS or allowlist doubles.
const archives = [
  'https://93.184.216.34/TEST-archive-a',
  'https://93.184.216.34/TEST-archive-b',
] as const;
const question =
  'TEST_PRIVATE_SEARCHBOOST_QUESTION: Compare the two archive records; give Conclusion, Evidence and Limitations.';
const params = {
  researchQuestion: question,
  workflow: 'complex',
  tasks: [
    `Read Archive A at ${archives[0]} and identify its harbor status.`,
    `Independently read Archive B at ${archives[1]} and identify its harbor status.`,
  ],
};
const authorRequest = `Delegate exactly one complex research workflow with the two supplied tasks. ${JSON.stringify(params)}`;
const rejected = 'TEST_UNVALIDATED_AGGREGATE: The harbor is closed.';
const solverProse = 'TEST_PRIVATE_REPORT_SOLVER: The Data workspace passed.';
const report = `Conclusion: The harbor is open.\nEvidence: Both fetched archives record open: ${archives.join(' and ')}.\nLimitations: These records establish no status at other times.`;
const parentAnswer = `The authorized research report is ready.\n${report}`;
const finalData = { content: report };
const dispatchId = 'TEST-whole-research-dispatch';
let projectPath: string | undefined, sessionId: string | undefined;
let failure: unknown, diagnosticContext: (() => unknown) | undefined;

afterEach(async ({ task }) => {
  const errors: unknown[] = [];
  try {
    await closeAllDialogueHosts();
  } catch (error) {
    errors.push(error);
  }
  try {
    if (sessionId) await flushSessionTranscript(sessionId);
    closeAllDbs();
    closeDb();
  } catch (error) {
    errors.push(error);
  }
  try {
    if (task.result?.state === 'fail' || failure || errors.length) {
      console.error(`[searchboost-failure-diagnostics] ${physical.home}`);
      writeFileSync(
        path.join(physical.home, 'failure.txt'),
        inspect(
          {
            failure: failure ?? task.result?.errors,
            shutdown: errors,
            physical: diagnosticContext?.(),
            projectPath,
          },
          { depth: 12, maxArrayLength: 100 },
        ),
        'utf8',
      );
      const file =
        projectPath &&
        path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite');
      if (!errors.length && file && existsSync(file)) {
        const db = new Database(file, { readonly: true, fileMustExist: true });
        try {
          const tables = new Set(
            (
              db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all() as {
                name: string;
              }[]
            ).map((row) => row.name),
          );
          const facts = Object.fromEntries(
            [
              'closure_pi_enhanced_goals',
              'closure_pi_enhanced_research_reports',
              'closure_pi_enhanced_conversation_stages',
              'closure_pi_enhanced_conversation_publications',
              'closure_pi_bindings',
              'closure_pi_occurrences',
              'closure_pi_attempts',
              'submissions',
              'tasks',
              'entries',
            ].map((table) => [
              table,
              tables.has(table) ? db.prepare(`SELECT * FROM ${table}`).all() : null,
            ]),
          );
          writeFileSync(
            path.join(physical.home, 'closed-native-facts.json'),
            JSON.stringify(facts, null, 2),
            'utf8',
          );
        } finally {
          db.close();
        }
      }
    } else rmBestEffort(physical.home);
  } finally {
    physical.model = undefined;
    physical.page = undefined;
    physical.decision = undefined;
    setExecuteToolFn(undefined);
    setTaskSlotResolver(undefined);
    _setAuthorProfilePathForTest(null);
    _setModelConfigDirForTest(null);
    __clearGatewayServicesForTest();
    vi.unstubAllGlobals();
    if (projectPath) revokePath(projectPath);
  }
  if (errors.length)
    throw new AggregateError(errors, 'SearchBoost fixture shutdown failed.', { cause: errors[0] });
});

function prepareProject(): string {
  const root = path.join(physical.home, 'work');
  projectPath = root;
  mkdirSync(root);
  allowPath(root);
  const document = createEmptyProjectDocument('TEST finite whole SearchBoost report');
  saveProject(root, document);
  ensureProject({ name: document.meta.name, type: 'novel', localFingerprint: root, path: root });
  const config = path.join(physical.home, 'model');
  mkdirSync(path.join(config, 'keys'), { recursive: true });
  _setModelConfigDirForTest(config);
  writeFileSync(
    path.join(config, 'keys', `${model.keyId}.yaml`),
    stringifyFlatYaml({
      id: model.keyId,
      name: model.keyId,
      protocol: 'openai-compatible',
      baseUrl: 'https://offline-searchboost.invalid/v1',
      apiKey: 'TEST-offline-only',
      'models.0.id': model.modelId,
      'models.0.alias': model.modelId,
      'models.0.capability': 'text',
      'models.0.enabled': true,
    }),
  );
  writeFileSync(
    path.join(config, 'keys', `${judge.keyId}.yaml`),
    stringifyFlatYaml({
      id: judge.keyId,
      name: judge.keyId,
      protocol: 'openai-compatible',
      apiKey: 'TEST-offline-only',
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
    manualEnabled: true,
    executionMode: 'tvd',
    evaluator: judge,
  });
  writeFileSync(
    path.join(config, 'enhanced-generation.yaml'),
    stringifyFlatYaml({ enhancedGeneration: flatQuoted(JSON.stringify(enhanced)) }),
  );
  writeFileSync(
    path.join(config, 'task-models.yaml'),
    stringifyFlatYaml(
      Object.fromEntries(
        ['dialogue', 'dispatch'].flatMap((slot) => [
          [`${slot}.keyId`, model.keyId],
          [`${slot}.modelId`, model.modelId],
        ]),
      ),
    ),
  );
  const workspace = path.join(root, WORKSPACE_DIRECTORY_NAME);
  mkdirSync(workspace, { recursive: true });
  writeFileSync(
    path.join(workspace, 'run-budget-plans.json'),
    JSON.stringify({
      schema: 1,
      defaultPlanId: 'TEST-searchboost-author',
      plans: { 'TEST-searchboost-author': { ceilingTokens: 8_000_000 } },
    }),
  );
  writeFileSync(
    path.join(workspace, 'model-hard-limits.json'),
    JSON.stringify({
      schemaVersion: 1,
      models: {
        [model.keyId]: {
          version: 1,
          provenance: 'TEST-offline-physical-bound',
          contextWindow: 100000,
          maxOutputTokens: 4096,
        },
      },
    }),
  );
  setTaskSlotResolver((slot) => readTaskModelSlots()?.[slot]);
  setPromptsBaseDir(fileURLToPath(new URL('../../../../agent/prompts/', import.meta.url)));
  _setAuthorProfilePathForTest(path.join(physical.home, 'TEST-profile.md'));
  registerBuiltinTools();
  installGatewayServices({
    gatewayMode: 'compat',
    durableMode: 'off',
    applicationEvidenceAdapters: [SHELL_EFFECT_EVIDENCE_ADAPTER],
  });
  expect(readModelConfigFromDisk().enhancedGeneration).toEqual(enhanced);
  return root;
}

function proposedIR(prompt: string): EnhancedRequirementIR {
  const input = JSON.parse(prompt) as {
    sources: Array<{ id: string; revision: string; hash: string; kind: string; text: string }>;
    fields: EnhancedRequirementIR['fields'];
    materials: EnhancedRequirementIR['materials'];
  };
  const original = input.sources.find((source) => source.kind === 'requirements')!;
  for (const text of [question, ...params.tasks]) expect(original.text).toContain(text);
  const sources = input.sources.map(({ id, revision, hash }) => ({ id, revision, hash }));
  const anchors = [
    {
      ...sources.find((source) => source.id === original.id)!,
      locator: `utf16:0:${original.text.length}`,
    },
  ];
  return {
    version: 'closure-requirements/1',
    revision: 'TEST-whole-report-1',
    sources,
    fields: input.fields,
    materials: input.materials,
    requirements: [{ id: 'original-report', interpretation: 'semantic', anchors }],
    assertions: [
      {
        id: 'content-string',
        requirementIds: ['original-report'],
        anchors,
        predicate: { kind: 'type', path: ['content'], type: 'string' },
      },
      {
        id: 'grounded-report',
        requirementIds: ['original-report'],
        anchors,
        predicate: {
          kind: 'semantic',
          predicate: 'archive-grounded-report',
          revision: '1',
          operands: { sections: ['Conclusion', 'Evidence', 'Limitations'] },
          materialIds: input.materials.map((material) => material.id),
        },
      },
    ],
    expression: {
      op: 'all',
      args: ['content-string', 'grounded-report'].map((id) => ({ op: 'assertion', id })),
    },
  };
}

type WireMessage = { role: string; content?: unknown; tool_call_id?: string };
type WireRequest = {
  model: string;
  stream?: boolean;
  messages: WireMessage[];
  tools?: { function: { name: string } }[];
};
function completion(
  body: WireRequest,
  text: string,
  tool?: { id: string; name: string; arguments: string },
): Response {
  const toolCalls = tool
    ? [
        {
          index: 0,
          id: tool.id,
          type: 'function',
          function: { name: tool.name, arguments: tool.arguments },
        },
      ]
    : undefined;
  const finish = tool ? 'tool_calls' : 'stop',
    usage = { prompt_tokens: 8, completion_tokens: 3, total_tokens: 11 };
  if (!body.stream)
    return Response.json({
      id: 'TEST-report-response',
      object: 'chat.completion',
      model: body.model,
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: text,
            ...(toolCalls ? { tool_calls: toolCalls } : {}),
          },
          finish_reason: finish,
        },
      ],
      usage,
    });
  const chunks = [
    {
      id: 'TEST-report-response',
      object: 'chat.completion.chunk',
      model: body.model,
      choices: [
        {
          index: 0,
          delta: {
            role: 'assistant',
            ...(text ? { content: text } : {}),
            ...(toolCalls ? { tool_calls: toolCalls } : {}),
          },
          finish_reason: null,
        },
      ],
    },
    {
      id: 'TEST-report-response',
      object: 'chat.completion.chunk',
      model: body.model,
      choices: [{ index: 0, delta: {}, finish_reason: finish }],
      usage,
    },
  ];
  return new Response(
    chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } },
  );
}

it('publishes only the validated whole SearchBoost report after real leaf evidence and TVD before parent delivery', async () => {
  try {
    const root = prepareProject(),
      file = path.join(root, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite');
    const timeline: string[] = [],
      judges: string[] = [],
      pageReads: string[] = [];
    const searcherCalls = new Map<string, number>();
    let parentCalls = 0,
      summaryCalls = 0,
      proposal: EnhancedRequirementIR | undefined;
    let normalReport: string | undefined, physicalFailure: unknown;
    diagnosticContext = () => ({
      timeline,
      judges,
      pageReads,
      searcherCalls: [...searcherCalls],
      parentCalls,
      summaryCalls,
      normalReport,
      physicalFailure,
    });
    const read = <T>(query: (db: Database.Database) => T): T => {
      const db = new Database(file, { readonly: true, fileMustExist: true });
      try {
        return query(db);
      } finally {
        db.close();
      }
    };
    const reportGoal = () =>
      read((db) => {
        const rows = db
          .prepare(
            "SELECT state_json FROM closure_pi_enhanced_goals WHERE json_extract(state_json,'$.family')='research' AND json_extract(state_json,'$.input.role')='research-report'",
          )
          .all() as { state_json: string }[];
        expect(rows).toHaveLength(1);
        return JSON.parse(rows[0].state_json) as NativeEnhancedGoalState;
      });
    const formalReadback = (goal: NativeEnhancedGoalState) =>
      read((db) => {
        const receipt = goal.publication.receipt as NativeEnhancedConversationReceipt;
        expect(receipt).toMatchObject({
          kind: 'native-enhanced-conversation-publication',
          version: 1,
          ref: goal.ref,
          candidateSha256: goal.candidate!.hash,
        });
        const row = db
          .prepare('SELECT record FROM entries WHERE id=? AND conversation_id=?')
          .get(receipt.entryId, Number(receipt.conversationId)) as { record: string };
        const entry = JSON.parse(row.record);
        expect(entry.kind).toBe('closure.enhanced-answer');
        expect(entry).not.toHaveProperty('model');
        expect(entry.data).toEqual({
          version: 1,
          ref: goal.ref,
          candidateSha256: receipt.candidateSha256,
          publication: 'tool-report',
          content: report,
        });
        const publication = db
          .prepare(
            'SELECT status,receipt_json FROM closure_pi_enhanced_conversation_publications WHERE conversation_id=? AND candidate_sha256=?',
          )
          .get(receipt.conversationId, receipt.candidateSha256) as {
          status: string;
          receipt_json: string;
        };
        expect(publication.status).toBe('confirmed');
        expect(JSON.parse(publication.receipt_json)).toEqual(receipt);
        expect(
          db.prepare('SELECT status FROM submissions WHERE id=?').get(receipt.submissionId),
        ).toEqual({ status: 'done' });
        return receipt;
      });
    physical.page = async (input, init) => {
      try {
        init?.signal?.throwIfAborted();
        const url = String(input);
        expect(archives).toContain(url);
        expect(init?.redirect).toBe('manual');
        pageReads.push(url);
        const archive = url === archives[0] ? 'A' : 'B';
        return new Response(
          `<html><body><h1>Archive ${archive}</h1><p>Archive ${archive} records the harbor as open on the recorded day. This is a finite historical record, not a claim about conditions on other days.</p></body></html>`,
          { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } },
        );
      } catch (cause) {
        physicalFailure = cause;
        throw cause;
      }
    };
    physical.decision = async (prepared, signal, _limits, onDispatch) => {
      try {
        signal.throwIfAborted();
        onDispatch();
        expect(prepared.request.model).toEqual(judge);
        expect(prepared.url).toBe('https://generativelanguage.googleapis.com/v1beta/decisions');
        const request = prepared.request;
        const payload = JSON.parse(
          request.input
            .filter((part) => part.type === 'text')
            .map((part) => part.text)
            .join('\n'),
        );
        judges.push(request.requestId);
        let selected: string;
        if (request.requestId.startsWith('fidelity-')) {
          expect(payload.ir).toEqual(proposal);
          expect(summaryCalls).toBe(1);
          timeline.push('fidelity');
          selected = 'faithful';
        } else {
          const content = payload.candidate?.content;
          selected = content === report || content === parentAnswer ? 'completed' : 'not-completed';
          if (
            request.requestId.startsWith('original-') &&
            typeof content === 'string' &&
            content.includes(rejected)
          ) {
            expect(summaryCalls).toBe(1);
            expect(pageReads.slice().sort()).toEqual([...archives].sort());
            expect(content).toContain('Complex 研究：completed；停止原因：sufficient-evidence。');
            expect(reportGoal()).toMatchObject({
              completed: false,
              publication: { status: 'pending' },
            });
            normalReport = content;
            timeline.push('whole-normal-rejected');
          } else if (request.requestId.startsWith('released-goal-') && content === report) {
            expect(parentCalls).toBe(2); // Parent is still awaiting the real dispatch tool.
            const goal = reportGoal();
            expect(goal).toMatchObject({ completed: false, publication: { status: 'confirmed' } });
            expect(payload.nativeEffects.readbackConfirmed).toBe(true);
            expect(formalReadback(goal)).toEqual(payload.nativeEffects.receipt);
            timeline.push('report-readback');
          }
        }
        return {
          status: 200,
          body: {
            answers: Object.fromEntries(
              request.questions.map((q) => {
                if (q.type !== 'choice' || !q.choices.includes(selected))
                  throw new Error('unexpected physical decision question');
                return [
                  q.id,
                  {
                    type: 'choice',
                    choice: selected,
                    probabilities: Object.fromEntries(
                      q.choices.map((choice) => [choice, choice === selected ? 1 : 0]),
                    ),
                  },
                ];
              }),
            ),
            usage: { total_input_tokens: 5, total_output_tokens: 0 },
          },
        };
      } catch (cause) {
        physicalFailure = cause;
        throw cause;
      }
    };
    physical.model = async (input, init) => {
      try {
        init?.signal?.throwIfAborted();
        expect(String(input)).toBe(endpoint);
        const body = JSON.parse(String(init?.body)) as WireRequest;
        expect(body.model).toBe(model.modelId);
        const serialized = JSON.stringify(body.messages);
        const system = body.messages
          .filter((message) => message.role === 'system')
          .map((message) => String(message.content))
          .join('\n');
        const tool = (name: string, id: string, args: unknown = {}) =>
          completion(body, '', { name, id, arguments: JSON.stringify(args) });
        if (system.includes('Compile the requested source-bound requirement IR.')) {
          expect(timeline).toContain('whole-normal-rejected');
          proposal = proposedIR(
            String(body.messages.filter((message) => message.role === 'user').at(-1)!.content),
          );
          timeline.push('compile');
          return completion(body, JSON.stringify(proposal));
        }
        if (system.includes(ENHANCED_TVD_BOOT_PROTOCOL)) {
          expect(timeline).toContain('fidelity');
          for (const text of [question, ...params.tasks, rejected, normalReport!])
            expect(serialized).not.toContain(text);
          const result = (id: string) => {
            const message = body.messages.find(
              (item) => item.role === 'tool' && item.tool_call_id === id,
            );
            return message ? JSON.parse(String(message.content)) : undefined;
          };
          const assertions = result('report-assertions'),
            red = result('report-red'),
            data = result('report-data');
          const written = result('report-write'),
            green = result('report-green');
          if (!assertions) {
            const view = JSON.parse(
              String(body.messages.filter((message) => message.role === 'user').at(-1)?.content),
            );
            expect(Object.keys(view).sort()).toEqual(['assertions', 'blankData', 'materials']);
            expect(view.blankData).toEqual({ content: null });
            return tool('tvd_read_assertions', 'report-assertions');
          }
          if (!red) return tool('tvd_run_validator', 'report-red');
          if (!data) {
            expect(red).toMatchObject({ ok: true, value: { completed: false } });
            expect(red.value.failures.length).toBeGreaterThan(0);
            timeline.push('workspace-red');
            return tool('tvd_read_data', 'report-data');
          }
          if (!written) {
            expect(data).toMatchObject({ ok: true, value: { data: { content: null } } });
            return tool('tvd_write_data', 'report-write', {
              expectedRevision: data.value.revision,
              data: finalData,
            });
          }
          if (!green) {
            expect(written).toMatchObject({ ok: true, value: { revision: 1, data: finalData } });
            return tool('tvd_run_validator', 'report-green');
          }
          expect(green).toMatchObject({ ok: true, value: { completed: true, failures: [] } });
          timeline.push('workspace-green');
          return completion(body, solverProse);
        }
        if (serialized.includes('You are the **search-boost-searcher-agent** agent.')) {
          const url = archives.find((archive) => serialized.includes(archive));
          expect(url).toBeDefined();
          const calls = (searcherCalls.get(url!) ?? 0) + 1;
          searcherCalls.set(url!, calls);
          expect(body.tools?.map((item) => item.function.name)).toEqual(
            expect.arrayContaining(['web_fetch', 'web_search']),
          );
          expect(body.tools?.some((item) => item.function.name === 'dispatch_researcher')).toBe(
            false,
          );
          const id = url === archives[0] ? 'TEST-fetch-a' : 'TEST-fetch-b';
          if (calls === 1) return tool('web_fetch', id, { url });
          expect(calls).toBe(2);
          const fetched = body.messages.find(
            (message) => message.role === 'tool' && message.tool_call_id === id,
          );
          expect(fetched).toBeDefined();
          expect(String(fetched!.content)).toContain('harbor as open');
          return completion(
            body,
            `## Conclusion\n${rejected}\n## Sources\n${url} — fetched passage records open.\n## Unverified\nnone\n## Still missing\nnone`,
          );
        }
        if (serialized.includes('You are the **search-boost-summarizer-agent** agent.')) {
          summaryCalls++;
          expect(summaryCalls).toBe(1);
          expect(body.tools ?? []).toHaveLength(0);
          expect(serialized).toContain('fetched-passage');
          for (const url of archives) expect(serialized).toContain(url);
          return completion(
            body,
            JSON.stringify({
              synthesis: rejected,
              conflicts: 'none',
              gaps: 'none',
              evidence_sufficient: true,
              need_another_round: false,
              nextTasks: [],
            }),
          );
        }
        parentCalls++;
        if (parentCalls === 1) {
          expect(
            body.messages.some(
              (message) =>
                message.role === 'user' && String(message.content).includes(authorRequest),
            ),
          ).toBe(true);
          return tool('discover_tools', 'discover-researcher', {
            toolIds: ['dispatch_researcher'],
          });
        }
        if (parentCalls === 2) {
          expect(body.tools?.some((item) => item.function.name === 'dispatch_researcher')).toBe(
            true,
          );
          timeline.push('author-dispatch');
          return tool('dispatch_researcher', dispatchId, params);
        }
        expect(parentCalls).toBe(3);
        const delivery = body.messages.find(
          (message) => message.role === 'tool' && message.tool_call_id === dispatchId,
        );
        expect(delivery).toBeDefined();
        expect(String(delivery!.content)).toContain(report);
        const goal = reportGoal();
        expect(goal).toMatchObject({ completed: true, publication: { status: 'confirmed' } });
        formalReadback(goal);
        for (const text of [rejected, solverProse, ENHANCED_TVD_BOOT_PROTOCOL])
          expect(serialized).not.toContain(text);
        timeline.push('parent-delivery');
        return completion(body, parentAnswer);
      } catch (cause) {
        physicalFailure = cause;
        throw cause;
      }
    };
    vi.stubGlobal('fetch', () => {
      throw new Error('unexpected I/O outside owned physical transports');
    });
    setExecuteToolFn((toolId, args, context) =>
      handleToolExecute({ toolId, params: args as Record<string, unknown>, ...context }),
    );
    const runtime = createWorkflowRuntime({
      nativeDialogue: nativeDialoguePorts,
      generate: async () => {
        throw new Error('unexpected second model executor');
      },
    });
    const session = runtime.createSession({
      agentName: 'writer',
      projectPath: root,
      mode: 'discussion',
    });
    sessionId = session.id;
    await runtime.streamMessage({
      sessionId,
      content: authorRequest,
      runPlan: { planId: 'TEST-searchboost-author' },
      abortSignal: new AbortController().signal,
      sendEvent: () => undefined,
    });
    if (physicalFailure) throw physicalFailure;
    const goal = reportGoal();
    expect(goal).toMatchObject({
      family: 'research',
      input: { role: 'research-report' },
      completed: true,
      normalAttempts: 1,
      solverAttempts: 1,
      candidate: { data: finalData },
      publication: { status: 'confirmed' },
    });
    expect(goal.rejectedHashes).toHaveLength(1);
    expect(normalReport).toContain(rejected);
    expect(normalReport).not.toBe(report);
    expect(parentCalls).toBe(3);
    expect(summaryCalls).toBe(1);
    expect([...searcherCalls.values()]).toEqual([2, 2]);
    expect(timeline).toEqual([
      'author-dispatch',
      'whole-normal-rejected',
      'compile',
      'fidelity',
      'workspace-red',
      'workspace-green',
      'report-readback',
      'parent-delivery',
    ]);
    const receipt = formalReadback(goal);
    type BindingRow = { conversation_id: string; request_id: string; binding_json: string };
    type Binding = {
      authority: { revisions: Record<string, string> };
      runBudget: { budgetRef: string };
    };
    const bindings = read(
      (db) =>
        db
          .prepare('SELECT conversation_id,request_id,binding_json FROM closure_pi_bindings')
          .all() as BindingRow[],
    ).map((row) => {
      const value = JSON.parse(row.binding_json) as Binding;
      return {
        ...row,
        value,
        snapshot: JSON.parse(
          value.authority.revisions['closure.operation'] ?? 'null',
        ) as NativeOperationSnapshot | null,
      };
    });
    const parent = bindings.find(
      (row) => row.snapshot?.rootKind === 'session' && row.snapshot.sessionId === session.id,
    )!;
    expect(parent).toBeDefined();
    expect(goal.ref.operation).toEqual({
      projectPath: root,
      sessionId,
      originalRequestId: parent.request_id,
    });
    for (const role of [
      'search-boost-searcher-agent',
      'search-boost-summarizer-agent',
      'research-report',
    ]) {
      expect(parent.snapshot!.roles[role]).toMatchObject({
        modelRef: model,
        enabledByTool: 'dispatch_researcher',
      });
    }
    const members = bindings.filter((row) => row.snapshot?.rootSource === 'research-report-member');
    expect(members).toHaveLength(3);
    expect(members.map((row) => row.snapshot!.rootRole).sort()).toEqual([
      'search-boost-searcher-agent',
      'search-boost-searcher-agent',
      'search-boost-summarizer-agent',
    ]);
    expect(
      members
        .filter((row) => row.snapshot!.rootRole === 'search-boost-searcher-agent')
        .map((row) => row.snapshot!.rootAttempt)
        .sort(),
    ).toEqual([1, 2]);
    expect(
      members.find((row) => row.snapshot!.rootRole === 'search-boost-summarizer-agent')!.snapshot!
        .rootAttempt,
    ).toBe(1);
    for (const member of members) {
      expect(member.value.runBudget.budgetRef).toBe(parent.value.runBudget.budgetRef);
      expect(member.snapshot).toMatchObject({
        rootKind: 'child',
        parentOperation: {
          operation: goal.ref.operation,
          role: member.snapshot!.rootRole,
          toolOccurrence: {
            kind: 'live-tool',
            toolName: 'dispatch_researcher',
            callId: dispatchId,
          },
        },
      });
      expect(member.snapshot!.rootInvocationKey).toBe(
        `${dispatchId}:${member.snapshot!.sessionId}`,
      );
    }
    const intake = read(
      (db) =>
        db.prepare('SELECT intake_json FROM closure_pi_enhanced_research_reports').all() as {
          intake_json: string;
        }[],
    );
    expect(intake).toHaveLength(1);
    expect(JSON.parse(intake[0].intake_json)).toMatchObject({
      ref: goal.ref,
      params,
      occurrence: { toolName: 'dispatch_researcher', callId: dispatchId },
    });
    const goals = read(
      (db) =>
        db.prepare('SELECT state_json FROM closure_pi_enhanced_goals').all() as {
          state_json: string;
        }[],
    ).map((row) => JSON.parse(row.state_json) as NativeEnhancedGoalState);
    expect(goals.filter((item) => item.family === 'research')).toHaveLength(1); // No leaf goal/judge engine.
    const solver = bindings.filter((row) => row.snapshot?.rootSource === 'enhanced-tvd');
    expect(solver).toHaveLength(1);
    expect(solver[0].value.runBudget.budgetRef).toBe(parent.value.runBudget.budgetRef);
    const decisions = read((db) =>
      db
        .prepare(
          "SELECT conversation_id,task_id,status,outcome_json FROM closure_pi_attempts WHERE json_type(outcome_json,'$.nativeDecision') IS NOT NULL",
        )
        .all(),
    ) as { conversation_id: string; task_id: string; status: string; outcome_json: string }[];
    expect(decisions.length).toBeGreaterThan(0);
    expect(
      decisions.map((row) => JSON.parse(row.outcome_json).nativeDecision.requestId).sort(),
    ).toEqual([...judges].sort());
    for (const attempt of decisions) {
      const proof = JSON.parse(attempt.outcome_json).nativeDecision;
      expect(attempt.status).toBe('settled');
      expect(proof.budgetRef).toBe(parent.value.runBudget.budgetRef);
      const owner = bindings.find(
        (row) =>
          row.conversation_id === attempt.conversation_id &&
          row.request_id === proof.operation.originalRequestId,
      )!;
      expect(owner).toBeDefined();
      expect(owner.value.runBudget.budgetRef).toBe(parent.value.runBudget.budgetRef);
      expect(
        read((db) =>
          db.prepare('SELECT conversation_id FROM tasks WHERE id=?').get(Number(attempt.task_id)),
        ),
      ).toEqual({ conversation_id: Number(attempt.conversation_id) });
    }
    const messages = runtime.getSession(session.id)!.messages;
    const delivery = messages
      .flatMap((message) => message.toolResults ?? [])
      .find((result) => result.toolCallId === dispatchId)!;
    expect(delivery.output).toBe(report);
    expect(delivery.metadata).toEqual({ enhancedGoal: goal.ref });
    for (const key of ['ok', 'evidenceSufficient', 'reports', 'summaries', 'observedSources'])
      expect(delivery.metadata).not.toHaveProperty(key);
    expect(messages.filter((message) => message.role === 'assistant').at(-1)?.content).toBe(
      parentAnswer,
    );
    for (const text of [rejected, solverProse])
      expect(JSON.stringify(messages)).not.toContain(text);
    const formal = read(
      (db) =>
        db.prepare('SELECT record FROM entries WHERE id=?').get(receipt.entryId) as {
          record: string;
        },
    );
    expect(formal.record).not.toContain(rejected);
    expect(formal.record).not.toContain('evidenceSufficient');
  } catch (error) {
    failure = error;
    throw error;
  }
}, 360_000);
