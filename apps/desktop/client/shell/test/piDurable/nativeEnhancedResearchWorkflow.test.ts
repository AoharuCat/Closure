import Database from 'better-sqlite3';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import {
  enhancedGenerationConfigSchema,
  flatQuoted,
  stringifyFlatYaml,
  type PiNativeSessionHistoryEntry,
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
    home: fs.mkdtempSync(p.join(os.tmpdir(), 'TEST-enhanced-research-')),
    fetch: undefined as typeof globalThis.fetch | undefined,
    decision: undefined as
      | typeof import('@closure/pi-runtime-host/runtime/piDurable/nativeDecisionHttp').dispatchNativeDecisionHttp
      | undefined,
  };
});
// Only the external Electron shell and final physical decision HTTP are replaced.
// Text models use the real registry/gateway/carrier/parser with offline fetch bytes.
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const homedir = () => physical.home;
  return { ...actual, homedir, default: { ...actual, homedir } };
});
vi.mock('electron', () => ({
  app: { getPath: () => physical.home, isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn() },
  safeStorage: {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (value: string) => Buffer.from(`enc:${value}`, 'utf8'),
    decryptString: (buf: Buffer) => buf.toString('utf8').replace(/^enc:/, ''),
  },
}));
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
            if (!physical.fetch) throw new Error('unexpected physical research model I/O');
            return physical.fetch(input, init);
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
      if (!physical.decision) throw new Error('unexpected physical decision I/O');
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

const model = { keyId: 'TEST-research-original', modelId: 'TEST-research-normal' };
const judge = { keyId: 'TEST-research-judge', modelId: 'gemini-decision-1' };
const endpoint = 'https://offline-research.invalid/v1/chat/completions';
const question =
  'TEST_PRIVATE_RESEARCH_QUESTION: Compare the supplied finite records: Archive A records the harbor open; Archive B agrees. Give Conclusion, Evidence and Limitations.';
const authorRequest = `Delegate exactly one legacy researcher, without workflow or tasks. ${question}`;
const rejectedDraft =
  'TEST_UNVALIDATED_CHILD_DRAFT: The harbor is closed, with no supporting record.';
const solverProse = 'TEST_PRIVATE_SOLVER_PROSE: The workspace is green.';
const report =
  'Conclusion: The harbor is open.\nEvidence: Archive A and Archive B agree.\nLimitations: These supplied records do not establish conditions at other times.';
const parentAnswer = `Research completed.\n${report}`;
const finalData = { content: report };
const dispatchId = 'TEST-legacy-research-dispatch';
let projectPath: string | undefined, parentSessionId: string | undefined;
let failed: unknown,
  failedTest = false,
  diagnosticContext: (() => unknown) | undefined;

function diagnostic(file: string, value: unknown): void {
  const seen = new WeakSet<object>();
  writeFileSync(
    file,
    JSON.stringify(
      value,
      (_key, item: unknown) => {
        if (typeof item === 'bigint') return item.toString();
        if (item && typeof item === 'object') {
          if (seen.has(item)) return '[Circular]';
          seen.add(item);
          if (item instanceof Error)
            return {
              ...item,
              name: item.name,
              message: item.message,
              stack: item.stack,
              cause: item.cause,
              ...(item instanceof AggregateError ? { errors: item.errors } : {}),
            };
        }
        return item;
      },
      2,
    ),
    'utf8',
  );
}

afterEach(async ({ task }) => {
  if (task.result?.state === 'fail' && !failedTest) {
    failedTest = true;
    failed = task.result.errors;
  }
  const errors: unknown[] = [];
  let hostClosed = false,
    databasesClosed = false;
  try {
    await closeAllDialogueHosts();
    hostClosed = true;
  } catch (error) {
    errors.push(error);
  }
  try {
    if (parentSessionId) await flushSessionTranscript(parentSessionId);
    closeAllDbs();
    closeDb();
    databasesClosed = true;
  } catch (error) {
    errors.push(error);
  }
  try {
    if (failedTest || errors.length) {
      const directory = path.join(physical.home, 'failure-diagnostics');
      mkdirSync(directory, { recursive: true });
      // Preserve private fixture files in owned Temp, after close. Log paths only.
      console.error(`[research-failure-diagnostics] ${directory}`);
      diagnostic(path.join(directory, 'error.json'), {
        failed,
        errors,
        hostClosed,
        databasesClosed,
        physical: diagnosticContext?.(),
      });
      const file =
        projectPath &&
        path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite');
      diagnostic(path.join(directory, 'manifest.json'), {
        projectPath,
        nativeDatabase: file,
        snapshotStatus: hostClosed && databasesClosed ? 'closed' : 'shutdown-incomplete',
      });
      if (hostClosed && databasesClosed && file && existsSync(file)) {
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
              'closure_pi_enhanced_conversation_stages',
              'closure_pi_enhanced_conversation_publications',
              'closure_pi_bindings',
              'closure_pi_session_map',
              'closure_pi_authority',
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
          diagnostic(path.join(directory, 'closed-native-facts.json'), facts);
        } finally {
          db.close();
        }
      }
    } else rmBestEffort(physical.home);
  } finally {
    physical.fetch = undefined;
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
    throw new AggregateError(errors, 'Research fixture shutdown failed.', { cause: errors[0] });
});

function prepareProject(): string {
  const root = path.join(physical.home, 'work');
  projectPath = root;
  mkdirSync(root);
  allowPath(root);
  const document = createEmptyProjectDocument('TEST finite legacy research');
  saveProject(root, document);
  ensureProject({ name: document.meta.name, type: 'novel', localFingerprint: root, path: root });
  const configDir = path.join(physical.home, 'model');
  mkdirSync(path.join(configDir, 'keys'), { recursive: true });
  _setModelConfigDirForTest(configDir);
  writeFileSync(
    path.join(configDir, 'keys', `${model.keyId}.yaml`),
    stringifyFlatYaml({
      id: model.keyId,
      name: model.keyId,
      protocol: 'openai-compatible',
      baseUrl: 'https://offline-research.invalid/v1',
      apiKey: 'TEST-not-a-real-secret',
      'models.0.id': model.modelId,
      'models.0.alias': model.modelId,
      'models.0.capability': 'text',
      'models.0.enabled': true,
    }),
  );
  writeFileSync(
    path.join(configDir, 'keys', `${judge.keyId}.yaml`),
    stringifyFlatYaml({
      id: judge.keyId,
      name: judge.keyId,
      protocol: 'openai-compatible',
      apiKey: 'TEST-not-a-real-secret',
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
    path.join(configDir, 'enhanced-generation.yaml'),
    stringifyFlatYaml({ enhancedGeneration: flatQuoted(JSON.stringify(enhanced)) }),
  );
  writeFileSync(
    path.join(configDir, 'task-models.yaml'),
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
      defaultPlanId: 'TEST-research-author',
      plans: { 'TEST-research-author': { ceilingTokens: 8_000_000 } },
    }),
  );
  writeFileSync(
    path.join(workspace, 'model-hard-limits.json'),
    JSON.stringify({
      schemaVersion: 1,
      models: {
        [model.keyId]: {
          version: 1,
          provenance: 'TEST-offline-research-physical-bound',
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

// Script only the compiler's physical response. The actual compiler still checks
// exact source identities, spans, fields, expression and independent fidelity.
function proposedIR(prompt: string): EnhancedRequirementIR {
  const input = JSON.parse(prompt) as {
    sources: Array<{ id: string; revision: string; hash: string; kind: string; text: string }>;
    fields: EnhancedRequirementIR['fields'];
    materials: EnhancedRequirementIR['materials'];
  };
  const original = input.sources.find((source) => source.kind === 'requirements')!;
  expect(original.text).toContain(question);
  const sources = input.sources.map(({ id, revision, hash }) => ({ id, revision, hash }));
  const anchors = [
    {
      ...sources.find((source) => source.id === original.id)!,
      locator: `utf16:0:${original.text.length}`,
    },
  ];
  return {
    version: 'closure-requirements/1',
    revision: 'TEST-research-proposal-1',
    sources,
    fields: input.fields,
    materials: input.materials,
    requirements: [{ id: 'grounded-report', interpretation: 'semantic', anchors }],
    assertions: [
      {
        id: 'content-string',
        requirementIds: ['grounded-report'],
        anchors,
        predicate: { kind: 'type', path: ['content'], type: 'string' },
      },
      {
        id: 'report-grounding',
        requirementIds: ['grounded-report'],
        anchors,
        predicate: {
          kind: 'semantic',
          predicate: 'finite-record-grounded-report',
          revision: '1',
          operands: { sections: ['Conclusion', 'Evidence', 'Limitations'] },
          materialIds: input.materials.map((material) => material.id),
        },
      },
    ],
    expression: {
      op: 'all',
      args: ['content-string', 'report-grounding'].map((id) => ({ op: 'assertion', id })),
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
      id: 'TEST-research-response',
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
      id: 'TEST-research-response',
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
      id: 'TEST-research-response',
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

it('runs authored legacy research dispatch through TVD red/edit/green and formal Pi readback before parent delivery', async () => {
  try {
    const root = prepareProject(),
      file = path.join(root, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite');
    const timeline: string[] = [],
      judges: string[] = [];
    let proposal: EnhancedRequirementIR | undefined,
      physicalFailure: unknown,
      parentCalls = 0,
      childCalls = 0;
    diagnosticContext = () => ({ timeline, judges, parentCalls, childCalls, physicalFailure });
    const read = <T>(query: (db: Database.Database) => T): T => {
      const db = new Database(file, { readonly: true, fileMustExist: true });
      try {
        return query(db);
      } finally {
        db.close();
      }
    };
    const researchGoal = () =>
      read((db) => {
        const rows = db
          .prepare(
            "SELECT state_json FROM closure_pi_enhanced_goals WHERE json_extract(state_json,'$.family')='research'",
          )
          .all() as { state_json: string }[];
        expect(rows).toHaveLength(1);
        return JSON.parse(rows[0].state_json) as NativeEnhancedGoalState;
      });
    const assertFormalReadback = (goal: NativeEnhancedGoalState) =>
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
        expect(JSON.parse(row.record)).toMatchObject({
          kind: 'closure.enhanced-answer',
          data: { ref: goal.ref, candidateSha256: receipt.candidateSha256 },
          model: [
            { role: 'assistant', content: [{ type: 'text', text: report }], stopReason: 'stop' },
          ],
        });
        const actual = db
          .prepare(
            'SELECT status,receipt_json FROM closure_pi_enhanced_conversation_publications WHERE conversation_id=? AND candidate_sha256=?',
          )
          .get(receipt.conversationId, receipt.candidateSha256) as {
          status: string;
          receipt_json: string;
        };
        expect(actual.status).toBe('confirmed');
        expect(JSON.parse(actual.receipt_json)).toEqual(receipt);
        expect(
          db.prepare('SELECT status FROM submissions WHERE id=?').get(receipt.submissionId),
        ).toEqual({ status: 'done' });
        return receipt;
      });

    physical.decision = async (prepared, signal, _limits, onDispatch) => {
      try {
        signal.throwIfAborted();
        onDispatch();
        expect(prepared.url).toBe('https://generativelanguage.googleapis.com/v1beta/decisions');
        expect(prepared.request.model).toEqual(judge);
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
          timeline.push('fidelity');
          selected = 'faithful';
        } else {
          const candidate = payload.candidate as { content?: string } | undefined;
          selected =
            candidate?.content === report || candidate?.content === parentAnswer
              ? 'completed'
              : 'not-completed';
          if (request.requestId.startsWith('original-') && candidate?.content === rejectedDraft) {
            expect(researchGoal()).toMatchObject({
              completed: false,
              publication: { status: 'pending' },
            });
            timeline.push('research-normal-rejected');
          } else if (
            request.requestId.startsWith('released-goal-') &&
            candidate?.content === report
          ) {
            const goal = researchGoal();
            expect(goal).toMatchObject({ completed: false, publication: { status: 'confirmed' } });
            expect(payload.nativeEffects.readbackConfirmed).toBe(true);
            expect(assertFormalReadback(goal)).toEqual(payload.nativeEffects.receipt);
            timeline.push('research-published-readback');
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
    const offlineFetch: typeof globalThis.fetch = async (input, init) => {
      try {
        init?.signal?.throwIfAborted();
        expect(String(input)).toBe(endpoint);
        const body = JSON.parse(String(init?.body)) as WireRequest;
        expect(body.model).toBe(model.modelId);
        const system = body.messages
          .filter((message) => message.role === 'system')
          .map((message) => String(message.content))
          .join('\n');
        const serialized = JSON.stringify(body.messages);
        if (system.includes('Compile the requested source-bound requirement IR.')) {
          const prompt = body.messages.filter((message) => message.role === 'user').at(-1)!;
          proposal = proposedIR(String(prompt.content));
          timeline.push('compile');
          return completion(body, JSON.stringify(proposal));
        }
        if (system.includes(ENHANCED_TVD_BOOT_PROTOCOL)) {
          expect(timeline).toContain('fidelity');
          expect(serialized).not.toContain('TEST_PRIVATE_RESEARCH_QUESTION');
          expect(serialized).not.toContain(rejectedDraft);
          const result = (id: string) => {
            const message = body.messages.find(
              (item) => item.role === 'tool' && item.tool_call_id === id,
            );
            return message ? JSON.parse(String(message.content)) : undefined;
          };
          const assertions = result('research-assertions'),
            red = result('research-red'),
            data = result('research-data');
          const written = result('research-write'),
            green = result('research-green');
          const tool = (name: string, id: string, args: unknown = {}) =>
            completion(body, '', { name, id, arguments: JSON.stringify(args) });
          if (!assertions) {
            const view = JSON.parse(
              String(body.messages.filter((message) => message.role === 'user').at(-1)?.content),
            );
            expect(Object.keys(view).sort()).toEqual(['assertions', 'blankData', 'materials']);
            expect(view.blankData).toEqual({ content: null });
            return tool('tvd_read_assertions', 'research-assertions');
          }
          if (!red) return tool('tvd_run_validator', 'research-red');
          if (!data) {
            expect(red).toMatchObject({ ok: true, value: { completed: false } });
            expect(red.value.failures.length).toBeGreaterThan(0);
            timeline.push('workspace-red');
            return tool('tvd_read_data', 'research-data');
          }
          if (!written) {
            expect(data).toMatchObject({ ok: true, value: { data: { content: null } } });
            return tool('tvd_write_data', 'research-write', {
              expectedRevision: data.value.revision,
              data: finalData,
            });
          }
          if (!green) {
            expect(written).toMatchObject({ ok: true, value: { revision: 1, data: finalData } });
            return tool('tvd_run_validator', 'research-green');
          }
          expect(green).toMatchObject({ ok: true, value: { completed: true, failures: [] } });
          timeline.push('workspace-green');
          return completion(body, solverProse);
        }
        if (
          body.messages.some(
            (message) =>
              message.role === 'user' &&
              String(message.content).includes('You are the **researcher-agent** agent.'),
          )
        ) {
          childCalls++;
          expect(childCalls).toBe(1);
          expect(serialized).toContain(question);
          expect(body.tools?.some((tool) => tool.function.name === 'dispatch_researcher')).not.toBe(
            true,
          );
          return completion(body, rejectedDraft);
        }
        parentCalls++;
        if (parentCalls === 1) {
          expect(serialized).toContain(authorRequest);
          // Original author intake is committed before the first physical call.
          read((db) => {
            const rows = db.prepare('SELECT binding_json FROM closure_pi_bindings').all() as {
              binding_json: string;
            }[];
            const snapshots = rows
              .map((row) => JSON.parse(row.binding_json).authority.revisions['closure.operation'])
              .filter(Boolean)
              .map((value) => JSON.parse(value) as NativeOperationSnapshot);
            const original = snapshots.find((snapshot) => snapshot.rootKind === 'session')!;
            expect(original.planId).toBe('TEST-research-author');
            expect(original.roles['researcher-agent']).toMatchObject({
              modelRef: model,
              enabledByTool: 'dispatch_researcher',
            });
            const researcherRole = original.roles['researcher-agent'] as {
              toolCandidates?: unknown[];
              toolCandidateIndices?: number[];
              toolCandidateRefs?: string[];
            };
            expect(
              (
                researcherRole.toolCandidates ??
                researcherRole.toolCandidateIndices ??
                researcherRole.toolCandidateRefs ??
                []
              ).length,
            ).toBeGreaterThan(0);
          });
          return completion(body, '', {
            id: 'discover-researcher',
            name: 'discover_tools',
            arguments: JSON.stringify({ toolIds: ['dispatch_researcher'] }),
          });
        }
        if (parentCalls === 2) {
          expect(body.tools?.some((tool) => tool.function.name === 'dispatch_researcher')).toBe(
            true,
          );
          timeline.push('author-dispatch');
          return completion(body, '', {
            id: dispatchId,
            name: 'dispatch_researcher',
            arguments: JSON.stringify({ researchQuestion: question }),
          });
        }
        expect(parentCalls).toBe(3);
        const delivery = body.messages.find(
          (message) => message.role === 'tool' && message.tool_call_id === dispatchId,
        );
        expect(delivery).toBeDefined();
        expect(String(delivery!.content)).toContain(report);
        const goal = researchGoal();
        expect(goal).toMatchObject({ completed: true, publication: { status: 'confirmed' } });
        assertFormalReadback(goal);
        for (const privateText of [rejectedDraft, solverProse, ENHANCED_TVD_BOOT_PROTOCOL])
          expect(serialized).not.toContain(privateText);
        for (const requestId of judges) expect(serialized).not.toContain(requestId);
        timeline.push('parent-delivery');
        return completion(body, parentAnswer);
      } catch (cause) {
        physicalFailure = cause;
        throw cause;
      }
    };
    physical.fetch = offlineFetch;
    vi.stubGlobal('fetch', () => {
      throw new Error('unexpected I/O outside the owned physical model transport');
    });
    setExecuteToolFn((toolId, params, context) =>
      handleToolExecute({ toolId, params: params as Record<string, unknown>, ...context }),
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
    parentSessionId = session.id;
    await runtime.streamMessage({
      sessionId: session.id,
      content: authorRequest,
      runPlan: { planId: 'TEST-research-author' },
      abortSignal: new AbortController().signal,
      sendEvent: () => undefined,
    });
    if (physicalFailure) throw physicalFailure;
    const goal = researchGoal();
    // P0 B-04 (nativeEnhancedGoal.ts): manual TVD on researcher-agent enters TVD directly without an initial normal attempt.
    expect(goal).toMatchObject({
      family: 'research',
      completed: true,
      normalAttempts: 0,
      solverAttempts: 1,
      candidate: { data: finalData },
      publication: { status: 'confirmed' },
    });
    expect(goal.rejectedHashes).toHaveLength(0);
    expect(timeline).toEqual([
      'author-dispatch',
      'compile',
      'fidelity',
      'workspace-red',
      'workspace-green',
      'research-published-readback',
      'parent-delivery',
    ]);
    expect(parentCalls).toBe(3);
    expect(childCalls).toBe(0);
    const receipt = assertFormalReadback(goal);
    const bindingRows = read((db) =>
      db.prepare('SELECT conversation_id,request_id,binding_json FROM closure_pi_bindings').all(),
    ) as { conversation_id: string; request_id: string; binding_json: string }[];
    const bindings = bindingRows.map((row) => ({ ...row, value: JSON.parse(row.binding_json) }));
    const child = bindings.find(
      (row) =>
        row.request_id === goal.ref.operation.originalRequestId &&
        row.conversation_id === receipt.conversationId,
    )!;
    const snapshot = JSON.parse(
      child.value.authority.revisions['closure.operation'],
    ) as NativeOperationSnapshot;
    expect(snapshot).toMatchObject({
      rootKind: 'child',
      rootSource: 'research-dispatch',
      rootRole: 'researcher-agent',
      rootAttempt: 1,
      rootInvocationKey: dispatchId,
      parentOperation: {
        role: 'researcher-agent',
        operation: { projectPath: root, sessionId: session.id },
        toolOccurrence: { toolName: 'dispatch_researcher', callId: dispatchId },
      },
    });
    const original = snapshot.parentOperation!.operation;
    const parent = bindings.find(
      (row) =>
        row.request_id === original.originalRequestId &&
        JSON.parse(row.value.authority.revisions['closure.operation'] ?? 'null')?.sessionId ===
          session.id,
    )!;
    expect(child.value.runBudget.budgetRef).toBe(parent.value.runBudget.budgetRef);
    expect(
      readFileSync(path.join(root, WORKSPACE_DIRECTORY_NAME, 'run-budget-plans.json'), 'utf8'),
    ).toContain('TEST-research-author');
    const decisions = read((db) =>
      db
        .prepare(
          "SELECT attempt_id,conversation_id,task_id,status,outcome_json FROM closure_pi_attempts WHERE json_type(outcome_json,'$.nativeDecision') IS NOT NULL",
        )
        .all(),
    ) as {
      attempt_id: string;
      conversation_id: string;
      task_id: string;
      status: string;
      outcome_json: string;
    }[];
    expect(decisions.length).toBeGreaterThan(0);
    expect(
      decisions.map((row) => JSON.parse(row.outcome_json).nativeDecision.requestId).sort(),
    ).toEqual([...judges].sort());
    const publicEntries: PiNativeSessionHistoryEntry[] = [];
    for (const sessionId of [session.id, goal.ref.operation.sessionId]) {
      let cursor: string | undefined;
      do {
        const page = await nativeDialoguePorts.readNativeSessionHistory!({
          projectPath: root,
          sessionId,
          limit: 100,
          ...(cursor ? { cursor } : {}),
        });
        expect(page.status).toBe('ok');
        if (page.status !== 'ok')
          throw new Error('actual public history unavailable', { cause: page });
        publicEntries.push(...page.entries);
        cursor = page.nextCursor;
      } while (cursor);
    }
    expect(publicEntries.some((entry) => entry.entryId === String(receipt.entryId))).toBe(true);
    const publicText = JSON.stringify(publicEntries);
    for (const marker of [
      rejectedDraft,
      solverProse,
      ENHANCED_TVD_BOOT_PROTOCOL,
      'tvd_write_data',
      'nativeDecision',
    ])
      expect(publicText).not.toContain(marker);
    for (const attempt of decisions) {
      const proof = JSON.parse(attempt.outcome_json).nativeDecision;
      expect(attempt.status).toBe('settled');
      expect(attempt.task_id).toBeTruthy();
      expect(proof.budgetRef).toBe(parent.value.runBudget.budgetRef);
      const owner = bindings.find(
        (binding) =>
          binding.conversation_id === attempt.conversation_id &&
          binding.request_id === proof.operation.originalRequestId,
      )!;
      expect(owner).toBeDefined();
      expect(owner.value.runBudget.budgetRef).toBe(parent.value.runBudget.budgetRef);
      const operation = JSON.parse(
        owner.value.authority.revisions['closure.operation'],
      ) as NativeOperationSnapshot;
      expect(
        [operation, ...(operation.parentLineage ?? [])].some(
          (ref) =>
            ref.sessionId === original.sessionId &&
            ref.originalRequestId === original.originalRequestId,
        ),
      ).toBe(true);
      expect(
        read((db) =>
          db.prepare('SELECT conversation_id FROM tasks WHERE id=?').get(Number(attempt.task_id)),
        ),
      ).toEqual({ conversation_id: Number(attempt.conversation_id) });
      expect(publicText).not.toContain(attempt.attempt_id);
      expect(publicText).not.toContain(proof.requestId);
    }
    const parentMessages = runtime.getSession(session.id)!.messages;
    const delivered = parentMessages.find(
      (message) =>
        message.role === 'tool' &&
        message.toolResults?.some((result) => result.toolCallId === dispatchId),
    );
    expect(delivered?.content).toBe(report);
    expect(parentMessages.filter((message) => message.role === 'assistant').at(-1)?.content).toBe(
      parentAnswer,
    );
    for (const marker of [rejectedDraft, solverProse])
      expect(JSON.stringify(parentMessages)).not.toContain(marker);
  } catch (error) {
    failedTest = true;
    failed = error;
    throw error;
  }
}, 360_000);
