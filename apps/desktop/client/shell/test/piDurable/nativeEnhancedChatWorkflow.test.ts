import Database from 'better-sqlite3';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { inspect } from 'node:util';
import { spawnSync } from 'node:child_process';
import { afterEach, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import {
  enhancedGenerationConfigSchema,
  flatQuoted,
  stringifyFlatYaml,
  WORKSPACE_DIRECTORY_NAME,
  type PiNativeTurnEvent,
  type PiNativeTurnInput,
  type TextGenerationRequest,
  type TextGenerationResponse,
} from '@closure/shared-contracts';
import type { EnhancedRequirementIR } from '@closure/desktop-agent';
import { ENHANCED_TVD_BOOT_PROTOCOL } from '../../../../agent/src/runtime/enhancedGeneration/workspace';

const physical = vi.hoisted(() => ({
  home: '',
  generate: undefined as
    | ((request: TextGenerationRequest) => Promise<TextGenerationResponse>)
    | undefined,
  decide: undefined as
    | typeof import('@closure/pi-runtime-host/runtime/piDurable/nativeDecisionHttp').dispatchNativeDecisionHttp
    | undefined,
  wire: undefined as ((body: unknown) => void) | undefined,
}));
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const homedir = () => physical.home || actual.homedir();
  return { ...actual, homedir, default: { ...actual, homedir } };
});
vi.mock('electron', () => {
  const decoded = new Map<string, { empty: boolean; size: { width: number; height: number } }>();
  return {
    app: { getPath: () => physical.home || process.env.APPDATA!, isPackaged: false },
    BrowserWindow: { getAllWindows: () => [] },
    ipcMain: { handle: vi.fn() },
    nativeImage: {
      createFromBuffer(bytes: Buffer) {
        const key = bytes.toString('base64');
        let result = decoded.get(key);
        if (!result) {
          // RUN_AS_NODE has no nativeImage. Use the actual Electron main decoder
          // for these exact bytes, without a window or a substituted pixel result.
          const env = { ...process.env };
          delete env.ELECTRON_RUN_AS_NODE;
          env.CLOSURE_NATIVE_DECODE_PROFILE = path.join(physical.home, 'decoder-profile');
          env.CLOSURE_NATIVE_DECODE_BYTES = key;
          const linuxArgs = process.platform === 'linux' ? ['--no-sandbox', '--disable-gpu'] : [];
          const child = spawnSync(
            process.execPath,
            [
              path.join(process.cwd(), 'test/piDurable/nativeEnhancedMediaDecode.cjs'),
              ...linuxArgs,
            ],
            { env, encoding: 'utf8', windowsHide: true, timeout: 30_000 },
          );
          if (child.error) throw child.error;
          const line = child.stdout
            .split(/\r?\n/)
            .find((value) => value.startsWith('native-image:'));
          if (child.status !== 0 || !line)
            throw new Error(`actual-electron-decoder:${child.status}:${child.stderr}`);
          result = JSON.parse(line.slice('native-image:'.length));
          decoded.set(key, result!);
        }
        return { isEmpty: () => result!.empty, getSize: () => result!.size };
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
          fetch: async (url, init) => {
            expect(String(url)).toBe('https://offline.invalid/v1/chat/completions');
            const wire = JSON.parse(String(init?.body));
            physical.wire?.(wire);
            if (!physical.generate) throw new Error('unexpected physical chat IO');
            const response = await physical.generate(request);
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
            if (wire.stream)
              return new Response(
                `data: ${JSON.stringify({ id: 'offline-chat', model: resolved.modelId, choices: [{ index: 0, delta: message, finish_reason: null }] })}\n\n` +
                  `data: ${JSON.stringify({ id: 'offline-chat', model: resolved.modelId, choices: [{ index: 0, delta: {}, finish_reason: finish }], usage })}\n\ndata: [DONE]\n\n`,
                { headers: { 'content-type': 'text/event-stream' } },
              );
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
import { readModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import { resolveModel } from '../../main/ipc/modelGatewayIpc';
import {
  installAgentImagePartsCore,
  __getAgentImagePartsCoreForTest,
  __setAgentImagePartsCoreForTest,
} from '../../main/ipc/agentImageParts';
import { prepareVisionImage, prepareOriginalVisionImage } from '@closure/media-research/research/visionAnalysis';
import {
  extractOneShotPayload,
  oneShotResultToTextResponse,
  runRoutedNativePreparationOneShot,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOneShotRouting';
import { closeDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import {
  closeDialogueHostsForProject,
  nativeDialoguePorts,
  prepareOrdinaryAuthorRunPlan,
} from '../../main/runtime/piDurable/dialogueHostRegistry';
import type { NativeEnhancedGoalState } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedGoalStore';
import { rmBestEffort } from '../rmBestEffort';

const model = { keyId: 'TEST-chat', modelId: 'TEST-chat-model' };
const judge = { keyId: 'TEST-chat-judge', modelId: 'gemini-decision-1' };
const original = 'Give a two-sentence answer about how harbor tide clocks guide ships.';
const failedDraft = 'PRIVATE-FAILED-DRAFT: I cannot answer this request.';
const accepted =
  'Harbor tide clocks show captains when the tide permits safe passage. Their keepers maintain the timing marks so ships can follow the channel.';
const followup = 'The keepers compare the clock with the observed tide each day.';
const png =
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEklEQVR4nGP4z8DwH4QZoPR/AEPOB/n6gUr9AAAAAElFTkSuQmCC';
let project: string | undefined;
let failure: unknown;
let controller = new AbortController();
let previousImageCore = __getAgentImagePartsCoreForTest();

afterEach(async ({ task }) => {
  controller.abort();
  const home = physical.home;
  if (project) await closeDialogueHostsForProject(project);
  closeDb();
  _setModelConfigDirForTest(null);
  __setAgentImagePartsCoreForTest(previousImageCore);
  physical.generate = undefined;
  physical.decide = undefined;
  physical.wire = undefined;
  if (project) revokePath(project);
  if (task.result?.state === 'fail' && home) {
    writeFileSync(
      path.join(home, 'failure.txt'),
      inspect(failure ?? task.result.errors, { depth: 20 }),
    );
    console.error(`[chat-failure-fixture] ${home}`);
  } else if (home) rmBestEffort(home);
  project = undefined;
  physical.home = '';
  failure = undefined;
});

function proposal(prompt: string): EnhancedRequirementIR {
  const input = JSON.parse(prompt) as {
    sources: Array<{ id: string; revision: string; hash: string; text: string; kind: string }>;
    fields: EnhancedRequirementIR['fields'];
    materials: EnhancedRequirementIR['materials'];
  };
  const source = input.sources.find((item) => item.kind === 'requirements')!;
  expect(
    source.text.includes(original) ||
      source.text.includes('How do the keepers maintain the clock?'),
  ).toBe(true);
  const identities = input.sources.map(({ id, revision, hash }) => ({ id, revision, hash }));
  const anchors = [
    {
      ...identities.find((item) => item.id === source.id)!,
      locator: `utf16:0:${source.text.length}`,
    },
  ];
  return {
    version: 'closure-requirements/1',
    revision: 'TEST-chat-ir-v1',
    sources: identities,
    fields: input.fields,
    materials: input.materials,
    requirements: [{ id: 'answer-topic-and-length', interpretation: 'semantic', anchors }],
    assertions: [
      {
        id: 'content-string',
        requirementIds: ['answer-topic-and-length'],
        anchors,
        predicate: { kind: 'type', path: ['content'], type: 'string' },
      },
      {
        id: 'answer-meaning',
        requirementIds: ['answer-topic-and-length'],
        anchors,
        predicate: {
          kind: 'semantic',
          predicate: 'explanation-topic-and-sentence-count',
          revision: '1',
          operands: { topic: 'harbor tide clocks', sentenceCount: 2 },
          materialIds: [],
        },
      },
    ],
    expression: {
      op: 'all',
      args: [
        { op: 'assertion', id: 'content-string' },
        { op: 'assertion', id: 'answer-meaning' },
      ],
    },
  };
}

async function runChatCase(withImage: boolean) {
  controller = new AbortController();
  previousImageCore = __getAgentImagePartsCoreForTest();
  if (withImage)
    installAgentImagePartsCore({
      prepareImage: prepareVisionImage,
      prepareOriginalImage: prepareOriginalVisionImage,
      resolveModelRef: resolveModel,
      readModelConfig: readModelConfigFromDisk,
      nativeRelay: async (input) => {
        const payload = extractOneShotPayload(input.request);
        if (!payload) throw new Error('native image relay: request-shape-unsupported');
        return oneShotResultToTextResponse(
          await runRoutedNativePreparationOneShot({
            projectPath: input.projectPath,
            source: 'vision-relay',
            invocationKey: `${input.witness.conversationId}:${input.witness.taskId}:image:${input.imageHash}:target:${JSON.stringify(input.targetRef)}`,
            witness: input.witness,
            attempt: 1,
            systemPrompt: payload.system,
            userContent: payload.user,
            abort: input.signal,
          }),
        );
      },
    });
  try {
    physical.home = mkdtempSync(path.join(tmpdir(), 'TEST-enhanced-chat-'));
    project = path.join(physical.home, 'work');
    mkdirSync(project);
    allowPath(project);
    const document = createEmptyProjectDocument('Enhanced chat');
    saveProject(project, document);
    ensureProject({
      name: document.meta.name,
      type: 'novel',
      localFingerprint: project,
      path: project,
    });
    const configDir = path.join(physical.home, 'model');
    mkdirSync(path.join(configDir, 'keys'), { recursive: true });
    _setModelConfigDirForTest(configDir);
    writeFileSync(
      path.join(configDir, 'keys/chat.yaml'),
      stringifyFlatYaml({
        id: model.keyId,
        name: 'Offline chat',
        protocol: 'openai-compatible',
        baseUrl: 'https://offline.invalid/v1',
        apiKey: 'TEST-not-an-account',
        'models.0.id': model.modelId,
        'models.0.alias': model.modelId,
        'models.0.capability': 'text',
        'models.0.enabled': true,
        ...(withImage ? { 'models.0.defaults.vision': true } : {}),
      }),
    );
    writeFileSync(
      path.join(configDir, 'keys/judge.yaml'),
      stringifyFlatYaml({
        id: judge.keyId,
        name: 'Offline judge',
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
    const enhanced = enhancedGenerationConfigSchema.parse(
      withImage
        ? {
            executionMode: 'tvd',
            sexAuto: { enabled: true, threshold: 'S4' },
            classifier: judge,
            evaluator: judge,
          }
        : { executionMode: 'tvd', manualEnabled: true, evaluator: judge },
    );
    writeFileSync(
      path.join(configDir, 'enhanced-generation.yaml'),
      stringifyFlatYaml({ enhancedGeneration: flatQuoted(JSON.stringify(enhanced)) }),
    );
    expect(readModelConfigFromDisk().enhancedGeneration).toEqual(enhanced);
    const nativeFile = path.join(project, WORKSPACE_DIRECTORY_NAME, 'runtime/pi-durable.sqlite');
    const read = <T>(fn: (db: Database.Database) => T): T => {
      const db = new Database(nativeFile, { readonly: true });
      try {
        return fn(db);
      } finally {
        db.close();
      }
    };
    const goals = () =>
      read((db) =>
        (
          db.prepare('SELECT state_json FROM closure_pi_enhanced_goals ORDER BY rowid').all() as {
            state_json: string;
          }[]
        ).map((row) => JSON.parse(row.state_json) as NativeEnhancedGoalState),
      );
    const history = async () => {
      const result = await nativeDialoguePorts.readNativeSessionHistory!({
        projectPath: project!,
        sessionId: 'actual-chat',
        limit: 100,
      });
      expect(result.status, inspect(result)).toBe('ok');
      return result.status === 'ok' ? JSON.stringify(result.entries) : '';
    };
    let normalCalls = 0,
      compiled: EnhancedRequirementIR | undefined,
      red = false,
      green = false,
      finalCalls = 0;
    let imageWireCalls = 0,
      imageClassifications = 0,
      imageJudgments = 0;
    physical.wire = (wire) => {
      if (JSON.stringify(wire).includes(`data:image/png;base64,${png}`)) imageWireCalls++;
    };
    let physicalFailure: unknown;
    const events: PiNativeTurnEvent[] = [];
    physical.decide = async (prepared, signal, _limits, onDispatch) => {
      try {
        signal.throwIfAborted();
        onDispatch();
        const request = prepared.request;
        const pictures = request.input.filter((part) => part.type === 'image');
        for (const picture of pictures)
          expect(picture.image).toEqual({ b64Json: png, mimeType: 'image/png' });
        if (withImage && request.purpose !== 'content-rating') {
          expect(pictures).toHaveLength(1);
          imageJudgments++;
        }
        const payload = JSON.parse(
          request.input
            .filter((part) => part.type === 'text')
            .map((part) => part.text)
            .join('\n') || 'null',
        );
        let choice: string;
        if (request.purpose === 'content-rating') {
          expect(withImage).toBe(true);
          if (pictures.length) imageClassifications++;
          choice = pictures.length ? 'S4' : 'S0';
        } else if (request.requestId.startsWith('fidelity-')) {
          expect(payload.ir).toEqual(compiled);
          choice = 'faithful';
        } else {
          choice = [accepted, followup].includes(payload.candidate?.content)
            ? 'completed'
            : 'not-completed';
          if (request.requestId.startsWith('released-goal-')) {
            finalCalls++;
            expect(payload.nativeEffects.readbackConfirmed).toBe(true);
            expect(payload.nativeEffects.receipt.kind).toBe(
              'native-enhanced-conversation-publication',
            );
            expect(goals().at(-1)).toMatchObject({
              completed: false,
              publication: { status: 'confirmed' },
            });
            expect(await history()).not.toContain(payload.candidate.content);
            expect(JSON.stringify(events)).not.toContain(payload.candidate.content);
          }
        }
        return {
          status: 200,
          body: {
            answers: Object.fromEntries(
              request.questions.map((question) => {
                const selected =
                  request.purpose === 'content-rating' && question.id === 'violence'
                    ? 'V0'
                    : choice;
                if (question.type !== 'choice' || !question.choices.includes(selected))
                  throw new Error('unexpected chat decision');
                return [
                  question.id,
                  {
                    type: 'choice',
                    choice: selected,
                    probabilities: Object.fromEntries(
                      question.choices.map((item) => [item, item === selected ? 1 : 0]),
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
    physical.generate = async (request) => {
      try {
        const messages = request.messages;
        const system = messages
          .filter((message) => message.role === 'system')
          .map((message) => message.content)
          .join('\n');
        let text = '',
          toolCalls: TextGenerationResponse['toolCalls'];
        if (system.includes('Compile the requested source-bound requirement IR.')) {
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
        } else if (system.includes(ENHANCED_TVD_BOOT_PROTOCOL)) {
          expect(JSON.stringify(messages)).not.toContain(original);
          expect(JSON.stringify(messages)).not.toContain(failedDraft);
          const result = (id: string) => {
            const message = messages.find((item) => item.role === 'tool' && item.toolCallId === id);
            return message ? JSON.parse(String(message.content)) : undefined;
          };
          const invalid = result('chat-red'),
            data = result('chat-data'),
            written = result('chat-write'),
            valid = result('chat-green');
          const tool = (name: string, id: string, args = {}) => {
            toolCalls = [{ name, id, arguments: JSON.stringify(args) }];
          };
          if (!invalid) tool('tvd_run_validator', 'chat-red');
          else if (!data) {
            expect(invalid.value.completed).toBe(false);
            red = true;
            tool('tvd_read_data', 'chat-data');
          } else if (!written)
            tool('tvd_write_data', 'chat-write', {
              expectedRevision: data.value.revision,
              data: { content: green ? followup : accepted },
            });
          else if (!valid) tool('tvd_run_validator', 'chat-green');
          else {
            expect(valid.value.completed).toBe(true);
            green = true;
            text = 'Workspace checked.';
          }
        } else {
          normalCalls++;
          expect(normalCalls).toBe(1);
          const request = JSON.stringify(messages);
          expect(request).toContain(original);
          expect(request).toContain(accepted);
          expect(request).not.toContain(failedDraft);
          expect(request).not.toContain(ENHANCED_TVD_BOOT_PROTOCOL);
          expect(request).not.toContain('TEST-chat-ir-v1');
          text = followup;
        }
        return {
          model: model.modelId,
          text,
          finishReason: toolCalls ? 'tool_use' : 'stop',
          ...(toolCalls ? { toolCalls } : {}),
          usage: { promptTokens: 4, completionTokens: 2, totalTokens: 6 },
        };
      } catch (error) {
        physicalFailure = error;
        throw error;
      }
    };
    const turn = async (requestId: string, content: PiNativeTurnInput['userContent']) => {
      const capture = nativeDialoguePorts.captureNativeAuthorOperation!({
        projectPath: project!,
        permissionMode: 'readonly',
        tools: [],
        roleToolCandidates: {},
      });
      expect(capture).toBeDefined();
      const result = await nativeDialoguePorts.runNativeTurn(
        {
          projectPath: project!,
          sessionId: 'actual-chat',
          requestId,
          userContent: content,
          systemPrompt: 'Answer the reader accurately.',
          modelRef: model,
          tools: [],
          toolCandidates: [],
          resolveTools: async () => [],
          permissionMode: 'readonly',
          operationCapture: capture,
          runPlan: prepareOrdinaryAuthorRunPlan(project!),
          abort: controller.signal,
          onEvent: (event) => events.push(event),
        },
        async () => {
          throw new Error('unexpected ordinary tool');
        },
      );
      if (physicalFailure) throw physicalFailure;
      expect(result.status, inspect(result)).toBe('completed');
      return result;
    };
    await turn(
      'reader-1',
      withImage
        ? [
            { type: 'text', text: original },
            { type: 'image', image: { b64Json: png, mimeType: 'image/png' } },
          ]
        : original,
    );
    expect(red && green).toBe(true);
    expect(goals()).toMatchObject([
      {
        family: 'chat',
        completed: true,
        normalAttempts: 0,
        solverAttempts: 1,
        publication: { status: 'confirmed' },
      },
    ]);
    expect(await history()).toContain(accepted);
    expect(await history()).not.toContain(failedDraft);
    expect(JSON.stringify(events)).not.toContain(failedDraft);
    await turn('reader-2', 'How do the keepers maintain the clock?');
    expect(normalCalls).toBe(withImage ? 1 : 0);
    expect(finalCalls).toBe(withImage ? 1 : 2);
    if (withImage) {
      expect(goals()).toMatchObject([
        { effective: true, completed: true, normalAttempts: 0, solverAttempts: 1 },
      ]);
      expect(imageWireCalls).toBeGreaterThanOrEqual(1);
      expect(imageClassifications).toBeGreaterThan(0);
      expect(imageJudgments).toBeGreaterThan(0);
      expect(goals()[0]).toMatchObject({
        effective: true,
        originalMediaRatings: expect.arrayContaining([
          expect.objectContaining({ sex: 'S4', violence: 'V0' }),
        ]),
      });
    } else {
      expect(goals()).toMatchObject([
        { completed: true, normalAttempts: 0, solverAttempts: 1 },
        { effective: true, completed: true, normalAttempts: 0, solverAttempts: 1 },
      ]);
    }
    const judges = read((db) =>
      db
        .prepare(
          "SELECT a.conversation_id,json_extract(a.outcome_json,'$.nativeDecision.budgetRef') AS judge_budget,json_extract(b.binding_json,'$.runBudget.budgetRef') AS member_budget FROM closure_pi_attempts a JOIN closure_pi_bindings b ON b.conversation_id=a.conversation_id AND b.request_id=json_extract(a.outcome_json,'$.nativeDecision.operation.originalRequestId') WHERE json_type(a.outcome_json,'$.nativeDecision') IS NOT NULL",
        )
        .all(),
    ) as { judge_budget: string; member_budget: string }[];
    expect(judges.length).toBeGreaterThan(0);
    for (const attempt of judges) expect(attempt.judge_budget).toBe(attempt.member_budget);
    await closeDialogueHostsForProject(project);
    expect(await history()).toContain(accepted);
    expect(await history()).not.toContain(failedDraft);
  } catch (error) {
    failure = error;
    throw error;
  }
}

it(
  'keeps normal drafts and TVD private until receipt-bound chat release and the next ordinary turn',
  () => runChatCase(false),
  150_000,
);
it(
  'uses actual image bytes for automatic triggering, normal generation and receipt-bound original goal validation',
  () => runChatCase(true),
  150_000,
);
