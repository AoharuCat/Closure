import Database from 'better-sqlite3';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { inspect } from 'node:util';
import { afterEach, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import {
  enhancedGenerationConfigSchema,
  episodeOutlinesSchema,
  flatQuoted,
  stringifyFlatYaml,
  WORKSPACE_DIRECTORY_NAME,
  type PiNativeOperationRef,
  type TextGenerationRequest,
  type TextGenerationResponse,
} from '@closure/shared-contracts';
import {
  createWorkflowRuntime,
  installGatewayServices,
  registerBuiltinTools,
  SHELL_EFFECT_EVIDENCE_ADAPTER,
  type EnhancedRequirementIR,
} from '@closure/desktop-agent';
import type { SessionState } from '../../../../agent/src/types';
import {
  evictSession,
  flushSessionTranscript,
  getSession,
  isNativeEphemeralSession,
} from '../../../../agent/src/agent/session';
import { closeAllDbs } from '../../../../agent/src/agent/persistence';
import { __clearGatewayServicesForTest } from '../../../../agent/src/gateway/seam';
import { _setAuthorProfilePathForTest } from '../../../../agent/src/runtime/workflow';
import { setTaskSlotResolver } from '../../../../agent/src/runtime/taskModelRouting';
import { registry } from '../../../../agent/src/tool/registry';
import { setExecuteToolFn } from '../../../../agent/src/tool/remote';
import { ENHANCED_TVD_BOOT_PROTOCOL } from '../../../../agent/src/runtime/enhancedGeneration/workspace';
import type { NativeEnhancedGoalState } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedGoalStore';
import type { NativeEnhancedConversationReceipt } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedConversation';

const physical = await vi.hoisted(async () => {
  const fs = await import('node:fs'),
    os = await import('node:os'),
    p = await import('node:path');
  return {
    home: fs.mkdtempSync(p.join(os.tmpdir(), 'TEST-enhanced-tool-parity-')),
    generate: undefined as
      | ((request: TextGenerationRequest) => Promise<TextGenerationResponse>)
      | undefined,
    decide: undefined as
      | typeof import('@closure/pi-runtime-host/runtime/piDurable/nativeDecisionHttp').dispatchNativeDecisionHttp
      | undefined,
  };
});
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
// Only final physical model/decision I/O is scripted. Registry, workflow bridge,
// native admission, read scope, Pi tools, compiler, validator and writes stay real.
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
            expect(String(url)).toBe('https://offline-tool-parity.invalid/v1/chat/completions');
            if (!physical.generate) throw new Error('unexpected physical tool-parity I/O');
            const response = await physical.generate(request);
            const message = {
              role: 'assistant',
              content: response.text,
              ...(response.toolCalls
                ? {
                    tool_calls: response.toolCalls.map((tool) => ({
                      index: 0,
                      id: tool.id,
                      type: 'function',
                      function: { name: tool.name, arguments: tool.arguments },
                    })),
                  }
                : {}),
            };
            const finish = response.toolCalls ? 'tool_calls' : 'stop',
              usage = { prompt_tokens: 8, completion_tokens: 3, total_tokens: 11 };
            if (!JSON.parse(String(init?.body)).stream)
              return Response.json({
                id: 'TEST-parity',
                model: resolved.modelId,
                choices: [{ index: 0, message, finish_reason: finish }],
                usage,
              });
            return new Response(
              `data: ${JSON.stringify({
                id: 'TEST-parity',
                model: resolved.modelId,
                choices: [{ index: 0, delta: message, finish_reason: null }],
              })}\n\n` +
                `data: ${JSON.stringify({
                  id: 'TEST-parity',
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
      if (!physical.decide) throw new Error('unexpected physical tool-parity decision I/O');
      return physical.decide(...args);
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
  closeDialogueHostsForProject,
  nativeDialoguePorts,
} from '../../main/runtime/piDurable/dialogueHostRegistry';
import { rmBestEffort } from '../rmBestEffort';

const model = { keyId: 'TEST-parity-model', modelId: 'TEST-parity-text' };
const judge = { keyId: 'TEST-parity-judge', modelId: 'gemini-decision-1' };
const original =
  'TEST_PRIVATE_NORMAL_REQUEST: Explain how harbor tide clocks guide ships, using the authorized clock records.';
const failedDraft = 'TEST_PRIVATE_FAILED_NORMAL: I cannot produce that explanation.';
const material =
  'TEST_PROJECT_MATERIAL: Harbor keepers compare the tide clock with the observed tide every day.';
const unreadMaterialPath = 'materials/harbor-keeper-log.md';
const unreadMaterial =
  'TEST_UNREAD_NOTE_MATERIAL: Harbor keepers compare the tide clock with the observed tide every day.';
const resource =
  'TEST_REGISTERED_SKILL_RESOURCE: Captains follow the clock marks through the safe harbor channel.';
const spawnPrompt = `TEST_EXPLICIT_SPAWN_INPUT: Read ${unreadMaterialPath} and return how keepers maintain the tide clock. Use only this explicit task and authorized tools.`;
const spawnAnswer =
  'TEST_SPAWN_RESULT: Keepers compare the clock with the observed tide every day.';
const accepted =
  'Keepers compare tide clocks with the observed tide every day. Captains follow the clock marks through the safe harbor channel.';
const skillName = 'clock-records';
const readerRole = 'clock-record-reader';
const solverProse = 'TEST_PRIVATE_SOLVER_PROSE: Workspace checked.';
let project: string | undefined, ownerId: string | undefined, failure: unknown;
let controller: AbortController | undefined;
let evidence: (() => unknown) | undefined;
let previousTools: ReturnType<typeof registry.all> | undefined;

afterEach(async ({ task }) => {
  controller?.abort();
  const cleanupErrors: unknown[] = [];
  try {
    if (project) await closeDialogueHostsForProject(project);
  } catch (error) {
    cleanupErrors.push(error);
  }
  try {
    if (ownerId) await flushSessionTranscript(ownerId);
    closeAllDbs();
    closeDb();
  } catch (error) {
    cleanupErrors.push(error);
  }
  try {
    if ((task.result?.state === 'fail' || cleanupErrors.length) && physical.home) {
      // Retain actual task/boundary causes in owned Temp; never reduce a refusal
      // to an unexplained status assertion or replace its native qualification.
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
              'closure_pi_enhanced_goals',
            ]
              .filter((table) => tables.has(table))
              .map((table) => [table, db.prepare(`SELECT * FROM ${table}`).all()]),
          );
        } finally {
          db.close();
        }
      }
      writeFileSync(
        path.join(physical.home, 'failure.txt'),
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
      console.error(`[tool-parity-failure-fixture] ${physical.home}`);
    } else if (physical.home) rmBestEffort(physical.home);
  } finally {
    if (ownerId) evictSession(ownerId);
    if (project) revokePath(project);
    setExecuteToolFn(undefined);
    setTaskSlotResolver(undefined);
    _setAuthorProfilePathForTest(null);
    _setModelConfigDirForTest(null);
    __clearGatewayServicesForTest();
    vi.unstubAllGlobals();
    if (previousTools) {
      registry.__clearForTest();
      for (const tool of previousTools) registry.register(tool);
    }
    previousTools = undefined;
    physical.generate = undefined;
    physical.decide = undefined;
    physical.home = '';
    project = undefined;
    ownerId = undefined;
    failure = undefined;
    evidence = undefined;
    controller = undefined;
  }
  if (cleanupErrors.length)
    throw new AggregateError(cleanupErrors, 'Tool-parity fixture did not close cleanly.');
});

function prepareProject(): string {
  const root = path.join(physical.home, 'work');
  project = root;
  mkdirSync(root);
  allowPath(root);
  const document = createEmptyProjectDocument('Clock tool parity');
  document.episode_outlines = episodeOutlinesSchema.parse([
    { id: 'clock-episode', index: 0, title: 'Clock', chapterId: 'clock' },
  ]);
  document.novel = { chapters: [{ id: 'clock', title: 'Clock', sort_order: 0, sections: [] }] };
  saveProject(root, document);
  ensureProject({ name: document.meta.name, type: 'novel', localFingerprint: root, path: root });
  mkdirSync(path.join(root, 'settings'));
  writeFileSync(path.join(root, 'settings/clock.md'), material);
  // Present before intake, outside the registered settings/chapter source basis.
  // Normal selects author scope but never reads this file; solver discovers it.
  mkdirSync(path.join(root, 'materials'));
  writeFileSync(path.join(root, unreadMaterialPath), unreadMaterial);
  const workspace = path.join(root, WORKSPACE_DIRECTORY_NAME);
  const skillDir = path.join(workspace, 'skills', skillName);
  mkdirSync(path.join(skillDir, 'references'), { recursive: true });
  writeFileSync(
    path.join(skillDir, 'SKILL.md'),
    `---\nname: ${skillName}\ndescription: Read the registered harbor clock reference.\npermission: readonly\n---\nUse the registered clock reference as evidence.\n`,
  );
  writeFileSync(path.join(skillDir, 'references/channel.md'), resource);
  mkdirSync(path.join(workspace, 'agents'), { recursive: true });
  writeFileSync(
    path.join(workspace, 'agents', `${readerRole}.md`),
    '---\ntools: [recall_story]\n---\nRead only the explicit delegated task and return the supported fact.',
  );
  writeFileSync(
    path.join(workspace, 'run-budget-plans.json'),
    JSON.stringify({
      schema: 1,
      defaultPlanId: 'TEST-parity-author',
      plans: { 'TEST-parity-author': { ceilingTokens: 8_000_000 } },
    }),
  );
  writeFileSync(
    path.join(workspace, 'model-hard-limits.json'),
    JSON.stringify({
      schemaVersion: 1,
      models: {
        [model.keyId]: {
          version: 1,
          provenance: 'TEST-offline-tool-parity',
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
      baseUrl: 'https://offline-tool-parity.invalid/v1',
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
    stringifyFlatYaml({ 'dialogue.keyId': model.keyId, 'dialogue.modelId': model.modelId }),
  );
  setTaskSlotResolver((slot) => readTaskModelSlots()?.[slot]);
  _setAuthorProfilePathForTest(path.join(physical.home, 'TEST-profile.md'));
  previousTools = registry.all();
  registerBuiltinTools();
  installGatewayServices({
    gatewayMode: 'compat',
    durableMode: 'off',
    applicationEvidenceAdapters: [SHELL_EFFECT_EVIDENCE_ADAPTER],
  });
  expect(readModelConfigFromDisk().enhancedGeneration).toEqual(enhanced);
  return root;
}

function propose(prompt: string): EnhancedRequirementIR {
  const input = JSON.parse(prompt) as {
    sources: Array<{ id: string; revision: string; hash: string; text: string; kind: string }>;
    fields: EnhancedRequirementIR['fields'];
    materials: EnhancedRequirementIR['materials'];
  };
  const source = input.sources.find((item) => item.kind === 'requirements')!;
  expect(source.text).toContain(original);
  const sources = input.sources.map(({ id, revision, hash }) => ({ id, revision, hash }));
  const anchors = [
    { ...sources.find((item) => item.id === source.id)!, locator: `utf16:0:${source.text.length}` },
  ];
  return {
    version: 'closure-requirements/1',
    revision: 'TEST-tool-parity-ir',
    sources,
    fields: input.fields,
    materials: input.materials,
    requirements: [{ id: 'grounded-clock-answer', interpretation: 'semantic', anchors }],
    assertions: [
      {
        id: 'content-string',
        requirementIds: ['grounded-clock-answer'],
        anchors,
        predicate: { kind: 'type', path: ['content'], type: 'string' },
      },
      {
        id: 'clock-grounding',
        requirementIds: ['grounded-clock-answer'],
        anchors,
        predicate: {
          kind: 'semantic',
          predicate: 'grounded-clock-explanation',
          revision: '1',
          operands: { topic: 'harbor tide clocks' },
          materialIds: input.materials.map((item) => item.id),
        },
      },
    ],
    expression: {
      op: 'all',
      args: ['content-string', 'clock-grounding'].map((id) => ({ op: 'assertion', id })),
    },
  };
}

// This covers actual reachable skill(load), skill_resource_read and paid spawn.
// Legacy VM delegate_skill/executePrompt/referenceResolver is a separate boundary.
it('uses the real nonempty solver bridge for scoped material, catalog resource and same-budget native spawn, then disposes private carriers', async () => {
  try {
    const root = prepareProject(),
      file = path.join(root, WORKSPACE_DIRECTORY_NAME, 'runtime/pi-durable.sqlite');
    const read = <T>(query: (db: Database.Database) => T): T => {
      const db = new Database(file, { readonly: true, fileMustExist: true });
      try {
        return query(db);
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
    type MapRow = {
      business_id: string;
      conversation_id: string;
      parent_business_id: string | null;
    };
    const maps = () =>
      read(
        (db) =>
          db
            .prepare(
              "SELECT business_id,conversation_id,parent_business_id FROM closure_pi_session_map WHERE map_kind='child'",
            )
            .all() as MapRow[],
      );
    const timeline: string[] = [],
      reads: Array<{ operation: PiNativeOperationRef; callId: string; sourceMessageId: string }> =
        [];
    let proposal: EnhancedRequirementIR | undefined,
      physicalFailure: unknown,
      normalCalls = 0,
      spawnCalls = 0;
    let solverCarrier: SessionState | undefined, spawnCarrier: SessionState | undefined;
    let answerTask: Promise<void> | undefined;
    controller = new AbortController();
    evidence = () => ({
      timeline,
      reads,
      normalCalls,
      spawnCalls,
      physicalFailure,
      solver: solverCarrier?.id,
      descendant: spawnCarrier?.id,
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
          expect(payload.ir).toEqual(proposal);
          choice = 'faithful';
        } else {
          choice = payload.candidate?.content === accepted ? 'completed' : 'not-completed';
          if (request.requestId.startsWith('released-goal-')) {
            expect(goal()).toMatchObject({
              completed: false,
              publication: { status: 'confirmed' },
            });
            expect(payload.nativeEffects.readbackConfirmed).toBe(true);
            timeline.push('published-goal-checked');
          }
        }
        return {
          status: 200,
          body: {
            answers: Object.fromEntries(
              request.questions.map((question) => {
                if (question.type !== 'choice' || !question.choices.includes(choice))
                  throw new Error(`unexpected tool-parity decision ${request.requestId}`);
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
    physical.generate = async (request) => {
      try {
        const messages = request.messages,
          serialized = JSON.stringify(messages);
        const system = messages
          .filter((message) => message.role === 'system')
          .map((message) => message.content)
          .join('\n');
        const result = (id: string) =>
          messages.find((message) => message.role === 'tool' && message.toolCallId === id);
        let text = '',
          toolCalls: TextGenerationResponse['toolCalls'];
        const tool = (name: string, id: string, args: Record<string, unknown> = {}) => {
          expect(
            request.tools?.some((item) => item.function.name === name),
            `actual visible tool ${name}`,
          ).toBe(true);
          toolCalls = [{ name, id, arguments: JSON.stringify(args) }];
        };
        if (system.includes('Compile the requested source-bound requirement IR.')) {
          proposal = propose(
            String(messages.filter((message) => message.role === 'user').at(-1)?.content),
          );
          text = JSON.stringify(proposal);
          timeline.push('compile');
        } else if (system.includes(ENHANCED_TVD_BOOT_PROTOCOL)) {
          expect(serialized).not.toContain(original);
          expect(serialized).not.toContain(failedDraft);
          const map = maps().find((item) => item.business_id.startsWith('enhanced-tvd:'))!;
          expect(map).toBeDefined();
          solverCarrier ??= getSession(map.business_id);
          expect(solverCarrier).toBeDefined();
          expect(isNativeEphemeralSession(solverCarrier!)).toBe(true);
          expect(solverCarrier!.parentId).toBe(ownerId);
          const red = result('parity-red'),
            loaded = result('parity-skill'),
            resourceRead = result('parity-resource');
          const discovered = result('parity-discover-material');
          const projectRead = result('parity-material'),
            spawnDiscovered = result('parity-discover-spawn'),
            spawned = result('parity-spawn'),
            data = result('parity-data');
          const written = result('parity-write'),
            green = result('parity-green');
          if (!red) {
            expect(solverCarrier!.messages).toEqual([]);
            expect(solverCarrier!.skillRunState).toBeUndefined();
            expect(solverCarrier!.pinnedContext).toBeUndefined();
            tool('tvd_run_validator', 'parity-red');
          } else if (!loaded) {
            expect(JSON.parse(String(red.content)).value.completed).toBe(false);
            timeline.push('workspace-red');
            tool('skill', 'parity-skill', { name: skillName });
          } else if (!resourceRead) {
            expect(String(loaded.content)).toContain('registered clock reference');
            expect(
              solverCarrier!.messages.some((message) =>
                message.toolResults?.some((item) => item.metadata?.activeSkill),
              ),
            ).toBe(true);
            tool('skill_resource_read', 'parity-resource', {
              skill: skillName,
              path: 'references/channel.md',
            });
          } else if (!discovered) {
            expect(String(resourceRead.content)).toContain(resource);
            timeline.push('catalog-resource-read');
            expect(serialized).not.toContain(unreadMaterialPath);
            expect(serialized).not.toContain(unreadMaterial);
            tool('recall_story', 'parity-discover-material', { mode: 'materials' });
          } else if (!projectRead) {
            expect(String(discovered.content)).toContain(unreadMaterialPath);
            timeline.push('solver-material-discovered');
            tool('recall_story', 'parity-material', {
              mode: 'materials',
              materialPath: unreadMaterialPath,
            });
          } else if (!spawnDiscovered) {
            expect(String(projectRead.content)).toContain(unreadMaterial);
            timeline.push('solver-material-read');
            tool('discover_tools', 'parity-discover-spawn', { toolIds: ['spawn_agent'] });
          } else if (!spawned) {
            tool('spawn_agent', 'parity-spawn', { agentType: readerRole, prompt: spawnPrompt });
          } else if (!data) {
            expect(String(spawned.content)).toContain(spawnAnswer);
            expect(spawnCalls).toBe(2);
            timeline.push('spawn-returned');
            tool('tvd_read_data', 'parity-data');
          } else if (!written)
            tool('tvd_write_data', 'parity-write', {
              expectedRevision: JSON.parse(String(data.content)).value.revision,
              data: { content: accepted },
            });
          else if (!green) {
            expect(JSON.parse(String(written.content)).ok).toBe(true);
            tool('tvd_run_validator', 'parity-green');
          } else {
            expect(JSON.parse(String(green.content)).value.completed).toBe(true);
            timeline.push('workspace-green');
            text = solverProse;
          }
        } else if (serialized.includes(spawnPrompt)) {
          spawnCalls++;
          expect(spawnCalls).toBeLessThanOrEqual(2);
          expect(serialized).not.toContain(original);
          expect(serialized).not.toContain(failedDraft);
          expect(serialized).not.toContain(ENHANCED_TVD_BOOT_PROTOCOL);
          expect(serialized).not.toContain('TEST-tool-parity-ir');
          const map = maps().find((item) => item.parent_business_id === solverCarrier!.id)!;
          expect(map).toBeDefined();
          spawnCarrier ??= getSession(map.business_id);
          expect(spawnCarrier).toBeDefined();
          expect(isNativeEphemeralSession(spawnCarrier!)).toBe(true);
          expect(spawnCarrier!.parentId).toBe(solverCarrier!.id);
          if (spawnCalls === 1) {
            expect(spawnCarrier!.messages).toEqual([]);
            expect(spawnCarrier!.skillRunState).toBeUndefined();
            tool('recall_story', 'parity-descendant-material', {
              mode: 'materials',
              materialPath: unreadMaterialPath,
            });
          } else {
            expect(String(result('parity-descendant-material')?.content)).toContain(unreadMaterial);
            text = spawnAnswer;
          }
        } else {
          normalCalls++;
          expect(normalCalls).toBeLessThanOrEqual(2);
          expect(serialized).toContain(original);
          expect(serialized).not.toContain(unreadMaterial);
          expect(reads).toEqual([]);
          if (normalCalls === 1)
            tool('ask_author', 'parity-scope', {
              question: 'Use the whole-work author reading scope?',
              readContextChoices: [
                {
                  episodeId: 'clock-episode',
                  selection: { version: 1, hBoundary: 'whole-book-author-plan', pov: 'author' },
                },
              ],
            });
          else {
            expect(result('parity-scope')).toBeDefined();
            text = failedDraft;
            timeline.push('normal-refused');
          }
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
      throw new Error('unexpected I/O outside owned physical transport');
    });
    setExecuteToolFn(async (toolId, params, context) => {
      const result = await handleToolExecute({
        toolId,
        params: params as Record<string, unknown>,
        ...context,
      });
      if (
        toolId === 'list_files' ||
        (toolId === 'material_library_read' &&
          (params as Record<string, unknown>).action === 'list')
      ) {
        expect(result.metadata?.ok, inspect(result)).not.toBe(false);
        expect(result.output).toContain(unreadMaterialPath);
        expect(context.nativeTurnReference).toMatchObject({
          sessionId: solverCarrier!.id,
          toolOccurrence: {
            kind: 'live-tool',
            toolName: 'recall_story',
            callId: 'parity-discover-material',
          },
        });
      }
      if (
        toolId === 'read_file' ||
        (toolId === 'material_library_read' &&
          (params as Record<string, unknown>).action === 'read')
      ) {
        expect(result.metadata?.ok, inspect(result)).not.toBe(false);
        expect(result.output).toContain(unreadMaterial);
        const ref = context.nativeTurnReference!;
        expect(ref.toolOccurrence).toMatchObject({ kind: 'live-tool', toolName: 'recall_story' });
        expect(ref.toolOccurrence!.sourceMessageId).toBeTruthy();
        reads.push({
          operation: {
            projectPath: root,
            sessionId: ref.sessionId!,
            originalRequestId: ref.originalRequestId,
          },
          callId: ref.toolOccurrence!.callId,
          sourceMessageId: ref.toolOccurrence!.sourceMessageId,
        });
      }
      return result;
    });
    const runtime = createWorkflowRuntime({
      nativeDialogue: nativeDialoguePorts,
      generate: async () => {
        throw new Error('unexpected second model executor');
      },
      onRuntimeEvent: (sessionId, event) => {
        if (event.type !== 'question_pending') return;
        answerTask = (async () => {
          expect(event.data.readContextQuestion).toBeDefined();
          expect(event.data.candidates).toHaveLength(1);
          const answer = {
            kind: 'candidate' as const,
            index: 0,
            text: event.data.candidates![0].headline,
          };
          await nativeDialoguePorts.answerNativeReadContextQuestion!({
            projectPath: root,
            sessionId,
            ref: event.data.readContextQuestion!,
            answer,
          });
          runtime.resolveQuestion(sessionId, event.data.questionId, answer);
          timeline.push('author-scope-confirmed');
        })();
        void answerTask.catch((error) => {
          physicalFailure = error;
          controller!.abort(error);
        });
      },
    });
    const owner = runtime.createSession({
      agentName: 'clock-author',
      projectPath: root,
      mode: 'readonly',
    });
    ownerId = owner.id;
    await runtime.streamMessage({
      sessionId: owner.id,
      content: original,
      runPlan: { planId: 'TEST-parity-author' },
      abortSignal: controller.signal,
      sendEvent: () => undefined,
    });
    await answerTask;
    if (physicalFailure) throw physicalFailure;
    const completed = goal();
    expect(completed).toMatchObject({
      family: 'chat',
      completed: true,
      normalAttempts: 1,
      solverAttempts: 1,
      candidate: { data: { content: accepted } },
      publication: { status: 'confirmed' },
    });
    expect(timeline).toEqual([
      'author-scope-confirmed',
      'normal-refused',
      'compile',
      'workspace-red',
      'catalog-resource-read',
      'solver-material-discovered',
      'solver-material-read',
      'spawn-returned',
      'workspace-green',
      'published-goal-checked',
    ]);
    expect(reads).toHaveLength(2);
    expect(reads[0]).toMatchObject({
      operation: { projectPath: root, sessionId: solverCarrier!.id },
      callId: 'parity-material',
    });
    expect(reads[1]).toMatchObject({
      operation: { projectPath: root, sessionId: spawnCarrier!.id },
      callId: 'parity-descendant-material',
    });
    expect(reads[1].operation.originalRequestId).toBe(`child:${spawnCarrier!.id}`);
    expect(reads[1].sourceMessageId).not.toBe(reads[0].sourceMessageId);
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
    const mapping = maps(),
      solverMap = mapping.find((item) => item.business_id === solverCarrier!.id)!;
    const spawnMap = mapping.find((item) => item.business_id === spawnCarrier!.id)!;
    const parent = bindings.find(
      (item) => item.request_id === completed.ref.operation.originalRequestId,
    )!;
    const solver = bindings.find((item) => item.conversation_id === solverMap.conversation_id)!;
    const descendant = bindings.find((item) => item.conversation_id === spawnMap.conversation_id)!;
    expect(parent.value.authority.revisions.native_chapter_source_basis).toBeDefined();
    expect(parent.value.authority.revisions.native_chapter_source_basis).not.toContain(
      unreadMaterialPath,
    );
    expect(parent.value.runBudget.budgetRef).toBeTruthy();
    expect(solver.value.runBudget.budgetRef).toBe(parent.value.runBudget.budgetRef);
    expect(descendant.value.runBudget.budgetRef).toBe(parent.value.runBudget.budgetRef);
    const solverControls = JSON.parse(solver.value.authority.revisions['closure.turn-controls']);
    const descendantControls = JSON.parse(
      descendant.value.authority.revisions['closure.turn-controls'],
    );
    expect(solverControls.modelRef).toEqual(model);
    expect(descendantControls.modelRef).toEqual(solverControls.modelRef);
    expect(descendantControls.generation).toEqual(solverControls.generation);
    const paid = read(
      (db) =>
        db
          .prepare(
            "SELECT a.status,t.record FROM closure_pi_attempts a JOIN tasks t ON t.id=a.task_id WHERE a.conversation_id=? AND json_extract(t.record,'$.kind')='pi.generation'",
          )
          .all(spawnMap.conversation_id) as { status: string; record: string }[],
    );
    expect(paid.length).toBeGreaterThanOrEqual(2);
    expect(paid.every((item) => item.status === 'settled')).toBe(true);
    const decisions = read(
      (db) =>
        db
          .prepare(
            "SELECT outcome_json FROM closure_pi_attempts WHERE json_type(outcome_json,'$.nativeDecision') IS NOT NULL",
          )
          .all() as { outcome_json: string }[],
    );
    expect(decisions.length).toBeGreaterThan(0);
    for (const row of decisions)
      expect(JSON.parse(row.outcome_json).nativeDecision.budgetRef).toBe(
        parent.value.runBudget.budgetRef,
      );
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
    expect(getSession(solverCarrier!.id)).toBeUndefined();
    expect(getSession(spawnCarrier!.id)).toBeUndefined();
    expect(isNativeEphemeralSession(solverCarrier!)).toBe(false);
    expect(isNativeEphemeralSession(spawnCarrier!)).toBe(false);
    expect(solverCarrier!.messages).toEqual([]);
    expect(solverCarrier!.skillRunState).toBeUndefined();
    const ordinaryFiles = readdirSync(path.join(root, WORKSPACE_DIRECTORY_NAME, 'sessions'));
    for (const session of [solverCarrier!, spawnCarrier!])
      expect(ordinaryFiles.some((name) => name.startsWith(`${session.id}.`))).toBe(false);
    const history = await nativeDialoguePorts.readNativeSessionHistory!({
      projectPath: root,
      sessionId: owner.id,
      limit: 100,
    });
    expect(history.status).toBe('ok');
    if (history.status !== 'ok')
      throw new Error('tool-parity public history unavailable', { cause: history });
    expect(JSON.stringify(history.entries)).toContain(accepted);
    for (const privateText of [failedDraft, solverProse, ENHANCED_TVD_BOOT_PROTOCOL])
      expect(JSON.stringify(history.entries)).not.toContain(privateText);
  } catch (error) {
    failure = error;
    throw error;
  }
}, 420_000);
