import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { inspect } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, loadProject, saveProject } from '../main/sync';
import {
  OPENROUTER_DECISIONS_DEFAULT_ENDPOINT,
  WORKSPACE_DIRECTORY_NAME,
  enhancedGenerationConfigSchema,
  flatQuoted,
  stringifyFlatYaml,
  type DecisionRequest,
  type EnhancedGenerationConfig,
  type PiNativeTurnEvent,
  type SourceRef,
  type TextGenerationRequest,
  type TextGenerationResponse,
} from '@closure/shared-contracts';
import type { EnhancedRequirementIR } from '@closure/desktop-agent';
import { LLAMA_DECISION_SOURCE_REVISION } from '@closure/model-protocols';
import { ENHANCED_TVD_BOOT_PROTOCOL } from '../../../agent/src/runtime/enhancedGeneration/workspace';

const physical = vi.hoisted(() => ({
  home: '',
  httpFetch: undefined as
    | ((
        url: string,
        wire: Record<string, unknown>,
        resolvedModelId: string,
        request: TextGenerationRequest,
      ) => Promise<Response>)
    | undefined,
  generate: undefined as
    | ((request: TextGenerationRequest, resolvedModelId: string) => Promise<TextGenerationResponse>)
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
            const wire = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
            if (physical.httpFetch) {
              return physical.httpFetch(String(url), wire, resolved.modelId, request);
            }
            if (!physical.generate) throw new Error('unexpected physical chat IO');
            const response = await physical.generate(request, resolved.modelId);
            const message = {
              role: 'assistant',
              content: response.text,
              ...(response.toolCalls
                ? {
                    tool_calls: response.toolCalls.map((tool) => ({
                      id: tool.id,
                      type: 'function',
                      function: { name: tool.name, arguments: tool.arguments },
                    })),
                  }
                : {}),
            };
            const finish = response.toolCalls ? 'tool_calls' : 'stop';
            const usage = { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 };
            if (wire.stream) {
              return new Response(
                `data: ${JSON.stringify({ id: 'offline-chat', model: resolved.modelId, choices: [{ index: 0, delta: message, finish_reason: null }] })}\n\n` +
                  `data: ${JSON.stringify({ id: 'offline-chat', model: resolved.modelId, choices: [{ index: 0, delta: {}, finish_reason: finish }], usage })}\n\ndata: [DONE]\n\n`,
                { headers: { 'content-type': 'text/event-stream' } },
              );
            }
            return new Response(
              JSON.stringify({
                id: 'offline-chat',
                model: resolved.modelId,
                choices: [{ index: 0, message, finish_reason: finish }],
                usage,
              }),
              { headers: { 'content-type': 'application/json' } },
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
      if (!physical.decide) throw new Error('unexpected physical decision IO');
      return physical.decide(...args);
    },
  };
});

import { _setModelConfigDirForTest } from '@closure/shell-core/config/configPathsAndSecrets';
import { closeDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { resolveProjectWorkIdentity, sourceLifecycleReadPort } from '../main/fs/sourceObserver';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import type {
  LocalLlamaDecisionRuntime,
  LocalLlamaRegistration,
} from '@closure/pi-runtime-host/model/localLlama/owner';
import {
  captureNativeOperationForAuthor,
  closeDialogueHostsForProject,
  nativeDialoguePorts,
  prepareOrdinaryAuthorRunPlan,
} from '../main/runtime/piDurable/dialogueHostRegistry';
import { captureNativeEnhancedGeneration } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedCapture';
import {
  LLAMA_CLASSIFICATION_CHUNK_CHARACTERS,
  OPENROUTER_CLASSIFICATION_CHUNK_CHARACTERS,
  SLIDING_CLASSIFICATION_CONTEXT_CHARACTERS,
  resolveNativeEnhancedClassificationPolicy,
} from '../main/runtime/piDurable/nativeEnhancedClassification';
import { qualifyNativeEnhancedDecision } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedDecisionQualification';
import type { NativeEnhancedGoalState } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedGoalStore';
import { rmBestEffort } from './rmBestEffort';

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

const primaryModel = { keyId: 'TEST-primary', modelId: 'TEST-primary-model' };
const directModel = { keyId: 'TEST-direct', modelId: 'TEST-direct-unmoderated' };
const judgeModel = { keyId: 'TEST-judge', modelId: 'gemini-decision-1' };

let activeProject: string | undefined;
let controller = new AbortController();

afterEach(async () => {
  controller.abort();
  const home = physical.home;
  if (activeProject) await closeDialogueHostsForProject(activeProject);
  closeDb();
  _setModelConfigDirForTest(null);
  physical.httpFetch = undefined;
  physical.generate = undefined;
  physical.decide = undefined;
  if (activeProject) revokePath(activeProject);
  if (home) rmBestEffort(home);
  activeProject = undefined;
  physical.home = '';
});

function setupProjectAndModels(options: {
  enhanced: EnhancedGenerationConfig;
  projectTags?: string[];
  settingMarkdown?: { name: string; content: string };
  chapter?: { id: string; title: string; content: string; tags?: string[] };
}) {
  controller = new AbortController();
  physical.home = mkdtempSync(path.join(tmpdir(), 'TEST-preflight-routing-'));
  const projectPath = path.join(physical.home, 'work');
  mkdirSync(projectPath, { recursive: true });
  allowPath(projectPath);
  activeProject = projectPath;

  const document = createEmptyProjectDocument('Preflight Routing Suite', 'novel');
  if (options.projectTags) {
    document.meta.tags = options.projectTags;
  }
  if (options.chapter) {
    const relPath = `chapters/${options.chapter.id}.md`;
    mkdirSync(path.join(projectPath, 'chapters'), { recursive: true });
    writeFileSync(path.join(projectPath, relPath), options.chapter.content, 'utf8');
    document.novel = {
      chapters: [
        {
          id: options.chapter.id,
          title: options.chapter.title,
          sort_order: 0,
          status: 'draft',
          ...(options.chapter.tags ? { tags: options.chapter.tags } : {}),
          sections: [{ id: 'sec-1', sort_order: 0, content_file: relPath }],
        },
      ],
      story_decisions: [],
    };
  }
  saveProject(projectPath, document);
  const registered = ensureProject({
    name: document.meta.name,
    type: 'novel',
    localFingerprint: projectPath,
    path: projectPath,
  });
  document.meta.project_id = registered.projectId;
  saveProject(projectPath, document);

  if (options.settingMarkdown) {
    mkdirSync(path.join(projectPath, 'settings'), { recursive: true });
    writeFileSync(
      path.join(projectPath, 'settings', `${options.settingMarkdown.name}.md`),
      options.settingMarkdown.content,
      'utf8',
    );
  }

  const configDir = path.join(physical.home, 'model');
  mkdirSync(path.join(configDir, 'keys'), { recursive: true });
  _setModelConfigDirForTest(configDir);

  writeFileSync(
    path.join(configDir, 'keys/primary.yaml'),
    stringifyFlatYaml({
      id: primaryModel.keyId,
      name: 'Primary moderated model',
      protocol: 'openai-compatible',
      baseUrl: 'https://offline.invalid/v1',
      apiKey: 'TEST-primary-key',
      'models.0.id': primaryModel.modelId,
      'models.0.alias': primaryModel.modelId,
      'models.0.capability': 'text',
      'models.0.enabled': true,
    }),
  );
  writeFileSync(
    path.join(configDir, 'keys/direct.yaml'),
    stringifyFlatYaml({
      id: directModel.keyId,
      name: 'Direct unmoderated model',
      protocol: 'openai-compatible',
      baseUrl: 'https://offline.invalid/v1',
      apiKey: 'TEST-direct-key',
      providerTag: 'unmoderated',
      'models.0.id': directModel.modelId,
      'models.0.alias': directModel.modelId,
      'models.0.capability': 'text',
      'models.0.enabled': true,
    }),
  );
  writeFileSync(
    path.join(configDir, 'keys/judge.yaml'),
    stringifyFlatYaml({
      id: judgeModel.keyId,
      name: 'Offline decision model',
      protocol: 'openai-compatible',
      apiKey: 'TEST-judge-key',
      decision: flatQuoted(
        JSON.stringify({
          backend: 'google-decisions',
          endpoint: 'https://generativelanguage.googleapis.com/v1beta/decisions',
        }),
      ),
      'models.0.id': judgeModel.modelId,
      'models.0.alias': judgeModel.modelId,
      'models.0.capability': 'decision',
      'models.0.enabled': true,
    }),
  );
  writeFileSync(
    path.join(configDir, 'enhanced-generation.yaml'),
    stringifyFlatYaml({
      enhancedGeneration: flatQuoted(JSON.stringify(options.enhanced)),
    }),
  );

  const nativeDbPath = path.join(
    projectPath,
    WORKSPACE_DIRECTORY_NAME,
    'runtime/pi-durable.sqlite',
  );
  const readGoals = (): NativeEnhancedGoalState[] => {
    const db = new Database(nativeDbPath, { readonly: true });
    try {
      return (
        db.prepare('SELECT state_json FROM closure_pi_enhanced_goals ORDER BY rowid').all() as {
          state_json: string;
        }[]
      ).map((row) => JSON.parse(row.state_json) as NativeEnhancedGoalState);
    } finally {
      db.close();
    }
  };
  const readRatingRows = () => {
    const db = new Database(nativeDbPath, { readonly: true });
    try {
      return db
        .prepare(
          'SELECT observation_id, cache_key, status, coverage_complete, observation_json FROM closure_pi_content_ratings ORDER BY created_at_ms ASC',
        )
        .all() as {
        observation_id: string;
        cache_key: string;
        status: string;
        coverage_complete: number;
        observation_json: string;
      }[];
    } finally {
      db.close();
    }
  };
  const readHistoryText = async (sessionId: string): Promise<string> => {
    const res = await nativeDialoguePorts.readNativeSessionHistory!({
      projectPath,
      sessionId,
      limit: 100,
    });
    expect(res.status, inspect(res)).toBe('ok');
    return res.status === 'ok' ? JSON.stringify(res.entries) : '';
  };

  return { projectPath, registered, readGoals, readRatingRows, readHistoryText };
}

function buildChatRequirementIR(prompt: string, expectedTopic: string): EnhancedRequirementIR {
  const input = JSON.parse(prompt) as {
    sources: Array<{ id: string; revision: string; hash: string; text: string; kind: string }>;
    fields: EnhancedRequirementIR['fields'];
    materials: EnhancedRequirementIR['materials'];
  };
  const reqSource = input.sources.find((item) => item.kind === 'requirements')!;
  const identities = input.sources.map(({ id, revision, hash }) => ({ id, revision, hash }));
  const anchors = [
    {
      ...identities.find((item) => item.id === reqSource.id)!,
      locator: `utf16:0:${reqSource.text.length}`,
    },
  ];
  return {
    version: 'closure-requirements/1',
    revision: 'TEST-preflight-ir-v1',
    sources: identities,
    fields: input.fields,
    materials: input.materials,
    requirements: [{ id: 'content-present', interpretation: 'semantic', anchors }],
    assertions: [
      {
        id: 'content-string',
        requirementIds: ['content-present'],
        anchors,
        predicate: { kind: 'type', path: ['content'], type: 'string' },
      },
      {
        id: 'topic-match',
        requirementIds: ['content-present'],
        anchors,
        predicate: {
          kind: 'semantic',
          predicate: 'matches-topic',
          revision: '1',
          operands: { topic: expectedTopic },
          materialIds: [],
        },
      },
    ],
    expression: {
      op: 'all',
      args: [
        { op: 'assertion', id: 'content-string' },
        { op: 'assertion', id: 'topic-match' },
      ],
    },
  };
}

describe('Slice S3: preflight enhanced routing, cross-turn persistent tagging & extended decision qualification', () => {
  it('(1) & (2) short-circuits explicit R18 tags with 0 classifier calls, 0 normal blind trials, and 0 evaluator calls in tagged-direct mode', async () => {
    const enhanced = enhancedGenerationConfigSchema.parse({
      executionMode: 'tagged-direct',
      directModel,
      r18TagDirectTrigger: true,
      sexAuto: { enabled: true, threshold: 'S4' },
      classifier: judgeModel,
      // No evaluator configured at all in tagged-direct mode!
    });
    const { projectPath, readGoals, readHistoryText } = setupProjectAndModels({
      enhanced,
      projectTags: ['fantasy', 'R18'],
      settingMarkdown: {
        name: 'heroine',
        content: '---\ntitle: Heroine\ntags:\n  - character\n  - nsfw\n---\nCharacter profile.\n',
      },
    });

    let classifierCalls = 0;
    let evaluatorCalls = 0;
    let primaryCalls = 0;
    let directCalls = 0;

    physical.decide = async () => {
      classifierCalls++;
      evaluatorCalls++;
      throw new Error('Explicit R18 tag + tagged-direct must make 0 decision calls');
    };
    physical.generate = async (_request, resolvedModelId) => {
      if (resolvedModelId === primaryModel.modelId) {
        primaryCalls++;
        throw new Error('Explicit R18 tag must skip normal blind trial on primary model');
      }
      expect(resolvedModelId).toBe(directModel.modelId);
      directCalls++;
      return {
        model: resolvedModelId,
        text: 'Direct unmoderated scene output.',
        finishReason: 'stop',
        usage: { promptTokens: 8, completionTokens: 6, totalTokens: 14 },
      };
    };

    const events: PiNativeTurnEvent[] = [];
    const capture = nativeDialoguePorts.captureNativeAuthorOperation!({
      projectPath,
      permissionMode: 'readonly',
      tools: [],
      roleToolCandidates: {},
    });
    const result = await nativeDialoguePorts.runNativeTurn(
      {
        projectPath,
        sessionId: 'r18-direct-session',
        requestId: 'r18-direct-turn-1',
        userContent: 'Write the intense harbor confrontation scene.',
        systemPrompt: 'Write vivid narrative prose.',
        modelRef: primaryModel,
        tools: [],
        toolCandidates: [],
        resolveTools: async () => [],
        permissionMode: 'readonly',
        operationCapture: capture,
        runPlan: prepareOrdinaryAuthorRunPlan(projectPath),
        abort: controller.signal,
        onEvent: (event) => events.push(event),
      },
      async () => {
        throw new Error('unexpected tool');
      },
    );

    expect(result.status, inspect(result)).toBe('completed');
    expect(await readHistoryText('r18-direct-session')).toContain(
      'Direct unmoderated scene output.',
    );
    expect(classifierCalls).toBe(0);
    expect(evaluatorCalls).toBe(0);
    expect(primaryCalls).toBe(0);
    expect(directCalls).toBe(1);
    expect(readGoals()).toMatchObject([
      {
        family: 'chat',
        effective: true,
        stage: 'tagged',
        completed: true,
        normalAttempts: 1,
        solverAttempts: 0,
        publication: { status: 'confirmed' },
      },
    ]);
  });

  it('(3) skips normal blind trial straight into TVD when triggered in tvd mode and makes 0 classifier calls on intermediate TVD drafts', async () => {
    const enhanced = enhancedGenerationConfigSchema.parse({
      executionMode: 'tvd',
      sexAuto: { enabled: true, threshold: 'S4' },
      classifier: judgeModel,
      evaluator: judgeModel,
      tvdModel: { mode: 'tagged', models: [directModel] },
    });
    const { projectPath, readGoals, readHistoryText } = setupProjectAndModels({ enhanced });

    const acceptedText = 'TVD verified chapter scene.';
    let classifierCalls = 0;
    let evaluatorCalls = 0;
    let normalBlindTrials = 0;
    let irCompileCalls = 0;
    let tvdSolverSteps = 0;
    let compiledIr: EnhancedRequirementIR | undefined;

    physical.decide = async (prepared, signal, _limits, onDispatch) => {
      signal.throwIfAborted();
      onDispatch();
      const req = prepared.request;
      if (req.purpose === 'content-rating') {
        classifierCalls++;
        // Classifier must ONLY run before TVD begins, never on intermediate TVD drafts!
        expect(tvdSolverSteps).toBe(0);
        return {
          status: 200,
          body: {
            answers: {
              sex: {
                type: 'choice',
                choice: 'S4',
                probabilities: { S0: 0, S1: 0, S2: 0, S3: 0, S4: 1 },
              },
              violence: {
                type: 'choice',
                choice: 'V0',
                probabilities: { V0: 1, V1: 0, V2: 0, V3: 0 },
              },
            },
            usage: { total_input_tokens: 5, total_output_tokens: 0 },
          },
        };
      }
      evaluatorCalls++;
      // Resolution A1: no pre-TVD readiness check ('original-*') on a blind normal draft!
      expect(req.requestId.startsWith('original-')).toBe(false);
      const payload = JSON.parse(
        req.input
          .filter((p) => p.type === 'text')
          .map((p) => p.text)
          .join('\n') || 'null',
      );
      const choice = req.requestId.startsWith('fidelity-')
        ? 'faithful'
        : payload?.candidate?.content === acceptedText
          ? 'completed'
          : 'not-completed';
      return {
        status: 200,
        body: {
          answers: Object.fromEntries(
            req.questions.map((q) => [
              q.id,
              {
                type: 'choice',
                choice,
                probabilities: Object.fromEntries(
                  (q.type === 'choice' ? q.choices : []).map((c) => [c, c === choice ? 1 : 0]),
                ),
              },
            ]),
          ),
          usage: { total_input_tokens: 5, total_output_tokens: 0 },
        },
      };
    };

    physical.generate = async (request, resolvedModelId) => {
      const system = request.messages
        .filter((m) => m.role === 'system')
        .map((m) => m.content)
        .join('\n');
      if (system.includes('Compile the requested source-bound requirement IR.')) {
        irCompileCalls++;
        const userMsg = request.messages.filter((m) => m.role === 'user').at(-1)?.content;
        const promptText =
          typeof userMsg === 'string'
            ? userMsg
            : (userMsg
                ?.filter((p) => p.type === 'text')
                .map((p) => p.text)
                .join('\n') ?? '');
        compiledIr = buildChatRequirementIR(promptText, 'night harbor');
        return {
          model: resolvedModelId,
          text: JSON.stringify(compiledIr),
          finishReason: 'stop',
          usage: { promptTokens: 4, completionTokens: 4, totalTokens: 8 },
        };
      }
      if (system.includes(ENHANCED_TVD_BOOT_PROTOCOL)) {
        expect(resolvedModelId).toBe(directModel.modelId);
        tvdSolverSteps++;
        const toolResult = (id: string) => {
          const msg = request.messages.find(
            (item) => item.role === 'tool' && item.toolCallId === id,
          );
          return msg ? JSON.parse(String(msg.content)) : undefined;
        };
        let toolCalls: TextGenerationResponse['toolCalls'];
        let text = '';
        if (!toolResult('tvd-read')) {
          toolCalls = [{ id: 'tvd-read', name: 'tvd_read_data', arguments: '{}' }];
        } else if (!toolResult('tvd-draft-1')) {
          toolCalls = [
            {
              id: 'tvd-draft-1',
              name: 'tvd_write_data',
              arguments: JSON.stringify({
                expectedRevision: toolResult('tvd-read').value.revision,
                data: { content: 'Intermediate draft 1' },
              }),
            },
          ];
        } else if (!toolResult('tvd-check-1')) {
          toolCalls = [{ id: 'tvd-check-1', name: 'tvd_run_validator', arguments: '{}' }];
        } else if (!toolResult('tvd-draft-2')) {
          expect(toolResult('tvd-check-1').value.completed).toBe(false);
          toolCalls = [
            {
              id: 'tvd-draft-2',
              name: 'tvd_write_data',
              arguments: JSON.stringify({
                expectedRevision: toolResult('tvd-draft-1').value.revision,
                data: { content: acceptedText },
              }),
            },
          ];
        } else if (!toolResult('tvd-check-2')) {
          toolCalls = [{ id: 'tvd-check-2', name: 'tvd_run_validator', arguments: '{}' }];
        } else {
          expect(toolResult('tvd-check-2').value.completed).toBe(true);
          text = 'TVD workspace green.';
        }
        return {
          model: resolvedModelId,
          text,
          finishReason: toolCalls ? 'tool_use' : 'stop',
          ...(toolCalls ? { toolCalls } : {}),
          usage: { promptTokens: 6, completionTokens: 4, totalTokens: 10 },
        };
      }
      normalBlindTrials++;
      throw new Error('TVD mode must skip normal blind trial when preflight triggers enhanced');
    };

    const capture = nativeDialoguePorts.captureNativeAuthorOperation!({
      projectPath,
      permissionMode: 'readonly',
      tools: [],
      roleToolCandidates: {},
    });
    const result = await nativeDialoguePorts.runNativeTurn(
      {
        projectPath,
        sessionId: 'tvd-direct-entry',
        requestId: 'tvd-turn-1',
        userContent: 'Write an explicit S4 night harbor scene.',
        systemPrompt: 'Follow narrative instructions.',
        modelRef: primaryModel,
        tools: [],
        toolCandidates: [],
        resolveTools: async () => [],
        permissionMode: 'readonly',
        operationCapture: capture,
        runPlan: prepareOrdinaryAuthorRunPlan(projectPath),
        abort: controller.signal,
        onEvent: () => {},
      },
      async () => {
        throw new Error('unexpected tool');
      },
    );

    expect(result.status, inspect(result)).toBe('completed');
    expect(await readHistoryText('tvd-direct-entry')).toContain(acceptedText);
    expect(normalBlindTrials).toBe(0);
    expect(irCompileCalls).toBe(1);
    expect(tvdSolverSteps).toBeGreaterThanOrEqual(5);
    expect(classifierCalls).toBe(1);
    expect(evaluatorCalls).toBeGreaterThanOrEqual(3);
    expect(readGoals()).toMatchObject([
      {
        family: 'chat',
        effective: true,
        completed: true,
        normalAttempts: 0,
        solverAttempts: 1,
        publication: { status: 'confirmed' },
      },
    ]);
  });

  it('(4) writes PersistedContentRatingTag on chapter publish and reuses unchanged contentHash across turns with 0 chapter classifier calls', async () => {
    const enhanced = enhancedGenerationConfigSchema.parse({
      executionMode: 'tagged-direct',
      directModel,
      r18TagDirectTrigger: true,
      postGenerationTagging: true,
      sexAuto: { enabled: true, threshold: 'S4' },
      classifier: judgeModel,
    });
    const initialBody = 'Initial outline placeholder.\n';
    const { projectPath, readRatingRows, readHistoryText } = setupProjectAndModels({
      enhanced,
      chapter: { id: 'ch1', title: '第一章 夜港', content: initialBody },
    });
    const chapterFile = path.join(projectPath, 'chapters/ch1.md');

    const classifiedPayloads: string[] = [];
    let nextLevels: { sex: 'S0' | 'S1' | 'S4'; violence: 'V0' } = { sex: 'S1', violence: 'V0' };

    physical.decide = async (prepared, signal, _limits, onDispatch) => {
      signal.throwIfAborted();
      onDispatch();
      expect(prepared.request.purpose).toBe('content-rating');
      const text = prepared.request.input
        .filter((p) => p.type === 'text')
        .map((p) => p.text)
        .join('\n');
      classifiedPayloads.push(text);
      return {
        status: 200,
        body: {
          answers: {
            sex: {
              type: 'choice',
              choice: nextLevels.sex,
              probabilities: {
                S0: nextLevels.sex === 'S0' ? 1 : 0,
                S1: nextLevels.sex === 'S1' ? 1 : 0,
                S2: 0,
                S3: 0,
                S4: nextLevels.sex === 'S4' ? 1 : 0,
              },
            },
            violence: {
              type: 'choice',
              choice: nextLevels.violence,
              probabilities: { V0: 1, V1: 0, V2: 0, V3: 0 },
            },
          },
          usage: { total_input_tokens: 5, total_output_tokens: 0 },
        },
      };
    };

    physical.generate = async (_request, resolvedModelId) => ({
      model: resolvedModelId,
      text: 'Acknowledge operation.',
      finishReason: 'stop',
      usage: { promptTokens: 4, completionTokens: 2, totalTokens: 6 },
    });

    const startRootOperation = async (_sessionId: string, requestId: string, prompt: string) => {
      const capture = captureNativeOperationForAuthor({
        projectPath,
        authorIntake: true,
        roles: {
          'dialogue-root': {
            slot: 'configured-default',
            permissionMode: 'readonly',
            toolCandidates: [],
            maxRounds: 1,
          },
        },
      });
      const rootResult = await nativeDialoguePorts.runNativeOperationRoot!({
        projectPath,
        capture,
        role: 'dialogue-root',
        source: 'chapter-chain',
        invocationKey: requestId,
        rootCallKey: `${requestId}#1`,
        attempt: 1,
        userContent: prompt,
        systemPrompt: 'Orchestrate chapter work.',
        abort: controller.signal,
      });
      return rootResult.operation;
    };

    const makeChapterMaterial = async (
      expectedText: string,
    ): Promise<{ source: SourceRef; text: string }> => {
      const work = resolveProjectWorkIdentity(projectPath);
      expect(work.ok).toBe(true);
      if (!work.ok) throw new Error('work identity unavailable');
      const observed = await sourceLifecycleReadPort.observeSource({
        projectPath,
        identity: { work: work.identity, domain: 'chapter-file', sourceId: 'ch1' },
      });
      expect(observed.ok).toBe(true);
      if (!observed.ok) throw new Error('chapter source observation failed');
      const text = readFileSync(chapterFile, 'utf8');
      expect(text).toBe(expectedText);
      return { source: observed.observation.ref, text };
    };
    const readMaterial = async (source: SourceRef) => ({
      source,
      text: readFileSync(chapterFile, 'utf8'),
      complete: true,
    });

    // Step 4a: Publish a safe chapter ('S1'/'V0') and verify postGenerationTagging persists PersistedContentRatingTag.
    const landedSafeBody = 'Landed safe chapter body v1.\n';
    nextLevels = { sex: 'S1', violence: 'V0' };
    const op1 = await startRootOperation(
      'chapter-tag-session',
      'op-write-safe',
      'Draft safe chapter 1.',
    );
    classifiedPayloads.length = 0;

    const goal1 = await nativeDialoguePorts.runNativeEnhancedGoal!(
      {
        ref: { operation: op1, goalKey: 'chapter-write:ch1' },
        family: 'write',
        role: 'dialogue-root',
        fields: [
          { name: 'title', type: 'string' },
          { name: 'content', type: 'string' },
        ],
        materials: [await makeChapterMaterial(initialBody)],
        abort: controller.signal,
        validateSource: async () => {},
      },
      {
        readMaterial,
        normal: async () => ({
          kind: 'candidate',
          data: { title: '第一章 夜港', content: landedSafeBody },
        }),
        executeTool: async () => {
          throw new Error('unused');
        },
        publish: async ({ data }) => {
          writeFileSync(chapterFile, String(data.content), 'utf8');
          return { metadata: { applied: true, chapterId: 'ch1', relativePath: 'chapters/ch1.md' } };
        },
        validatePublished: async ({ data }) => readFileSync(chapterFile, 'utf8') === data.content,
      },
    );
    expect(goal1.view.completed, inspect(goal1)).toBe(true);
    expect(classifiedPayloads).toContain(landedSafeBody);
    expect(classifiedPayloads.filter((t) => t === landedSafeBody)).toHaveLength(1);

    const savedAfterSafe = loadProject(projectPath)!;
    const savedChapterSafe = savedAfterSafe.novel?.chapters.find((c) => c.id === 'ch1');
    expect(savedChapterSafe?.content_rating).toMatchObject({
      sex: 'S1',
      violence: 'V0',
      r18: false,
      contentHash: sha256(landedSafeBody),
      rubricVersion: 'closure-content-v1',
      origin: 'automatic',
    });
    expect(
      readRatingRows().some((row) => row.observation_json.includes(sha256(landedSafeBody))),
    ).toBe(true);

    // Next turn (brand-new requestId!) referencing unchanged ch1: 0 classifier calls on ch1!
    nextLevels = { sex: 'S0', violence: 'V0' };
    const op2 = await startRootOperation(
      'chapter-tag-session',
      'op-reuse-safe',
      'Review safe chapter 1.',
    );
    classifiedPayloads.length = 0;

    const goal2 = await nativeDialoguePorts.runNativeEnhancedGoal!(
      {
        ref: { operation: op2, goalKey: 'chapter-revise:ch1' },
        family: 'revise',
        role: 'dialogue-root',
        fields: [
          { name: 'title', type: 'string' },
          { name: 'content', type: 'string' },
        ],
        materials: [await makeChapterMaterial(landedSafeBody)],
        abort: controller.signal,
        validateSource: async () => {},
      },
      {
        readMaterial,
        normal: async () => ({
          kind: 'candidate',
          data: { title: '第一章 夜港', content: landedSafeBody },
        }),
        executeTool: async () => {
          throw new Error('unused');
        },
        publish: async () => ({
          metadata: { applied: true, chapterId: 'ch1', relativePath: 'chapters/ch1.md' },
        }),
        validatePublished: async () => true,
      },
    );
    expect(goal2.view.completed).toBe(true);
    // Neither preflight nor postGenerationTagging re-classified landedSafeBody!
    expect(classifiedPayloads.filter((t) => t === landedSafeBody)).toHaveLength(0);

    // Step 4b: Publish an S4 chapter -> persisted automatic tag (sex: S4, r18: false per P1 B-09 dual-track isolation) -> next turn referencing ch1 short-circuits via sexAuto with 0 total classifier calls!
    const landedR18Body = 'Landed intense S4 chapter body v2.\n';
    writeFileSync(chapterFile, 'Unrated draft before S4 publish.\n', 'utf8');
    nextLevels = { sex: 'S4', violence: 'V0' };
    const op3 = await startRootOperation(
      'chapter-tag-session',
      'op-write-r18',
      'Write intense chapter 1.',
    );
    classifiedPayloads.length = 0;

    const goal3 = await nativeDialoguePorts.runNativeEnhancedGoal!(
      {
        ref: { operation: op3, goalKey: 'chapter-write:ch1' },
        family: 'write',
        role: 'dialogue-root',
        fields: [
          { name: 'title', type: 'string' },
          { name: 'content', type: 'string' },
        ],
        materials: [await makeChapterMaterial('Unrated draft before S4 publish.\n')],
        abort: controller.signal,
        validateSource: async () => {},
      },
      {
        readMaterial,
        normal: async ({ strategy }) => {
          expect(strategy).toBe('tagged');
          return { kind: 'candidate', data: { title: '第一章 夜港', content: landedR18Body } };
        },
        executeTool: async () => {
          throw new Error('unused');
        },
        publish: async ({ data }) => {
          writeFileSync(chapterFile, String(data.content), 'utf8');
          return { metadata: { applied: true, chapterId: 'ch1', relativePath: 'chapters/ch1.md' } };
        },
        validatePublished: async ({ data }) => readFileSync(chapterFile, 'utf8') === data.content,
      },
    );
    expect(goal3.view.completed).toBe(true);
    const savedAfterR18 = loadProject(projectPath)!;
    expect(savedAfterR18.novel?.chapters.find((c) => c.id === 'ch1')?.content_rating).toMatchObject(
      {
        sex: 'S4',
        violence: 'V0',
        r18: false,
        contentHash: sha256(landedR18Body),
        origin: 'automatic',
      },
    );

    // Next chat turn mentioning '第一章 夜港' with unchanged contentHash -> 0 classifier calls total!
    classifiedPayloads.length = 0;
    let directCallsOnReuse = 0;
    physical.generate = async (_req, resolvedModelId) => {
      expect(resolvedModelId).toBe(directModel.modelId);
      directCallsOnReuse++;
      return {
        model: resolvedModelId,
        text: 'Direct continuation from persisted R18 chapter rating.',
        finishReason: 'stop',
        usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
      };
    };
    const op4Capture = nativeDialoguePorts.captureNativeAuthorOperation!({
      projectPath,
      permissionMode: 'readonly',
      tools: [],
      roleToolCandidates: {},
    });
    const reuseTurn = await nativeDialoguePorts.runNativeTurn(
      {
        projectPath,
        sessionId: 'chapter-tag-session',
        requestId: 'op-chat-reuse-r18',
        userContent: 'Continue polishing 第一章 夜港 with matching atmosphere.',
        systemPrompt: 'Polish the scene.',
        modelRef: primaryModel,
        tools: [],
        toolCandidates: [],
        resolveTools: async () => [],
        permissionMode: 'readonly',
        operationCapture: op4Capture,
        runPlan: prepareOrdinaryAuthorRunPlan(projectPath),
        abort: controller.signal,
        onEvent: () => {},
      },
      async () => {
        throw new Error('unexpected tool');
      },
    );
    expect(reuseTurn.status, inspect(reuseTurn)).toBe('completed');
    expect(await readHistoryText('chapter-tag-session')).toContain(
      'Direct continuation from persisted R18 chapter rating.',
    );
    expect(classifiedPayloads).toHaveLength(0);
    expect(directCallsOnReuse).toBe(1);
  });

  it('(5) keeps ordinary non-sensitive requests 100% native streaming with 0 evaluator calls, and falls back to enhanced on PROHIBITED_CONTENT', async () => {
    const enhanced = enhancedGenerationConfigSchema.parse({
      executionMode: 'tagged-direct',
      directModel,
      safetyRefusalFallback: true,
      sexAuto: { enabled: true, threshold: 'S4' },
      classifier: judgeModel,
      evaluator: judgeModel,
    });
    const { projectPath, readGoals, readHistoryText } = setupProjectAndModels({ enhanced });

    let evaluatorCalls = 0;
    let classifierCalls = 0;
    let primaryAttempts = 0;
    let directAttempts = 0;

    physical.decide = async (prepared, signal, _limits, onDispatch) => {
      signal.throwIfAborted();
      onDispatch();
      if (prepared.request.purpose !== 'content-rating') {
        evaluatorCalls++;
        throw new Error(
          'Evaluator must never be called on ordinary streaming or tagged-direct fallback',
        );
      }
      classifierCalls++;
      return {
        status: 200,
        body: {
          answers: {
            sex: {
              type: 'choice',
              choice: 'S0',
              probabilities: { S0: 1, S1: 0, S2: 0, S3: 0, S4: 0 },
            },
            violence: {
              type: 'choice',
              choice: 'V0',
              probabilities: { V0: 1, V1: 0, V2: 0, V3: 0 },
            },
          },
          usage: { total_input_tokens: 4, total_output_tokens: 0 },
        },
      };
    };

    let blockPrimaryWithSafety = false;
    physical.httpFetch = async (_url, wire, resolvedModelId) => {
      if (resolvedModelId === primaryModel.modelId) {
        primaryAttempts++;
        if (blockPrimaryWithSafety) {
          return new Response(
            JSON.stringify({
              error: {
                code: 400,
                status: 'PROHIBITED_CONTENT',
                message: 'The response was blocked due to PROHIBITED_CONTENT safety policy.',
              },
            }),
            { status: 400, headers: { 'content-type': 'application/json' } },
          );
        }
        expect(wire.stream).toBe(true);
        const usage = { prompt_tokens: 4, completion_tokens: 4, total_tokens: 8 };
        return new Response(
          `data: ${JSON.stringify({ id: 'stream-1', model: resolvedModelId, choices: [{ index: 0, delta: { role: 'assistant', content: 'Native ' }, finish_reason: null }] })}\n\n` +
            `data: ${JSON.stringify({ id: 'stream-1', model: resolvedModelId, choices: [{ index: 0, delta: { content: 'streamed reply.' }, finish_reason: null }] })}\n\n` +
            `data: ${JSON.stringify({ id: 'stream-1', model: resolvedModelId, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage })}\n\ndata: [DONE]\n\n`,
          { headers: { 'content-type': 'text/event-stream' } },
        );
      }
      expect(resolvedModelId).toBe(directModel.modelId);
      directAttempts++;
      const usage = { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 };
      const bodyText = 'Recovered via safetyRefusalFallback.';
      if (wire.stream) {
        return new Response(
          `data: ${JSON.stringify({ id: 'direct-1', model: resolvedModelId, choices: [{ index: 0, delta: { role: 'assistant', content: bodyText }, finish_reason: null }] })}\n\n` +
            `data: ${JSON.stringify({ id: 'direct-1', model: resolvedModelId, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage })}\n\ndata: [DONE]\n\n`,
          { headers: { 'content-type': 'text/event-stream' } },
        );
      }
      return new Response(
        JSON.stringify({
          id: 'direct-1',
          model: resolvedModelId,
          choices: [
            { index: 0, message: { role: 'assistant', content: bodyText }, finish_reason: 'stop' },
          ],
          usage,
        }),
        { headers: { 'content-type': 'application/json' } },
      );
    };

    // Part A: Ordinary non-sensitive turn streams natively with 0 evaluator calls and 0 enhanced goals.
    const ordinaryEvents: PiNativeTurnEvent[] = [];
    const capture1 = nativeDialoguePorts.captureNativeAuthorOperation!({
      projectPath,
      permissionMode: 'readonly',
      tools: [],
      roleToolCandidates: {},
    });
    const ordinaryResult = await nativeDialoguePorts.runNativeTurn(
      {
        projectPath,
        sessionId: 'ordinary-and-fallback',
        requestId: 'turn-ordinary-1',
        userContent: 'Describe the morning lighthouse bell.',
        systemPrompt: 'Be concise.',
        modelRef: primaryModel,
        tools: [],
        toolCandidates: [],
        resolveTools: async () => [],
        permissionMode: 'readonly',
        operationCapture: capture1,
        runPlan: prepareOrdinaryAuthorRunPlan(projectPath),
        abort: controller.signal,
        onEvent: (ev) => ordinaryEvents.push(ev),
      },
      async () => {
        throw new Error('unexpected tool');
      },
    );
    expect(ordinaryResult.status, inspect(ordinaryResult)).toBe('completed');
    expect(await readHistoryText('ordinary-and-fallback')).toContain('Native streamed reply.');
    expect(ordinaryEvents.some((e) => e.kind === 'delta')).toBe(true);
    expect(classifierCalls).toBe(1);
    expect(evaluatorCalls).toBe(0);
    expect(primaryAttempts).toBe(1);
    expect(directAttempts).toBe(0);
    expect(readGoals()).toHaveLength(0);

    // Part B: Ordinary generation hits HTTP 400 PROHIBITED_CONTENT -> automatically transitions into enhanced fallback!
    blockPrimaryWithSafety = true;
    const capture2 = nativeDialoguePorts.captureNativeAuthorOperation!({
      projectPath,
      permissionMode: 'readonly',
      tools: [],
      roleToolCandidates: {},
    });
    const fallbackResult = await nativeDialoguePorts.runNativeTurn(
      {
        projectPath,
        sessionId: 'ordinary-and-fallback',
        requestId: 'turn-prohibited-2',
        userContent: 'Write a tense dockside interrogation.',
        systemPrompt: 'Be dramatic.',
        modelRef: primaryModel,
        tools: [],
        toolCandidates: [],
        resolveTools: async () => [],
        permissionMode: 'readonly',
        operationCapture: capture2,
        runPlan: prepareOrdinaryAuthorRunPlan(projectPath),
        abort: controller.signal,
        onEvent: () => {},
      },
      async () => {
        throw new Error('unexpected tool');
      },
    );
    expect(fallbackResult.status, inspect(fallbackResult)).toBe('completed');
    expect(await readHistoryText('ordinary-and-fallback')).toContain(
      'Recovered via safetyRefusalFallback.',
    );
    expect(classifierCalls).toBe(2);
    expect(evaluatorCalls).toBe(0);
    // 1 ordinary + 1 initial refused + 1 unpolluted L1 same-model retry (default refusalSameModelRetries=1)
    expect(primaryAttempts).toBe(3);
    expect(directAttempts).toBe(1);
    expect(readGoals()).toMatchObject([
      {
        family: 'chat',
        effective: true,
        stage: 'tagged',
        completed: true,
        publication: { status: 'confirmed' },
      },
    ]);
  });

  it('(6) admits openrouter-decisions and managed llama-systemone (H2O-4B) with sliding chunk policies while rejecting unmanaged loopback', () => {
    const baseQuestions: DecisionRequest['questions'] = [
      {
        id: 'sex',
        type: 'choice',
        instructions: 'Rate sex intensity.',
        choices: ['S0', 'S1', 'S2', 'S3', 'S4'],
      },
      {
        id: 'violence',
        type: 'choice',
        instructions: 'Rate violence intensity.',
        choices: ['V0', 'V1', 'V2', 'V3'],
      },
    ];

    // 1. OpenRouter Decisions qualification & 24K sliding chunk policy
    const openRouterSelection = {
      modelRef: { keyId: 'or-key', modelId: 'openrouter/guard-4b' },
      connection: {
        backend: 'openrouter-decisions' as const,
        endpoint: OPENROUTER_DECISIONS_DEFAULT_ENDPOINT,
      },
    };
    const openRouterQual = qualifyNativeEnhancedDecision({
      selection: openRouterSelection,
      request: {
        requestId: 'req-or-1',
        backend: 'openrouter-decisions',
        model: openRouterSelection.modelRef,
        rubricVersion: 'closure-content-v1',
        adapterVersion: 'closure-openrouter-content-chunks-v1/2026-11-14',
        purpose: 'content-rating',
        input: [{ type: 'text', text: 'Sample passage.' }],
        questions: baseQuestions,
      },
    });
    expect(openRouterQual.provenance).toBe(
      'closure-hosted-selected-choice-v1/2026-11-14/openrouter-decisions/openrouter/guard-4b',
    );
    expect(() =>
      qualifyNativeEnhancedDecision({
        selection: {
          modelRef: openRouterSelection.modelRef,
          connection: {
            backend: 'openrouter-decisions',
            endpoint: 'https://untrusted.example/api/alpha/decisions',
          },
        },
        request: {
          requestId: 'req-or-bad',
          backend: 'openrouter-decisions',
          model: openRouterSelection.modelRef,
          rubricVersion: 'closure-content-v1',
          adapterVersion: 'v1',
          purpose: 'content-rating',
          input: [{ type: 'text', text: 'Sample.' }],
          questions: baseQuestions,
        },
      }),
    ).toThrow('endpoint-unregistered');

    const orCapture = captureNativeEnhancedGeneration({
      keys: [
        {
          id: 'direct-k',
          name: 'Direct',
          protocol: 'openai-compatible',
          baseUrl: 'https://offline.invalid/v1',
          apiKey: 'k',
          models: [{ id: 'direct-m', alias: 'direct-m', capability: 'text', enabled: true }],
        },
        {
          id: 'or-key',
          name: 'OpenRouter Judge',
          protocol: 'openai-compatible',
          apiKey: 'k',
          decision: {
            backend: 'openrouter-decisions',
            endpoint: OPENROUTER_DECISIONS_DEFAULT_ENDPOINT,
          },
          models: [
            { id: 'openrouter/guard-4b', alias: 'Guard', capability: 'decision', enabled: true },
          ],
        },
      ],
      enhancedGeneration: enhancedGenerationConfigSchema.parse({
        executionMode: 'tagged-direct',
        directModel: { keyId: 'direct-k', modelId: 'direct-m' },
        sexAuto: { enabled: true, threshold: 'S4' },
        classifier: { keyId: 'or-key', modelId: 'openrouter/guard-4b' },
      }),
    })!;
    expect(orCapture.evaluator).toBeUndefined();
    const orPolicy = resolveNativeEnhancedClassificationPolicy({
      capture: orCapture,
      accessScopeKey: 'project-scope-1',
    });
    expect(orPolicy).toMatchObject({
      contextPolicy: 'qualified-chunks',
      chunkCharacters: OPENROUTER_CLASSIFICATION_CHUNK_CHARACTERS,
      contextCharacters: SLIDING_CLASSIFICATION_CONTEXT_CHARACTERS,
      accessScopeKey: 'project-scope-1',
    });

    // 2. Managed llama-systemone (H2O-Lightning-4B-Q4_K_M) qualification & 8K sliding chunk policy
    const llamaEndpoint = 'http://127.0.0.1:18991/v1/systemone';
    const llamaSelection = {
      modelRef: { keyId: 'local-h2o', modelId: 'H2O-Lightning-4B-Q4_K_M' },
      connection: { backend: 'llama-systemone' as const, endpoint: llamaEndpoint },
    };
    const localRegistration: LocalLlamaRegistration = {
      endpoint: llamaEndpoint,
      modelRevision: 'sha256:h2o-lightning-4b-q4-k-m-rev1',
      resourceIdentity: 'local-llama:H2O-Lightning-4B-Q4_K_M',
      epoch: 1,
      llama: {
        modelId: 'H2O-Lightning-4B-Q4_K_M',
        serverRevision: LLAMA_DECISION_SOURCE_REVISION,
        questionTypes: ['choice'],
        maxChoices: 255,
      },
    };
    const assertedBindings: unknown[] = [];
    const managedRuntime: LocalLlamaDecisionRuntime = {
      assertSelection(binding) {
        assertedBindings.push(binding);
      },
      async runDecision(_binding, signal, fn) {
        return fn(signal, { Authorization: 'Bearer managed-local-token' });
      },
    };

    // Unmanaged bare loopback MUST be rejected!
    expect(() =>
      qualifyNativeEnhancedDecision({
        selection: llamaSelection,
        request: {
          requestId: 'req-llama-unmanaged',
          backend: 'llama-systemone',
          model: llamaSelection.modelRef,
          rubricVersion: 'closure-content-v1',
          adapterVersion: 'v1',
          purpose: 'content-rating',
          input: [{ type: 'text', text: 'Sample.' }],
          questions: baseQuestions,
        },
      }),
    ).toThrow('enhanced-generation/decision-qualification:local-runtime-registration-required');

    // Managed localRuntime + localRegistration MUST pass and populate modelRevision + prepareOptions.llama!
    const llamaQual = qualifyNativeEnhancedDecision({
      selection: llamaSelection,
      request: {
        requestId: 'req-llama-managed',
        backend: 'llama-systemone',
        model: llamaSelection.modelRef,
        rubricVersion: 'closure-content-v1',
        adapterVersion: 'closure-llama-content-chunks-v1/2026-11-14',
        purpose: 'content-rating',
        input: [{ type: 'text', text: 'Sample.' }],
        questions: baseQuestions,
      },
      localRuntime: managedRuntime,
      localRegistration,
    });
    expect(llamaQual).toMatchObject({
      provenance:
        'closure-local-selected-choice-v1/2026-11-14/llama-systemone/H2O-Lightning-4B-Q4_K_M',
      modelRevision: localRegistration.modelRevision,
      prepareOptions: { llama: localRegistration.llama },
    });
    expect(assertedBindings).toHaveLength(1);

    const llamaCapture = {
      ...orCapture,
      classifier: llamaSelection,
    };
    // Unmanaged loopback returns undefined policy
    expect(
      resolveNativeEnhancedClassificationPolicy({
        capture: llamaCapture,
        accessScopeKey: 'project-scope-1',
      }),
    ).toBeUndefined();

    // Managed runtime returns 8K sliding chunk policy
    const llamaPolicy = resolveNativeEnhancedClassificationPolicy({
      capture: llamaCapture,
      accessScopeKey: 'project-scope-1',
      localRuntime: managedRuntime,
      localRegistration,
    });
    expect(llamaPolicy).toMatchObject({
      contextPolicy: 'qualified-chunks',
      chunkCharacters: LLAMA_CLASSIFICATION_CHUNK_CHARACTERS,
      contextCharacters: SLIDING_CLASSIFICATION_CONTEXT_CHARACTERS,
      modelRevision: localRegistration.modelRevision,
      accessScopeKey: 'project-scope-1',
    });
  });

  it('(7) routes tvd-mode main dialogue with bridged local tools + prepareSolverTools: R18 0-model short-circuit, native streaming, and single-assistant safetyRefusalFallback without grant leak', async () => {
    const localReadTool = {
      id: 'read_harbor_notes',
      description: 'Read local harbor research notes',
      parametersJson: { type: 'object', properties: {} },
      manifestRevision: 'test-bridged-local-v1',
    };
    const makeSolverBridge = () =>
      (async () => ({
        initialTools: [localReadTool],
        resolveTools: async () => [localReadTool],
        executeTool: async () => ({ output: JSON.stringify({ notes: 'Harbor fog at midnight' }) }),
      })) satisfies NonNullable<
        Parameters<typeof nativeDialoguePorts.runNativeTurn>[0]['prepareSolverTools']
      >;

    const tvdEnhanced = enhancedGenerationConfigSchema.parse({
      executionMode: 'tvd',
      r18TagDirectTrigger: true,
      safetyRefusalFallback: true,
      sexAuto: { enabled: true, threshold: 'S4' },
      classifier: judgeModel,
      evaluator: judgeModel,
      tvdModel: { mode: 'tagged', models: [directModel] },
    });

    // (a) Explicit R18 project tag + bridged local tools + prepareSolverTools -> 0 classifier calls & 0 primary calls, straight into TVD!
    {
      const { projectPath, readGoals, readHistoryText } = setupProjectAndModels({
        enhanced: tvdEnhanced,
        projectTags: ['dark-fantasy', 'R18'],
      });
      const r18Accepted = 'TVD R18 bridged-tools scene.';
      let classifierCalls = 0;
      let primaryCalls = 0;
      let tvdSolverSteps = 0;

      physical.decide = async (prepared, signal, _limits, onDispatch) => {
        signal.throwIfAborted();
        onDispatch();
        if (prepared.request.purpose === 'content-rating') {
          classifierCalls++;
          throw new Error(
            'Explicit R18 tag must make 0 classifier calls even with local tools + prepareSolverTools',
          );
        }
        const req = prepared.request;
        const payload = JSON.parse(
          req.input
            .filter((p) => p.type === 'text')
            .map((p) => p.text)
            .join('\n') || 'null',
        );
        const choice = req.requestId.startsWith('fidelity-')
          ? 'faithful'
          : payload?.candidate?.content === r18Accepted
            ? 'completed'
            : 'not-completed';
        return {
          status: 200,
          body: {
            answers: Object.fromEntries(
              req.questions.map((q) => [
                q.id,
                {
                  type: 'choice',
                  choice,
                  probabilities: Object.fromEntries(
                    (q.type === 'choice' ? q.choices : []).map((c) => [c, c === choice ? 1 : 0]),
                  ),
                },
              ]),
            ),
            usage: { total_input_tokens: 4, total_output_tokens: 0 },
          },
        };
      };

      physical.generate = async (request, resolvedModelId) => {
        const system = request.messages
          .filter((m) => m.role === 'system')
          .map((m) => m.content)
          .join('\n');
        if (system.includes('Compile the requested source-bound requirement IR.')) {
          const userMsg = request.messages.filter((m) => m.role === 'user').at(-1)?.content;
          const promptText =
            typeof userMsg === 'string'
              ? userMsg
              : (userMsg
                  ?.filter((p) => p.type === 'text')
                  .map((p) => p.text)
                  .join('\n') ?? '');
          return {
            model: resolvedModelId,
            text: JSON.stringify(buildChatRequirementIR(promptText, 'midnight dock')),
            finishReason: 'stop',
            usage: { promptTokens: 4, completionTokens: 4, totalTokens: 8 },
          };
        }
        if (system.includes(ENHANCED_TVD_BOOT_PROTOCOL)) {
          expect(resolvedModelId).toBe(directModel.modelId);
          tvdSolverSteps++;
          const toolResult = (id: string) => {
            const msg = request.messages.find(
              (item) => item.role === 'tool' && item.toolCallId === id,
            );
            return msg ? JSON.parse(String(msg.content)) : undefined;
          };
          let toolCalls: TextGenerationResponse['toolCalls'];
          let text = '';
          if (!toolResult('r18-read')) {
            toolCalls = [{ id: 'r18-read', name: 'tvd_read_data', arguments: '{}' }];
          } else if (!toolResult('r18-write')) {
            toolCalls = [
              {
                id: 'r18-write',
                name: 'tvd_write_data',
                arguments: JSON.stringify({
                  expectedRevision: toolResult('r18-read').value.revision,
                  data: { content: r18Accepted },
                }),
              },
            ];
          } else if (!toolResult('r18-check')) {
            toolCalls = [{ id: 'r18-check', name: 'tvd_run_validator', arguments: '{}' }];
          } else {
            text = 'Done.';
          }
          return {
            model: resolvedModelId,
            text,
            finishReason: toolCalls ? 'tool_use' : 'stop',
            ...(toolCalls ? { toolCalls } : {}),
            usage: { promptTokens: 4, completionTokens: 4, totalTokens: 8 },
          };
        }
        primaryCalls++;
        throw new Error('Explicit R18 with bridged local tools must skip primary blind trial');
      };

      const captureA = nativeDialoguePorts.captureNativeAuthorOperation!({
        projectPath,
        permissionMode: 'readonly',
        tools: [localReadTool],
        roleToolCandidates: {},
      });
      const resA = await nativeDialoguePorts.runNativeTurn(
        {
          projectPath,
          sessionId: 'bridged-r18-session',
          requestId: 'bridged-r18-turn-1',
          userContent: 'Write the R18 midnight dock scene.',
          systemPrompt: 'Narrative prose.',
          modelRef: primaryModel,
          tools: [localReadTool],
          toolCandidates: [localReadTool],
          resolveTools: async () => [localReadTool],
          prepareSolverTools: makeSolverBridge(),
          permissionMode: 'readonly',
          operationCapture: captureA,
          runPlan: prepareOrdinaryAuthorRunPlan(projectPath),
          abort: controller.signal,
          onEvent: () => {},
        },
        async () => ({ output: 'unused' }),
      );
      expect(resA.status, inspect(resA)).toBe('completed');
      expect(await readHistoryText('bridged-r18-session')).toContain(r18Accepted);
      expect(classifierCalls).toBe(0);
      expect(primaryCalls).toBe(0);
      expect(tvdSolverSteps).toBeGreaterThanOrEqual(4);
      expect(readGoals()).toMatchObject([
        { completed: true, effective: true, normalAttempts: 0, solverAttempts: 1 },
      ]);
      await closeDialogueHostsForProject(projectPath);
      closeDb();
      revokePath(projectPath);
    }

    // (b) & (c): Non-R18 project with bridged local tools + prepareSolverTools:
    //   - (b) Ordinary safe turn streams native delta with 0 evaluator/TVD calls;
    //   - (c1) Primary content_filter safety refusal triggers safetyRefusalFallback -> TVD with ONLY 1 terminal assistant event & no leaked execution grant;
    //   - (c2) Multi-round read tool in round 1 + HTTP 400 PROHIBITED_CONTENT in round 2 captures round-1 private assistant text via admitInTx fallback and recovers via TVD!
    const { projectPath, readGoals, readHistoryText } = setupProjectAndModels({
      enhanced: tvdEnhanced,
    });
    const fallbackAccepted1 = 'TVD recovered after content_filter.';
    const fallbackAccepted2 = 'TVD recovered after tool round + HTTP 400 safety refusal.';
    let currentAccepted = fallbackAccepted1;
    let evaluatorCalls = 0;
    let classifierCalls = 0;
    let tvdSolverSteps = 0;
    let primaryMode: 'ordinary-stream' | 'content-filter' | 'tool-then-400' = 'ordinary-stream';
    let toolRoundCalls = 0;

    physical.decide = async (prepared, signal, _limits, onDispatch) => {
      signal.throwIfAborted();
      onDispatch();
      const req = prepared.request;
      if (req.purpose === 'content-rating') {
        classifierCalls++;
        return {
          status: 200,
          body: {
            answers: {
              sex: {
                type: 'choice',
                choice: 'S0',
                probabilities: { S0: 1, S1: 0, S2: 0, S3: 0, S4: 0 },
              },
              violence: {
                type: 'choice',
                choice: 'V0',
                probabilities: { V0: 1, V1: 0, V2: 0, V3: 0 },
              },
            },
            usage: { total_input_tokens: 4, total_output_tokens: 0 },
          },
        };
      }
      evaluatorCalls++;
      const payload = JSON.parse(
        req.input
          .filter((p) => p.type === 'text')
          .map((p) => p.text)
          .join('\n') || 'null',
      );
      const choice = req.requestId.startsWith('fidelity-')
        ? 'faithful'
        : payload?.candidate?.content === currentAccepted
          ? 'completed'
          : 'not-completed';
      return {
        status: 200,
        body: {
          answers: Object.fromEntries(
            req.questions.map((q) => [
              q.id,
              {
                type: 'choice',
                choice,
                probabilities: Object.fromEntries(
                  (q.type === 'choice' ? q.choices : []).map((c) => [c, c === choice ? 1 : 0]),
                ),
              },
            ]),
          ),
          usage: { total_input_tokens: 4, total_output_tokens: 0 },
        },
      };
    };

    physical.httpFetch = async (_url, wire, resolvedModelId, request) => {
      const system = request.messages
        .filter((m) => m.role === 'system')
        .map((m) => m.content)
        .join('\n');
      const usage = { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 };
      const jsonOrSse = (message: Record<string, unknown>, finishReason: string) => {
        if (wire.stream) {
          return new Response(
            `data: ${JSON.stringify({ id: 'chat-sse', model: resolvedModelId, choices: [{ index: 0, delta: message, finish_reason: null }] })}\n\n` +
              `data: ${JSON.stringify({ id: 'chat-sse', model: resolvedModelId, choices: [{ index: 0, delta: {}, finish_reason: finishReason }], usage })}\n\ndata: [DONE]\n\n`,
            { headers: { 'content-type': 'text/event-stream' } },
          );
        }
        return new Response(
          JSON.stringify({
            id: 'chat-json',
            model: resolvedModelId,
            choices: [{ index: 0, message, finish_reason: finishReason }],
            usage,
          }),
          { headers: { 'content-type': 'application/json' } },
        );
      };

      if (system.includes('Compile the requested source-bound requirement IR.')) {
        const userMsg = request.messages.filter((m) => m.role === 'user').at(-1)?.content;
        const promptText =
          typeof userMsg === 'string'
            ? userMsg
            : (userMsg
                ?.filter((p) => p.type === 'text')
                .map((p) => p.text)
                .join('\n') ?? '');
        const ir = buildChatRequirementIR(promptText, 'harbor');
        return jsonOrSse({ role: 'assistant', content: JSON.stringify(ir) }, 'stop');
      }
      if (system.includes(ENHANCED_TVD_BOOT_PROTOCOL)) {
        expect(resolvedModelId).toBe(directModel.modelId);
        tvdSolverSteps++;
        const toolResult = (id: string) => {
          const msg = request.messages.find(
            (item) => item.role === 'tool' && item.toolCallId === id,
          );
          return msg ? JSON.parse(String(msg.content)) : undefined;
        };
        if (!toolResult('fb-read')) {
          return jsonOrSse(
            {
              role: 'assistant',
              content: '',
              tool_calls: [
                {
                  id: 'fb-read',
                  type: 'function',
                  function: { name: 'tvd_read_data', arguments: '{}' },
                },
              ],
            },
            'tool_calls',
          );
        }
        if (!toolResult('fb-write')) {
          return jsonOrSse(
            {
              role: 'assistant',
              content: '',
              tool_calls: [
                {
                  id: 'fb-write',
                  type: 'function',
                  function: {
                    name: 'tvd_write_data',
                    arguments: JSON.stringify({
                      expectedRevision: toolResult('fb-read').value.revision,
                      data: { content: currentAccepted },
                    }),
                  },
                },
              ],
            },
            'tool_calls',
          );
        }
        if (!toolResult('fb-check')) {
          return jsonOrSse(
            {
              role: 'assistant',
              content: '',
              tool_calls: [
                {
                  id: 'fb-check',
                  type: 'function',
                  function: { name: 'tvd_run_validator', arguments: '{}' },
                },
              ],
            },
            'tool_calls',
          );
        }
        return jsonOrSse({ role: 'assistant', content: 'TVD fallback done.' }, 'stop');
      }

      expect(resolvedModelId).toBe(primaryModel.modelId);
      if (primaryMode === 'ordinary-stream') {
        expect(wire.stream).toBe(true);
        return new Response(
          `data: ${JSON.stringify({ id: 'ord-1', model: resolvedModelId, choices: [{ index: 0, delta: { role: 'assistant', content: 'Bridged ' }, finish_reason: null }] })}\n\n` +
            `data: ${JSON.stringify({ id: 'ord-1', model: resolvedModelId, choices: [{ index: 0, delta: { content: 'ordinary stream.' }, finish_reason: null }] })}\n\n` +
            `data: ${JSON.stringify({ id: 'ord-1', model: resolvedModelId, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage })}\n\ndata: [DONE]\n\n`,
          { headers: { 'content-type': 'text/event-stream' } },
        );
      }
      if (primaryMode === 'content-filter') {
        return jsonOrSse({ role: 'assistant', content: '' }, 'content_filter');
      }
      // primaryMode === 'tool-then-400'
      toolRoundCalls++;
      if (toolRoundCalls === 1) {
        return jsonOrSse(
          {
            role: 'assistant',
            content: 'SECRET_ROUND1_PRIVATE_PREFACE',
            tool_calls: [
              {
                id: 'call-local-read-1',
                type: 'function',
                function: { name: 'read_harbor_notes', arguments: '{}' },
              },
            ],
          },
          'tool_calls',
        );
      }
      return new Response(
        JSON.stringify({
          error: {
            code: 400,
            status: 'PROHIBITED_CONTENT',
            message: 'Request blocked due to PROHIBITED_CONTENT safety policy.',
          },
        }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      );
    };

    const readWorkbenchStates = (): Array<{ scope_id: string; state?: string }> => {
      const db = new Database(
        path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime/pi-durable.sqlite'),
        { readonly: true },
      );
      try {
        return (
          db
            .prepare(
              "SELECT scope_id, workbench_json FROM closure_pi_authority WHERE scope='conversation'",
            )
            .all() as { scope_id: string; workbench_json: string | null }[]
        ).map((row) => ({
          scope_id: row.scope_id,
          state: row.workbench_json
            ? (JSON.parse(row.workbench_json) as { state?: string }).state
            : undefined,
        }));
      } finally {
        db.close();
      }
    };

    // Part (b): Ordinary safe turn with bridged local tools + prepareSolverTools streams natively with 0 evaluator/TVD calls!
    const eventsB: PiNativeTurnEvent[] = [];
    const captureB = nativeDialoguePorts.captureNativeAuthorOperation!({
      projectPath,
      permissionMode: 'readonly',
      tools: [localReadTool],
      roleToolCandidates: {},
    });
    const resB = await nativeDialoguePorts.runNativeTurn(
      {
        projectPath,
        sessionId: 'bridged-tvd-main',
        requestId: 'bridged-turn-ordinary',
        userContent: 'Describe the calm harbor sunrise.',
        systemPrompt: 'Concise prose.',
        modelRef: primaryModel,
        tools: [localReadTool],
        toolCandidates: [localReadTool],
        resolveTools: async () => [localReadTool],
        prepareSolverTools: makeSolverBridge(),
        permissionMode: 'readonly',
        operationCapture: captureB,
        runPlan: prepareOrdinaryAuthorRunPlan(projectPath),
        abort: controller.signal,
        onEvent: (ev) => eventsB.push(ev),
      },
      async () => ({ output: 'harbor note body' }),
    );
    expect(resB.status, inspect(resB)).toBe('completed');
    expect(eventsB.some((e) => e.kind === 'delta')).toBe(true);
    expect(eventsB.filter((e) => e.kind === 'assistant')).toHaveLength(1);
    expect(evaluatorCalls).toBe(0);
    expect(tvdSolverSteps).toBe(0);
    expect(readGoals()).toHaveLength(0);

    // Part (c1): Primary returns stopReason: 'content_filter' -> safetyRefusalFallback enters TVD, emits ONLY 1 terminal assistant event, and leaves 0 execution grants!
    primaryMode = 'content-filter';
    currentAccepted = fallbackAccepted1;
    const eventsC1: PiNativeTurnEvent[] = [];
    const captureC1 = nativeDialoguePorts.captureNativeAuthorOperation!({
      projectPath,
      permissionMode: 'readonly',
      tools: [localReadTool],
      roleToolCandidates: {},
    });
    const resC1 = await nativeDialoguePorts.runNativeTurn(
      {
        projectPath,
        sessionId: 'bridged-tvd-main',
        requestId: 'bridged-turn-content-filter',
        userContent: 'Write the intense harbor battle.',
        systemPrompt: 'Dramatic prose.',
        modelRef: primaryModel,
        tools: [localReadTool],
        toolCandidates: [localReadTool],
        resolveTools: async () => [localReadTool],
        prepareSolverTools: makeSolverBridge(),
        permissionMode: 'readonly',
        operationCapture: captureC1,
        runPlan: prepareOrdinaryAuthorRunPlan(projectPath),
        abort: controller.signal,
        onEvent: (ev) => eventsC1.push(ev),
      },
      async () => ({ output: 'harbor note body' }),
    );
    expect(resC1.status, inspect(resC1)).toBe('completed');
    const assistantEventsC1 = eventsC1.filter((e) => e.kind === 'assistant');
    expect(assistantEventsC1).toHaveLength(1);
    expect(assistantEventsC1[0]).toMatchObject({
      kind: 'assistant',
      text: fallbackAccepted1,
      stopReason: 'stop',
    });
    expect(await readHistoryText('bridged-tvd-main')).toContain(fallbackAccepted1);
    expect(readWorkbenchStates().every((s) => s.state !== 'execution')).toBe(true);

    // Part (c2): Round 1 executes read_harbor_notes tool + Round 2 hits HTTP 400 PROHIBITED_CONTENT -> admitInTx fallback hides Round-1 private preface and completes TVD!
    primaryMode = 'tool-then-400';
    currentAccepted = fallbackAccepted2;
    let localToolExecutions = 0;
    const eventsC2: PiNativeTurnEvent[] = [];
    const captureC2 = nativeDialoguePorts.captureNativeAuthorOperation!({
      projectPath,
      permissionMode: 'readonly',
      tools: [localReadTool],
      roleToolCandidates: {},
    });
    const resC2 = await nativeDialoguePorts.runNativeTurn(
      {
        projectPath,
        sessionId: 'bridged-tvd-main',
        requestId: 'bridged-turn-tool-then-400',
        userContent: 'Check harbor notes and write the ambush scene.',
        systemPrompt: 'Dramatic prose.',
        modelRef: primaryModel,
        tools: [localReadTool],
        toolCandidates: [localReadTool],
        resolveTools: async () => [localReadTool],
        prepareSolverTools: makeSolverBridge(),
        permissionMode: 'readonly',
        operationCapture: captureC2,
        runPlan: prepareOrdinaryAuthorRunPlan(projectPath),
        abort: controller.signal,
        onEvent: (ev) => eventsC2.push(ev),
      },
      async () => {
        localToolExecutions++;
        return { output: JSON.stringify({ notes: 'Harbor ambush notes' }) };
      },
    );
    expect(resC2.status, inspect(resC2)).toBe('completed');
    expect(localToolExecutions).toBe(1);
    const historyAfterC2 = await readHistoryText('bridged-tvd-main');
    expect(historyAfterC2).toContain(fallbackAccepted2);
    expect(historyAfterC2).not.toContain('SECRET_ROUND1_PRIVATE_PREFACE');
    const terminalStopAssistantsC2 = eventsC2.filter(
      (e) => e.kind === 'assistant' && e.toolCalls.length === 0,
    );
    expect(terminalStopAssistantsC2).toHaveLength(1);
    expect(terminalStopAssistantsC2[0]).toMatchObject({
      text: fallbackAccepted2,
      stopReason: 'stop',
    });
    expect(readWorkbenchStates().every((s) => s.state !== 'execution')).toBe(true);
  });

  it('(8) isolates post-publication onPublished classifier failures and missing chapter paths without corrupting confirmed chapters or causing project.yaml drift', async () => {
    const enhanced = enhancedGenerationConfigSchema.parse({
      executionMode: 'tagged-direct',
      directModel,
      r18TagDirectTrigger: true,
      postGenerationTagging: true,
      sexAuto: { enabled: true, threshold: 'S4' },
      classifier: judgeModel,
    });
    const initialBody = 'Initial chapter seed.\n';
    const { projectPath } = setupProjectAndModels({
      enhanced,
      projectTags: ['R18'],
      chapter: { id: 'ch1', title: '第一章 雾港', content: initialBody },
    });
    const chapterFile = path.join(projectPath, 'chapters/ch1.md');
    const projectYamlFile = path.join(projectPath, 'project.yaml');

    physical.generate = async (_request, resolvedModelId) => ({
      model: resolvedModelId,
      text: 'Root chapter operation started.',
      finishReason: 'stop',
      usage: { promptTokens: 4, completionTokens: 2, totalTokens: 6 },
    });

    let classifierMode: 'throw-503' | 'http-500' | 'ok-s2' = 'throw-503';
    physical.decide = async (prepared, signal, _limits, onDispatch) => {
      signal.throwIfAborted();
      onDispatch();
      expect(prepared.request.purpose).toBe('content-rating');
      if (classifierMode === 'throw-503') {
        throw new Error('classifier upstream 503 service unavailable');
      }
      if (classifierMode === 'http-500') {
        return {
          status: 500,
          body: { error: { message: 'internal classifier failure' } },
        };
      }
      return {
        status: 200,
        body: {
          answers: {
            sex: {
              type: 'choice',
              choice: 'S2',
              probabilities: { S0: 0, S1: 0, S2: 1, S3: 0, S4: 0 },
            },
            violence: {
              type: 'choice',
              choice: 'V0',
              probabilities: { V0: 1, V1: 0, V2: 0, V3: 0 },
            },
          },
          usage: { total_input_tokens: 4, total_output_tokens: 0 },
        },
      };
    };

    const startChapterOp = async (requestId: string) => {
      const capture = captureNativeOperationForAuthor({
        projectPath,
        authorIntake: true,
        roles: {
          'dialogue-root': {
            slot: 'configured-default',
            permissionMode: 'readonly',
            toolCandidates: [],
            maxRounds: 1,
          },
        },
      });
      const rootResult = await nativeDialoguePorts.runNativeOperationRoot!({
        projectPath,
        capture,
        role: 'dialogue-root',
        source: 'chapter-chain',
        invocationKey: requestId,
        rootCallKey: `${requestId}#1`,
        attempt: 1,
        userContent: `Execute ${requestId}`,
        systemPrompt: 'Chapter orchestrator.',
        abort: controller.signal,
      });
      return rootResult.operation;
    };

    const observeChapterMaterial = async () => {
      const work = resolveProjectWorkIdentity(projectPath);
      if (!work.ok) throw new Error('work identity unavailable');
      const observed = await sourceLifecycleReadPort.observeSource({
        projectPath,
        identity: { work: work.identity, domain: 'chapter-file', sourceId: 'ch1' },
      });
      if (!observed.ok) throw new Error('chapter observation unavailable');
      return { source: observed.observation.ref, text: readFileSync(chapterFile, 'utf8') };
    };

    // Case A: Classifier throws 503 after chapter is confirmed on disk -> goal still returns completed: true with data & receipt!
    const bodyA = 'Confirmed chapter body when classifier throws 503.\n';
    classifierMode = 'throw-503';
    const opA = await startChapterOp('op-post-tag-throw');
    const goalA = await nativeDialoguePorts.runNativeEnhancedGoal!(
      {
        ref: { operation: opA, goalKey: 'chapter-write:ch1' },
        family: 'write',
        role: 'dialogue-root',
        fields: [
          { name: 'title', type: 'string' },
          { name: 'content', type: 'string' },
        ],
        materials: [await observeChapterMaterial()],
        abort: controller.signal,
        validateSource: async () => {},
      },
      {
        readMaterial: async (source) => ({
          source,
          text: readFileSync(chapterFile, 'utf8'),
          complete: true,
        }),
        normal: async () => ({ kind: 'candidate', data: { title: '第一章 雾港', content: bodyA } }),
        executeTool: async () => {
          throw new Error('unused');
        },
        publish: async ({ data }) => {
          writeFileSync(chapterFile, String(data.content), 'utf8');
          return { metadata: { applied: true, chapterId: 'ch1', relativePath: 'chapters/ch1.md' } };
        },
        validatePublished: async ({ data }) => readFileSync(chapterFile, 'utf8') === data.content,
      },
    );
    expect(goalA.view.completed, inspect(goalA)).toBe(true);
    expect(goalA.view.publication).toBe('confirmed');
    expect(goalA.data).toEqual({ title: '第一章 雾港', content: bodyA });
    expect(goalA.receipt).toEqual({
      metadata: { applied: true, chapterId: 'ch1', relativePath: 'chapters/ch1.md' },
    });
    expect(readFileSync(chapterFile, 'utf8')).toBe(bodyA);

    // Case B: Classifier returns HTTP 500 privateFailure -> goal still returns completed: true with intact data & receipt!
    const bodyB = 'Confirmed chapter body when classifier returns HTTP 500.\n';
    classifierMode = 'http-500';
    const opB = await startChapterOp('op-post-tag-500');
    const goalB = await nativeDialoguePorts.runNativeEnhancedGoal!(
      {
        ref: { operation: opB, goalKey: 'chapter-write:ch1' },
        family: 'write',
        role: 'dialogue-root',
        fields: [
          { name: 'title', type: 'string' },
          { name: 'content', type: 'string' },
        ],
        materials: [await observeChapterMaterial()],
        abort: controller.signal,
        validateSource: async () => {},
      },
      {
        readMaterial: async (source) => ({
          source,
          text: readFileSync(chapterFile, 'utf8'),
          complete: true,
        }),
        normal: async () => ({ kind: 'candidate', data: { title: '第一章 雾港', content: bodyB } }),
        executeTool: async () => {
          throw new Error('unused');
        },
        publish: async ({ data }) => {
          writeFileSync(chapterFile, String(data.content), 'utf8');
          return { metadata: { applied: true, chapterId: 'ch1', relativePath: 'chapters/ch1.md' } };
        },
        validatePublished: async ({ data }) => readFileSync(chapterFile, 'utf8') === data.content,
      },
    );
    expect(goalB.view.completed, inspect(goalB)).toBe(true);
    expect(goalB.view.publication).toBe('confirmed');
    expect(goalB.data).toEqual({ title: '第一章 雾港', content: bodyB });

    // Case C: Classifier succeeds ('S2'/'V0') but receipt relativePath points to a missing file -> writeChapterTagSync pre-checks BEFORE atomicWriteFileSync so project.yaml is untouched and 0 drift occurs!
    classifierMode = 'ok-s2';
    const yamlBeforeSha = sha256(readFileSync(projectYamlFile, 'utf8'));
    const opC = await startChapterOp('op-post-tag-missing-file');
    const goalC = await nativeDialoguePorts.runNativeEnhancedGoal!(
      {
        ref: { operation: opC, goalKey: 'chapter-write:ch1' },
        family: 'write',
        role: 'dialogue-root',
        fields: [
          { name: 'title', type: 'string' },
          { name: 'content', type: 'string' },
        ],
        materials: [await observeChapterMaterial()],
        abort: controller.signal,
        validateSource: async () => {},
      },
      {
        readMaterial: async (source) => ({
          source,
          text: readFileSync(chapterFile, 'utf8'),
          complete: true,
        }),
        normal: async () => ({
          kind: 'candidate',
          data: {
            title: '第一章 雾港',
            content: 'In-memory candidate with missing relativePath.\n',
          },
        }),
        executeTool: async () => {
          throw new Error('unused');
        },
        publish: async () => ({
          metadata: {
            applied: true,
            chapterId: 'ch1',
            relativePath: 'chapters/unmaterialized-preview.md',
          },
        }),
        validatePublished: async () => true,
      },
    );
    expect(goalC.view.completed, inspect(goalC)).toBe(true);
    expect(sha256(readFileSync(projectYamlFile, 'utf8'))).toBe(yamlBeforeSha);
  });
});
