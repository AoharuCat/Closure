import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import type {
  CliProtocol,
  CliTurnInput,
  ModelRef,
  NativeDialoguePorts,
  PiNativeChildInput,
  TextGenerationResponse,
} from '@closure/shared-contracts';
import { z } from '../../../../agent/node_modules/zod';

const fixture = vi.hoisted(() => ({
  protocol: 'openai-compatible' as 'openai-compatible' | CliProtocol,
}));
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveModel: (ref: ModelRef) => ({
      ...ref,
      protocol: fixture.protocol,
      cliExecutable: 'owned-no-process-director',
    }),
    handleGenerateText: () => {
      throw new Error('unqualified HTTP');
    },
    handleGenerateTextStream: () => {
      throw new Error('unqualified HTTP');
    },
  })),
);
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [] }),
}));
vi.mock('@closure/shell-core/config/configPathsAndSecrets', () => ({
  encrypt: () => {
    throw new Error('credentials forbidden');
  },
  decrypt: () => {
    throw new Error('credentials forbidden');
  },
}));
vi.mock('@closure/shell-core/core/watchedProjectRegistry', () => ({
  getSenderWatchedProjectDir: () => undefined,
}));
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() }),
}));

import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import { createWorkflowRuntime, registry, setTaskSlotResolver } from '@closure/desktop-agent';
import { closeDb } from '../../../../agent/src/agent/persistence';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import * as hostModule from '../../main/runtime/piDurable/dialogueHost';
import {
  nativeDialoguePorts,
  closeDialogueHostsForProject,
} from '../../main/runtime/piDurable/dialogueHostRegistry';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import {
  createGatewayModels,
  type GatewayDispatchCall,
} from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { captureNativeOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { registerCliProviderAdapter } from '@closure/pi-runtime-host/runtime/cliBridge/providerRegistry';
import {
  createNativeChapterSourceValidator,
  readNativeChapterProjectDocument,
} from '../../main/runtime/nativeChapterSourceReceipt';
import { currentNativePreparationContext } from '@closure/pi-runtime-host/runtime/piDurable/nativePreparationWitness';
import { rmBestEffort } from './piDurableFixture';

const projects: string[] = [];
const hosts: ClosureDialogueHost[] = [];
const registrations: Array<() => void> = [];
const directorIds = [
  'info_release_map_update',
  'emotion_curve_update',
  'inspect_world',
  'inspect_plot',
];
const readIds = ['inspect_world', 'inspect_plot'];
const parentModel = { keyId: 'parent', modelId: 'creative-director' };
const directorModel = { keyId: 'director', modelId: 'chapter-director' };
afterEach(async () => {
  setTaskSlotResolver(undefined);
  for (const project of projects) await closeDialogueHostsForProject(project);
  vi.restoreAllMocks();
  while (hosts.length) await hosts.pop()!.close();
  while (registrations.length) registrations.pop()!();
  for (const project of projects.splice(0)) {
    revokePath(project);
    closeDb(project);
    rmBestEffort(project);
  }
});

type Mutation =
  | 'none'
  | 'narrowed-candidates'
  | 'changed-candidate-schema'
  | 'changed-visible-schema'
  | 'foreign-visible-tool'
  | 'readonly-parent'
  | 'text-only'
  | 'empty-tools'
  | 'hidden-write';
async function exercise(protocol: typeof fixture.protocol, mutation: Mutation = 'none') {
  fixture.protocol = protocol;
  const projectPath = mkdtempSync(join(tmpdir(), 'native-director-manifest-'));
  projects.push(projectPath);
  allowPath(projectPath);
  const directorDoc = createEmptyProjectDocument('clockwork');
  directorDoc.meta.theme = 'clockwork';
  saveProject(projectPath, directorDoc);
  const effects = { reads: 0, writes: 0 };
  for (const id of directorIds)
    registry.register({
      id,
      description: `Owned ${id}`,
      parameters: z.object({}),
      execute: async () => {
        if (readIds.includes(id)) effects.reads++;
        else effects.writes++;
        return { title: id, output: 'Owned cognition result' };
      },
    });
  setTaskSlotResolver((slot) => (slot === 'dispatch' ? directorModel : parentModel));
  const actualCandidates = createWorkflowRuntime({
    generate: async () => {
      throw new Error('capture cannot generate');
    },
  }).captureChapterRoleToolCandidates('execution').director;
  expect(actualCandidates.map((tool) => tool.id)).toEqual(directorIds);
  const capture = captureNativeOperation(
    {
      projectPath,
      roles: {
        director: {
          slot: 'dispatch',
          toolCandidates: actualCandidates,
          permissionMode: 'suggest',
          maxRounds: 30,
        },
      },
      runPlan: { planId: 'owned-director-plan' },
    },
    () => ({ ceilingTokens: 1_000_000 }),
  );
  const inputs: PiNativeChildInput[] = [];
  const requests: Array<{ ref: ModelRef; toolIds: string[] }> = [];
  const cliInputs: CliTurnInput[] = [];
  let parentCalls = 0,
    directorCalls = 0;
  const reply = (ref: ModelRef): TextGenerationResponse => {
    const toolCalls =
      ref.keyId === parentModel.keyId && parentCalls++ === 0
        ? [{ id: 'actual-write-chapter', name: 'write_chapter', arguments: '{"episodeId":"ep1"}' }]
        : ref.keyId === directorModel.keyId &&
            directorCalls++ === 0 &&
            mutation !== 'text-only' &&
            mutation !== 'empty-tools'
          ? [
              {
                id: 'actual-cognition-read',
                name: mutation === 'hidden-write' ? 'info_release_map_update' : 'inspect_world',
                arguments: '{}',
              },
            ]
          : undefined;
    return {
      model: ref.modelId,
      text: toolCalls ? '' : 'Director completed the read-only plan.',
      ...(toolCalls ? { toolCalls } : {}),
      finishReason: toolCalls ? 'tool_use' : 'stop',
      usage: { promptTokens: 4, completionTokens: 6, totalTokens: 10 },
    };
  };
  const dispatch = async (call: GatewayDispatchCall) => {
    await currentNativePreparationContext()?.assertCurrent();
    requests.push({
      ref: call.payload.ref,
      toolIds: call.payload.request.tools?.map((tool) => tool.function.name) ?? [],
    });
    return reply(call.payload.ref);
  };
  const gateway = createGatewayModels({ gatewayDispatch: dispatch });
  for (const ref of [parentModel, directorModel])
    gateway.setModelHardLimits(ref.keyId, ref.modelId, {
      version: 1,
      provenance: 'deterministic-native-director-fixture',
      contextWindow: 4096,
      maxOutputTokens: 2048,
    });
  if (protocol !== 'openai-compatible')
    registrations.push(
      registerCliProviderAdapter({
        protocol,
        capabilities: {
          text: true,
          closureTools: true,
          streaming: true,
          structuredOutput: true,
          vision: false,
          toolIsolation: 'verified',
          dynamicTools: 'live',
          roundLimit: 'host-tool-boundary',
          usage: 'turn',
          exactResume: false,
        },
        discover: async () => ({ protocol, status: 'catalog', checkedAt: 1, models: [] }),
        runTurn: async (input, callbacks) => {
          cliInputs.push(input);
          const ref = { keyId: input.keyId, modelId: input.modelId };
          requests.push({ ref, toolIds: input.tools.map((tool) => tool.id) });
          const output = reply(ref);
          callbacks.onVisibleRound(`${input.requestId}:response`);
          callbacks.onUsage(output.usage!, `${input.requestId}:usage`);
          if (output.toolCalls) {
            const results = await callbacks.onAssistant({
              id: `${input.requestId}:batch`,
              boundary: 'assistant-round',
              text: '',
              toolCalls: output.toolCalls.map((tool) => ({
                id: tool.id,
                name: tool.name,
                arguments: JSON.parse(tool.arguments),
              })),
            });
            expect(results).toHaveLength(1);
            callbacks.onVisibleRound(`${input.requestId}:terminal`);
          }
          return {
            text: 'Director completed the read-only plan.',
            usage: output.usage,
            usageComplete: false,
          };
        },
      }),
    );
  const host = await openClosureDialogueHost({
    projectPath,
    gateway,
    runBudgetPlans: { resolve: () => ({ ceilingTokens: 1_000_000 }) },
    ...(protocol === 'openai-compatible'
      ? {}
      : {
          qualifyExternalTurn: () => undefined,
          resolveExternalModel: (ref: ModelRef) => ({
            ...ref,
            protocol,
            cliExecutable: 'owned-no-process-director',
            baseUrl: '',
            apiKey: '',
            capability: 'text' as const,
          }),
          resolveExternalTurnMode: (ref: ModelRef, tools: boolean) =>
            mutation === 'text-only' && ref.keyId === directorModel.keyId
              ? ('text-only' as const)
              : tools
                ? ('closure-tools' as const)
                : ('text-only' as const),
        }),
  });
  hosts.push(host);
  vi.spyOn(hostModule, 'openClosureDialogueHost').mockResolvedValue(host);
  const ports: NativeDialoguePorts = {
    ...host.ports,
    readNativeOperationRoleToolCandidates:
      nativeDialoguePorts.readNativeOperationRoleToolCandidates,
    resolveExternalTurnMode:
      protocol === 'openai-compatible'
        ? undefined
        : async (ref, tools) =>
            mutation === 'text-only' && ref?.keyId === directorModel.keyId
              ? 'text-only'
              : tools
                ? 'closure-tools'
                : 'text-only',
    runNativeChild: async (input, execute) => {
      inputs.push(input);
      const changed: PiNativeChildInput =
        mutation === 'narrowed-candidates'
          ? { ...input, toolCandidates: input.tools }
          : mutation === 'changed-candidate-schema'
            ? {
                ...input,
                toolCandidates: input.toolCandidates!.map((tool, index) =>
                  index === 0 ? { ...tool, parametersJson: { type: 'string' } } : tool,
                ),
              }
            : mutation === 'changed-visible-schema'
              ? {
                  ...input,
                  tools: input.tools.map((tool, index) =>
                    index === 0 ? { ...tool, parametersJson: { type: 'string' } } : tool,
                  ),
                }
              : mutation === 'foreign-visible-tool'
                ? {
                    ...input,
                    tools: [
                      ...input.tools,
                      {
                        id: 'foreign-write',
                        description: 'Foreign',
                        parametersJson: { type: 'object' },
                      },
                    ],
                  }
                : input;
      return host.ports.runNativeChild(changed, execute);
    },
    createNativeChapterSourceValidator: async (source) =>
      createNativeChapterSourceValidator({
        ...source,
        readOriginalSourceRevisions: (input) =>
          host.ports.readNativeOperationSourceRevisions!(input),
        readReceipts: (input) => host.ports.readNativeOperationSourceReceipts!(input),
      }),
  };
  const forbidden = vi.fn(async (): Promise<never> => {
    throw new Error('second model executor forbidden');
  });
  const workflow = createWorkflowRuntime({ nativeDialogue: ports, generate: forbidden });
  const parent = await workflow.createSession({
    agentName: 'creative-director',
    projectPath,
    mode: 'suggest',
  });
  let childError: string | undefined;
  const result = await host.ports.runNativeTurn(
    {
      projectPath,
      sessionId: parent.id,
      requestId: 'actual-director-turn',
      operationCapture: capture,
      modelRef: parentModel,
      userContent: 'Plan the approved first chapter.',
      permissionMode: 'suggest',
      role: 'writer',
      tools: [
        {
          id: 'write_chapter',
          description: 'Actual chapter dispatch',
          parametersJson: {
            type: 'object',
            properties: { episodeId: { type: 'string' } },
            required: ['episodeId'],
            additionalProperties: false,
          },
        },
      ],
      maxRounds: 3,
      abort: new AbortController().signal,
      onEvent: () => undefined,
    },
    async (call) => {
      const original = {
        sessionId: parent.id,
        originalRequestId: 'actual-director-turn',
        toolOccurrence: {
          kind: 'live-tool' as const,
          sourceMessageId: call.sourceMessageId!,
          callId: call.callId,
          callIndex: call.callIndex!,
          toolName: call.toolName,
        },
      };
      // The real per-project facade returns detached frozen facts, and rejects other sources before dispatch.
      const locator = {
        operation: {
          projectPath,
          sessionId: parent.id,
          originalRequestId: original.originalRequestId,
        },
        role: 'director',
        toolOccurrence: original.toolOccurrence,
      };
      const detached = await nativeDialoguePorts.readNativeOperationRoleToolCandidates!(locator);
      expect(detached).toEqual(actualCandidates);
      Reflect.set(detached[0], 'description', 'caller changed projection');
      expect(await nativeDialoguePorts.readNativeOperationRoleToolCandidates!(locator)).toEqual(
        actualCandidates,
      );
      await expect(
        nativeDialoguePorts.readNativeOperationRoleToolCandidates!({
          ...locator,
          role: 'uncaptured-role',
        }),
      ).rejects.toThrow('native-operation-role-unavailable');
      await expect(
        nativeDialoguePorts.readNativeOperationRoleToolCandidates!({
          ...locator,
          operation: { ...locator.operation, originalRequestId: 'unplaced-request' },
        }),
      ).rejects.toThrow(/native-(operation|one-shot)/);
      await workflow.prepareChapterOperation(
        parent.id,
        { chapter_brief_input: { episodeId: 'ep1' } },
        {
          original,
          basis: {
            version: 1,
            project: readNativeChapterProjectDocument(projectPath),
            style: { state: 'absent' },
            world: { state: 'absent' },
            priorChapters: [],
          },
        },
      );
      if (mutation === 'readonly-parent') workflow.setSessionPermissionMode(parent.id, 'readonly');
      try {
        const output = await workflow.runAgentWithExplicitSystem(
          parent.id,
          'director-agent',
          { episodeId: 'ep1', sceneGraph: '{"nodes":[]}' },
          {
            abort: call.abort,
            allowedTools: mutation === 'empty-tools' ? [] : readIds,
          },
        );
        expect(output.content).toContain('Director completed');
      } catch (error) {
        childError = error instanceof Error ? error.message : String(error);
      }
      return { output: childError ?? 'The director completed.' };
    },
  );
  expect(result.status, JSON.stringify(result)).toBe('completed');
  expect(forbidden).not.toHaveBeenCalled();
  expect(inputs).toHaveLength(1);
  expect(inputs[0].toolCandidates).toEqual(actualCandidates);
  expect(inputs[0].tools.map((tool) => tool.id)).toEqual(mutation === 'text-only' ? [] : readIds);
  expect(inputs[0].permissionMode).toBe('discussion');
  expect(effects.writes).toBe(0);
  const directorRequests = requests.filter((request) => request.ref.keyId === directorModel.keyId);
  const db = new Database(join(projectPath, '.closure/runtime/pi-durable.sqlite'), {
    readonly: true,
  });
  try {
    const rows = db
      .prepare("SELECT * FROM closure_pi_attempts WHERE status!='denied' ORDER BY rowid")
      .all() as { outcome_json: string; status: string; model_provider: string }[];
    if (
      mutation === 'none' ||
      mutation === 'readonly-parent' ||
      mutation === 'text-only' ||
      mutation === 'empty-tools'
    ) {
      expect(childError).toBeUndefined();
      expect(directorRequests.length).toBeGreaterThan(0);
      for (const request of directorRequests)
        expect(request.toolIds).toEqual(mutation === 'text-only' ? [] : readIds);
      expect(effects.reads).toBe(mutation === 'text-only' || mutation === 'empty-tools' ? 0 : 1);
      expect(
        new Set(rows.map((row) => JSON.parse(row.outcome_json).runBudget.budgetRef)).size,
      ).toBe(1);
      if (protocol !== 'openai-compatible') {
        const child = cliInputs.find((input) => input.keyId === directorModel.keyId)!;
        expect(Number.isSafeInteger(child.budget.deadlineMs)).toBe(true);
        expect(child.budget.deadlineMs).toBeGreaterThan(Date.now());
        expect(rows.every((row) => row.status === 'unknown')).toBe(true);
        expect(rows.every((row) => JSON.parse(row.outcome_json).runBudget.reservedTokens > 0)).toBe(
          true,
        );
      }
    } else if (mutation === 'hidden-write') {
      // pi-runtime 1.8.0 records an unexposed/hidden tool call as an isError=true pi.tool task
      // without executing any handler; zero reads/writes occur and the child finishes cleanly.
      expect(childError).toBeUndefined();
      expect(directorRequests.length).toBeGreaterThanOrEqual(1);
      for (const request of directorRequests) expect(request.toolIds).toEqual(readIds);
      expect(effects).toEqual({ reads: 0, writes: 0 });
    } else {
      expect(childError).toMatch(
        /native-child-role-manifest-mismatch|tool.*(manifest|candidate|unknown|subset|definition)/,
      );
      expect(directorRequests).toEqual([]);
      expect(effects.reads).toBe(0);
      expect(rows.some((row) => row.model_provider.startsWith(directorModel.keyId))).toBe(false);
    }
  } finally {
    db.close();
  }
}

describe('production director frozen candidates and visible readonly face', () => {
  it.each(['openai-compatible', 'antigravity-cli', 'claude-code-cli'] as const)(
    'executes actual %s workflow director with four frozen candidates and two visible tools',
    (protocol) => exercise(protocol),
  );
  it.each([
    'narrowed-candidates',
    'changed-candidate-schema',
    'changed-visible-schema',
    'foreign-visible-tool',
  ] as const)('refuses %s before any director dispatch', (mutation) =>
    exercise('claude-code-cli', mutation),
  );
  it('retains captured candidates after live parent permission narrows', () =>
    exercise('claude-code-cli', 'readonly-parent'));
  it('retains captured candidates when consent clears the visible face', () =>
    exercise('claude-code-cli', 'text-only'));
  it('treats an explicit empty caller whitelist as zero visible tools', () =>
    exercise('claude-code-cli', 'empty-tools'));
  it('refuses a model call to a captured but invisible write tool before any effect', () =>
    exercise('claude-code-cli', 'hidden-write'));
});
