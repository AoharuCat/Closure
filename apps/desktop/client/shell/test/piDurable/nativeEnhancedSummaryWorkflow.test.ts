import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  enhancedGenerationConfigSchema,
  WORKSPACE_DIRECTORY_NAME,
} from '@closure/shared-contracts';
import type { ModelConfig, ModelRef, TextGenerationResponse } from '@closure/shared-contracts';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import {
  createWorkflowRuntime,
  installGatewayServices,
  registerBuiltinTools,
  setTaskSlotResolver,
  SHELL_EFFECT_EVIDENCE_ADAPTER,
  type EnhancedRequirementIR,
} from '@closure/desktop-agent';
import { ENHANCED_TVD_BOOT_PROTOCOL } from '../../../../agent/src/runtime/enhancedGeneration/workspace';
const physical = vi.hoisted(() => ({
  config: { keys: [] } as Pick<ModelConfig, 'keys' | 'enhancedGeneration'>,
  generate: undefined as
    | ((
        call: import('@closure/pi-runtime-host/runtime/piDurable/modelsGateway').GatewayDispatchCall,
      ) => Promise<TextGenerationResponse>)
    | undefined,
  decide: undefined as
    | typeof import('@closure/pi-runtime-host/runtime/piDurable/nativeDecisionHttp').dispatchNativeDecisionHttp
    | undefined,
}));
vi.mock('@closure/pi-runtime-host/runtime/piDurable/modelsGateway', async (original) => {
  const actual = await original<typeof import('@closure/pi-runtime-host/runtime/piDurable/modelsGateway')>();
  return {
    ...actual,
    createGatewayModels: (options: Parameters<typeof actual.createGatewayModels>[0]) =>
      actual.createGatewayModels({
        ...options,
        gatewayDispatch: (call) => {
          if (!physical.generate) throw new Error('unexpected physical model IO');
          return physical.generate(call);
        },
      }),
  };
});
vi.mock('@closure/pi-runtime-host/runtime/piDurable/nativeDecisionHttp', async (original) => {
  const actual = await original<typeof import('@closure/pi-runtime-host/runtime/piDurable/nativeDecisionHttp')>();
  return {
    ...actual,
    dispatchNativeDecisionHttp: (...args: Parameters<typeof actual.dispatchNativeDecisionHttp>) => {
      if (!physical.decide) throw new Error('unexpected physical decision IO');
      return physical.decide(...args);
    },
  };
});
// Offline fixture inputs also replace disk config, model selection/task assignment,
// the project watcher and Electron environment. This does not cover configuration
// persistence or the production resolver's complete selection/admission behavior.
// Actual captureNativeOperation still freezes the summary role; the real registry
// and host qualify the held owner, committed producer, authority and binding, then
// routeNativeDocSummary compares the input model with that frozen role.
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => physical.config,
}));
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveModel: (ref: ModelRef) => ({
      ...(ref.keyId === 'default' ? { keyId: 'TEST-summary', modelId: 'TEST-summary-model' } : ref),
      protocol: 'openai-compatible',
      capability: 'text',
      baseUrl: 'https://offline.invalid/v1',
      apiKey: 'TEST-no-account',
    }),
    resolveSummaryModel: () => ({
      keyId: 'TEST-summary',
      modelId: 'TEST-summary-model',
      protocol: 'openai-compatible',
      capability: 'text',
      baseUrl: 'https://offline.invalid/v1',
      apiKey: 'TEST-no-account',
    }),
    resolveEmbeddingModel: () => null,
    resolveRerankModel: () => null,
    handleGenerateText: () => {
      throw new Error('unexpected second physical executor');
    },
    handleGenerateTextStream: () => {
      throw new Error('unexpected second physical executor');
    },
  })),
);
vi.mock('@closure/shell-core/core/watchedProjectRegistry', () => ({
  getSenderWatchedProjectDir: () => undefined,
}));
vi.mock('electron', () => ({
  app: { getPath: () => process.env.APPDATA!, isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn() },
}));
import { __clearGatewayServicesForTest } from '../../../../agent/src/gateway/seam';
import { closeDb as closeAgentDb } from '../../../../agent/src/agent/persistence';
import { evictSession } from '../../../../agent/src/agent/session';
import { _setAuthorProfilePathForTest } from '../../../../agent/src/runtime/workflow';
import { registry } from '../../../../agent/src/tool/registry';
import { setExecuteToolFn } from '../../../../agent/src/tool/remote';
import { closeDb, getDb } from '@closure/storage-engine/db';
import { DOC_SUMMARY_PROMPT } from '@closure/storage-engine/db/docSummary';
import { setDocSummaryNativeRouter } from '@closure/storage-engine/db/docSummaryNativeRoute';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { settingEntryId } from '../../main/db/settingMdIndexer';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { handleToolExecute } from '../../main/ipc/toolExecution';
import { createNativeChapterSourceValidator } from '../../main/runtime/nativeChapterSourceReceipt';
import {
  closeDialogueHostsForProject,
  ensureDialogueHost,
  nativeDialoguePorts,
  prepareOrdinaryAuthorRunPlan,
  routeNativeDocSummaryForProject,
} from '../../main/runtime/piDurable/dialogueHostRegistry';
import type { NativeEnhancedGoalState } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedGoalStore';
import { rmBestEffort } from '../rmBestEffort';
const roots: string[] = [],
  sessions: string[] = [],
  controllers: AbortController[] = [];
let priorTools: ReturnType<typeof registry.all> | undefined;
afterEach(async () => {
  for (const controller of controllers.splice(0)) controller.abort();
  for (const root of roots) await closeDialogueHostsForProject(root);
  for (const session of sessions.splice(0)) evictSession(session);
  setDocSummaryNativeRouter(undefined);
  setExecuteToolFn(undefined);
  setTaskSlotResolver(undefined);
  _setAuthorProfilePathForTest(null);
  __clearGatewayServicesForTest();
  physical.generate = undefined;
  physical.decide = undefined;
  physical.config = { keys: [] };
  registry.__clearForTest();
  for (const tool of priorTools ?? []) registry.register(tool);
  priorTools = undefined;
  closeDb();
  for (const root of roots.splice(0)) {
    closeAgentDb(root);
    revokePath(root);
    rmBestEffort(root);
  }
});
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const model = { keyId: 'TEST-summary', modelId: 'TEST-summary-model' };
const summary = '港口城的写作参考说明潮汐钟如何指引船队，以及守钟人维护航路的职责。';
const summarySystem = `\n<section name="instructions">\n<instructions>\n${DOC_SUMMARY_PROMPT}\n</instructions>\n</section>`;

describe('actual setting-summary host workflow', () => {
  it('publishes a generated summary then reuses cached summary without writing setting-summary enhanced goals', async () => {
    const project = mkdtempSync(path.join(tmpdir(), 'native-summary-workflow-'));
    roots.push(project);
    allowPath(project);
    const document = createEmptyProjectDocument('Offline summary workflow', 'novel');
    saveProject(project, document);
    const projectId = ensureProject({
      name: document.meta.name,
      type: 'novel',
      localFingerprint: project,
      path: project,
    }).projectId;
    document.meta.project_id = projectId;
    saveProject(project, document);
    mkdirSync(path.join(project, 'settings'));
    const file = path.join(project, 'settings/harbor.md');
    writeFileSync(
      file,
      '---\nid: harbor\ntype: location\n---\n# Harbor\n\nOriginal harbor notes.\n',
    );
    const workspace = path.join(project, WORKSPACE_DIRECTORY_NAME);
    mkdirSync(workspace, { recursive: true });
    const profile = path.join(workspace, 'author.md');
    writeFileSync(profile, 'Offline test author.\n');
    _setAuthorProfilePathForTest(profile);
    physical.config = {
      keys: [
        {
          id: model.keyId,
          name: 'Offline summary',
          protocol: 'openai-compatible',
          baseUrl: 'https://offline.invalid/v1',
          apiKey: 'TEST-no-account',
          models: [
            { id: model.modelId, alias: 'Offline summary', capability: 'text', enabled: true },
          ],
        },
        {
          id: 'TEST-summary-judge',
          name: 'Offline decision',
          protocol: 'openai-compatible',
          apiKey: 'TEST-no-account',
          decision: {
            backend: 'google-decisions',
            endpoint: 'https://generativelanguage.googleapis.com/v1beta/decisions',
          },
          models: [
            {
              id: 'gemini-decision-1',
              alias: 'Offline judge',
              capability: 'decision',
              enabled: true,
            },
          ],
        },
      ],
      enhancedGeneration: enhancedGenerationConfigSchema.parse({
        manualEnabled: true,
        executionMode: 'tvd',
        evaluator: { keyId: 'TEST-summary-judge', modelId: 'gemini-decision-1' },
      }),
    };

    priorTools = registry.all();
    registry.__clearForTest();
    registerBuiltinTools();
    setTaskSlotResolver(() => model);
    installGatewayServices({
      gatewayMode: 'compat',
      durableMode: 'off',
      applicationEvidenceAdapters: [SHELL_EFFECT_EVIDENCE_ADAPTER],
    });
    // Exactly the Main installation; neither the constructor nor router is doubled.
    setDocSummaryNativeRouter(routeNativeDocSummaryForProject);
    const host = await ensureDialogueHost(project);
    const runtime = createWorkflowRuntime({
      nativeDialogue: {
        ...nativeDialoguePorts,
        createNativeChapterSourceValidator: (input) =>
          createNativeChapterSourceValidator({
            ...input,
            readOriginalSourceRevisions: host.ports.readNativeOperationSourceRevisions!,
            readReceipts: host.ports.readNativeOperationSourceReceipts!,
          }),
      },
      generate: async () => {
        throw new Error('unexpected parallel model executor');
      },
    });
    const session = runtime.createSession({
      agentName: 'summary-author',
      projectPath: project,
      mode: 'discussion',
    });
    sessions.push(session.id);
    const abort = new AbortController();
    controllers.push(abort);
    const db = getDb(),
      entryId = settingEntryId(projectId, 'harbor');
    // Observe real SQL writes. Source-proof updates do not count as summary publication.
    db.exec(`DROP TRIGGER IF EXISTS test_summary_insert;
      DROP TRIGGER IF EXISTS test_summary_update;
      DROP TABLE IF EXISTS test_summary_writes;
      CREATE TABLE test_summary_writes(entry_id TEXT,summary TEXT);
      CREATE TRIGGER test_summary_insert AFTER INSERT ON closure_entry WHEN NEW.source_kind='setting_md'
      BEGIN INSERT INTO test_summary_writes VALUES(NEW.entry_id,NEW.summary_text); END;
      CREATE TRIGGER test_summary_update AFTER UPDATE OF summary_text ON closure_entry WHEN NEW.source_kind='setting_md'
      BEGIN INSERT INTO test_summary_writes VALUES(NEW.entry_id,NEW.summary_text); END;`);
    const readIndex = () =>
      db
        .prepare(
          'SELECT body_text,summary_text,summary_source,summary_hash,source_proof_json,content_hash FROM closure_entry WHERE entry_id=?',
        )
        .get(entryId) as
        | {
            body_text: string;
            summary_text: string;
            summary_source: string;
            summary_hash: string;
            source_proof_json: string;
            content_hash: string | null;
          }
        | undefined;
    const readGoals = () => {
      const native = new Database(path.join(workspace, 'runtime/pi-durable.sqlite'), {
        readonly: true,
      });
      try {
        return (
          native
            .prepare('SELECT state_json FROM closure_pi_enhanced_goals ORDER BY rowid')
            .all() as { state_json: string }[]
        ).map((row) => JSON.parse(row.state_json) as NativeEnhancedGoalState);
      } finally {
        native.close();
      }
    };
    let parentCalls = 0,
      summaryCalls = 0,
      finalJudgments = 0,
      readinessJudgments = 0;
    let compiledParentIr: EnhancedRequirementIR | undefined;
    let asked = false,
      finished = false,
      failure: unknown;
    const writes: Awaited<ReturnType<typeof handleToolExecute>>[] = [];
    const liveReferences: NonNullable<
      Parameters<typeof handleToolExecute>[0]['nativeTurnReference']
    >[] = [];
    const outputs = [
      {
        settingId: 'harbor',
        actions: [
          {
            op: 'replace_span',
            anchor: { quote: 'Original harbor notes.' },
            replacement: '潮汐钟指引 Harbor 船队。守钟人维护航路，记录每日潮汐。',
          },
        ],
      },
      { settingId: 'harbor', actions: [{ op: 'update_meta', tags: ['navigation'] }] },
    ];
    physical.generate = async (call) => {
      const request = call.payload.request;
      const system = request.messages
        .filter((message) => message.role === 'system')
        .map((message) => message.content)
        .join('\n');
      if (system === summarySystem) {
        summaryCalls++;
        expect(summaryCalls).toBe(1);
        expect(request.tools ?? []).toEqual([]);
        expect(request.messages).toEqual([
          { role: 'system', content: summarySystem },
          {
            role: 'user',
            content: '# Harbor\n\n潮汐钟指引 Harbor 船队。守钟人维护航路，记录每日潮汐。\n',
          },
        ]);
        expect(readIndex()).toBeUndefined();
        return {
          model: model.modelId,
          text: summary,
          finishReason: 'stop',
          usage: { promptTokens: 8, completionTokens: 6, totalTokens: 14 },
        };
      }
      if (system.includes('Compile the requested source-bound requirement IR.')) {
        const userText = String(
          request.messages.filter((message) => message.role === 'user').at(-1)?.content ?? '{}',
        );
        const input = JSON.parse(userText) as {
          sources: Array<{
            id: string;
            revision: string;
            hash: string;
            text: string;
            kind: string;
          }>;
          fields: EnhancedRequirementIR['fields'];
          materials: EnhancedRequirementIR['materials'];
        };
        const reqSource = input.sources.find((item) => item.kind === 'requirements')!;
        const identities = input.sources.map(({ id, revision, hash: h }) => ({
          id,
          revision,
          hash: h,
        }));
        const anchors = [
          {
            ...identities.find((item) => item.id === reqSource.id)!,
            locator: `utf16:0:${reqSource.text.length}`,
          },
        ];
        compiledParentIr = {
          version: 'closure-requirements/1',
          revision: 'TEST-summary-parent-ir-v1',
          sources: identities,
          fields: input.fields,
          materials: input.materials,
          requirements: [{ id: 'harbor-summary-update', interpretation: 'semantic', anchors }],
          assertions: [
            {
              id: 'content-string',
              requirementIds: ['harbor-summary-update'],
              anchors,
              predicate: { kind: 'type', path: ['content'], type: 'string' },
            },
          ],
          expression: { op: 'assertion', id: 'content-string' },
        };
        return {
          model: model.modelId,
          text: JSON.stringify(compiledParentIr),
          finishReason: 'stop',
          usage: { promptTokens: 4, completionTokens: 2, totalTokens: 6 },
        };
      }
      if (system.includes(ENHANCED_TVD_BOOT_PROTOCOL)) {
        const toolResult = (id: string) => {
          const msg = request.messages.find(
            (item) => item.role === 'tool' && item.toolCallId === id,
          );
          return msg ? JSON.parse(String(msg.content)) : undefined;
        };
        const askDone = request.messages.some(
          (item) => item.role === 'tool' && item.toolCallId === 'ask-summary-scope',
        );
        const discoverDone = request.messages.some(
          (item) => item.role === 'tool' && item.toolCallId === 'discover-setting-md-update',
        );
        const upd1Done = request.messages.some(
          (item) => item.role === 'tool' && item.toolCallId === 'update-harbor-1',
        );
        const upd2Done = request.messages.some(
          (item) => item.role === 'tool' && item.toolCallId === 'update-harbor-2',
        );
        const data = toolResult('summary-tvd-data');
        const written = toolResult('summary-tvd-write');
        const validated = toolResult('summary-tvd-validate');
        let toolCall: { id: string; name: string; arguments: string } | undefined;
        if (!askDone) {
          parentCalls++;
          toolCall = {
            id: 'ask-summary-scope',
            name: 'workbench_request_execution',
            arguments: JSON.stringify({
              id: 'summary-scope',
              text: 'Update only Harbor and its derived summary?',
              expectedRevision: 0,
              scope: {
                taskId: 'model-placeholder',
                goal: 'Update Harbor and its derived summary',
                targets: [{ domain: 'setting', id: 'harbor' }],
                toolIds: ['setting_md_update'],
                termination: { kind: 'task', taskId: 'model-placeholder' },
              },
            }),
          };
        } else if (!discoverDone) {
          parentCalls++;
          toolCall = {
            id: 'discover-setting-md-update',
            name: 'discover_tools',
            arguments: JSON.stringify({ toolIds: ['setting_md_update'] }),
          };
        } else if (!upd1Done) {
          parentCalls++;
          toolCall = {
            id: 'update-harbor-1',
            name: 'setting_md_update',
            arguments: JSON.stringify(outputs[0]),
          };
        } else if (!upd2Done) {
          parentCalls++;
          toolCall = {
            id: 'update-harbor-2',
            name: 'setting_md_update',
            arguments: JSON.stringify(outputs[1]),
          };
        } else if (!data) {
          toolCall = { id: 'summary-tvd-data', name: 'tvd_read_data', arguments: '{}' };
        } else if (!written) {
          toolCall = {
            id: 'summary-tvd-write',
            name: 'tvd_write_data',
            arguments: JSON.stringify({
              expectedRevision: data.value.revision,
              data: { content: 'Harbor and its summary were saved.' },
            }),
          };
        } else if (!validated) {
          toolCall = { id: 'summary-tvd-validate', name: 'tvd_run_validator', arguments: '{}' };
        } else {
          parentCalls++;
        }
        return {
          model: model.modelId,
          text: toolCall ? '' : 'Harbor and its summary were saved.',
          finishReason: toolCall ? 'tool_use' : 'stop',
          ...(toolCall ? { toolCalls: [toolCall] } : {}),
          usage: { promptTokens: 4, completionTokens: 2, totalTokens: 6 },
        };
      }
      parentCalls++;
      const toolCall =
        parentCalls === 1
          ? {
              id: 'ask-summary-scope',
              name: 'workbench_request_execution',
              arguments: JSON.stringify({
                id: 'summary-scope',
                text: 'Update only Harbor and its derived summary?',
                expectedRevision: 0,
                scope: {
                  taskId: 'model-placeholder',
                  goal: 'Update Harbor and its derived summary',
                  targets: [{ domain: 'setting', id: 'harbor' }],
                  toolIds: ['setting_md_update'],
                  termination: { kind: 'task', taskId: 'model-placeholder' },
                },
              }),
            }
          : parentCalls === 2
            ? {
                id: 'discover-setting-md-update',
                name: 'discover_tools',
                arguments: JSON.stringify({ toolIds: ['setting_md_update'] }),
              }
            : parentCalls <= 4
              ? {
                  id: `update-harbor-${parentCalls - 2}`,
                  name: 'setting_md_update',
                  arguments: JSON.stringify(outputs[parentCalls - 3]),
                }
              : undefined;
      expect(parentCalls).toBeLessThanOrEqual(5);
      return {
        model: model.modelId,
        text: toolCall ? '' : 'Harbor and its summary were saved.',
        finishReason: toolCall ? 'tool_use' : 'stop',
        ...(toolCall ? { toolCalls: [toolCall] } : {}),
        usage: { promptTokens: 4, completionTokens: 2, totalTokens: 6 },
      };
    };
    physical.decide = async (prepared, signal, _limits, onDispatch) => {
      signal.throwIfAborted();
      onDispatch();
      expect(prepared.url).toBe('https://generativelanguage.googleapis.com/v1beta/decisions');
      const request = prepared.request;
      const payload = JSON.parse(
        request.input
          .filter((part) => part.type === 'text')
          .map((part) => part.text)
          .join('\n'),
      );
      if (request.requestId.startsWith('fidelity-')) {
        return {
          status: 200,
          body: {
            answers: Object.fromEntries(
              request.questions.map((q) => [
                q.id,
                {
                  type: 'choice',
                  choice: 'faithful',
                  probabilities: Object.fromEntries(
                    (q.type === 'choice' ? q.choices : ['faithful']).map((c: string) => [
                      c,
                      c === 'faithful' ? 1 : 0,
                    ]),
                  ),
                },
              ]),
            ),
            usage: { total_input_tokens: 5, total_output_tokens: 0 },
          },
        };
      }
      expect(request.questions).toMatchObject([
        { id: 'goal', type: 'choice', choices: ['completed', 'not-completed'] },
      ]);
      if (
        payload.candidate &&
        'content' in payload.candidate &&
        !('summary' in payload.candidate)
      ) {
        return {
          status: 200,
          body: {
            answers: {
              goal: {
                type: 'choice',
                choice: 'completed',
                probabilities: { completed: 1, 'not-completed': 0 },
              },
            },
            usage: { total_input_tokens: 5, total_output_tokens: 0 },
          },
        };
      }
      expect(payload.candidate).toEqual({ summary });
      expect(JSON.stringify(payload.originalSources)).toContain('潮汐钟');
      expect(JSON.stringify(payload.originalSources)).toContain(DOC_SUMMARY_PROMPT);
      if (request.requestId.startsWith('released-goal-')) {
        finalJudgments++;
        expect(payload.nativeEffects).toMatchObject({
          readbackConfirmed: true,
          receipt: { kind: 'doc-summary-index', version: 1, summary },
        });
        const row = readIndex()!;
        expect(row).toMatchObject({
          summary_text: summary,
          summary_source: 'generated',
          summary_hash: hash(row.body_text),
        });
        expect(row.source_proof_json).toBeTruthy();
        const saved = readGoals()
          .filter((goal) => goal.family === 'setting-summary')
          .at(-1)!;
        expect(saved).toMatchObject({
          family: 'setting-summary',
          completed: false,
          candidate: { data: { summary } },
          publication: { status: 'confirmed', receipt: payload.nativeEffects.receipt },
        });
        expect(db.prepare('SELECT count(*) AS n FROM test_summary_writes').get()).toEqual({
          n: finalJudgments,
        });
      } else {
        expect(request.requestId).toMatch(/^original-/);
        readinessJudgments++;
        expect(
          readGoals()
            .filter((goal) => goal.family === 'setting-summary')
            .at(-1),
        ).toMatchObject({ completed: false, publication: { status: 'pending' } });
      }
      return {
        status: 200,
        body: {
          answers: {
            goal: {
              type: 'choice',
              choice: 'completed',
              probabilities: { completed: 1, 'not-completed': 0 },
            },
          },
          usage: { total_input_tokens: 5, total_output_tokens: 0 },
        },
      };
    };
    setExecuteToolFn(async (id, params, context) => {
      if (id === 'setting_md_update') {
        expect(context.nativeTurnReference).toMatchObject({
          sessionId: session.id,
          toolOccurrence: { kind: 'live-tool', toolName: id, callIndex: 0 },
        });
        const ref = context.nativeTurnReference!;
        expect(ref.originalRequestId).not.toBe('model-placeholder');
        expect(ref.runPlan?.planId).toBeTruthy();
        liveReferences.push(ref);
      }
      const result = await handleToolExecute({
        toolId: id,
        params: params as Record<string, unknown>,
        ...context,
      });
      if (id === 'workbench_request_execution') asked = true;
      if (id === 'setting_md_update') writes.push(result);
      return result;
    });
    const run = runtime.streamMessage({
      sessionId: session.id,
      content:
        'Ask permission, replace the Harbor notes with the specified tide-clock account, then tag navigation. Generate and verify its derived summary.',
      runPlan: prepareOrdinaryAuthorRunPlan(project),
      abortSignal: abort.signal,
      sendEvent: () => undefined,
    });
    void run.then(
      () => {
        finished = true;
      },
      (error) => {
        failure = error;
        finished = true;
      },
    );
    await vi.waitFor(
      () => {
        if (finished && !asked)
          throw failure ?? new Error('native execution question was not produced');
        expect(asked).toBe(true);
      },
      { timeout: 30_000 },
    );
    const authority = await host.ports.readNativeWorkbench!({
      projectPath: project,
      sessionId: session.id,
    });
    expect(authority?.question?.proposedScope).toMatchObject({
      targets: [{ domain: 'setting', id: 'harbor' }],
      toolIds: ['setting_md_update'],
    });
    await host.ports.answerNativeWorkbenchExecution!({
      projectPath: project,
      sessionId: session.id,
      id: 'actual-fixture-author-answer',
      questionId: 'summary-scope',
      allow: true,
      text: 'Apply exactly these Harbor edits and its derived summary.',
      scope: authority!.question!.proposedScope,
      expectedRevision: authority!.revision,
    });
    await runtime.refreshWorkbenchAuthority(session.id);
    runtime.resolveQuestion(session.id, 'workbench-execution:summary-scope', {
      kind: 'candidate',
      index: 0,
      text: 'Apply exactly these Harbor edits.',
    });
    await run;
    expect(failure).toBeUndefined();
    expect(writes).toHaveLength(2);
    for (const result of writes)
      expect(result).toMatchObject({ metadata: { ok: true, applied: true, indexed: true } });
    expect(summaryCalls).toBe(1);
    expect(parentCalls).toBe(5);
    expect(readinessJudgments).toBe(0);
    expect(finalJudgments).toBe(0);
    expect(liveReferences[0].originalRequestId).toBe(liveReferences[1].originalRequestId);
    expect(liveReferences[0].toolOccurrence).not.toEqual(liveReferences[1].toolOccurrence);
    const goals = readGoals().filter((goal) => goal.family === 'setting-summary');
    expect(goals).toHaveLength(0);
    const native = new Database(path.join(workspace, 'runtime/pi-durable.sqlite'), {
      readonly: true,
    });
    try {
      const captures = native
        .prepare('SELECT capture_json FROM closure_pi_enhanced_summary_inputs ORDER BY rowid')
        .all() as { capture_json: string }[];
      expect(captures).toHaveLength(0);
    } finally {
      native.close();
    }
    expect(db.prepare('SELECT * FROM test_summary_writes').all()).toEqual([
      { entry_id: entryId, summary },
    ]);
    expect(readIndex()).toMatchObject({ summary_text: summary, summary_source: 'generated' });
    expect(
      db.prepare("SELECT entry_id FROM entry_fts WHERE entry_fts MATCH 'Harbor'").all(),
    ).toEqual([{ entry_id: entryId }]);
    expect(readFileSync(file, 'utf8')).toContain('navigation');
    expect(readFileSync(file, 'utf8')).not.toContain(summary);
    // No numeric provider is installed: this is the real pending-vector/FTS path.
    expect(readIndex()!.content_hash).toBeNull();
  }, 120_000);
});
