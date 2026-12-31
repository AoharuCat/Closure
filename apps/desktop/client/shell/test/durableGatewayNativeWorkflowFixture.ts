import { createHash } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { vi } from 'vitest';
import {
  nativeReadContextSchema,
  type GenerationMessage,
  type NativeDialoguePorts,
  type NativeReadContext,
  type PiNativeOperationRoleConfig,
  type TextGenerationResponse,
} from '@closure/shared-contracts';

vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (original) => {
  const { mirrorModelMock } = await import('./piDurable/fixtures/mockModelPort');
  const config = {
    keys: [
      {
        id: 'durable-chapter-fixture',
        name: 'Owned responder',
        protocol: 'openai-compatible' as const,
        baseUrl: 'https://durable-chapter.invalid/v1',
        apiKey: 'synthetic-only',
        models: [
          {
            id: 'bounded-chapter',
            alias: 'Owned chapter',
            capability: 'text' as const,
            enabled: true,
          },
        ],
      },
    ],
  };
  return mirrorModelMock(original, async (imp) => {
    const actual =
      await imp<typeof import('@closure/pi-runtime-host/runtime/modelGateway/modelResolution')>();
    return {
      resolveModel: (ref: Parameters<typeof actual.resolveModel>[0]) =>
        actual.resolveModel(ref, config),
    };
  });
});
vi.mock('../main/ipc/modelGatewayIpc', async (original) => {
  const { mirrorModelMock } = await import('./piDurable/fixtures/mockModelPort');
  const config = {
    keys: [
      {
        id: 'durable-chapter-fixture',
        name: 'Owned responder',
        protocol: 'openai-compatible' as const,
        baseUrl: 'https://durable-chapter.invalid/v1',
        apiKey: 'synthetic-only',
        models: [
          {
            id: 'bounded-chapter',
            alias: 'Owned chapter',
            capability: 'text' as const,
            enabled: true,
          },
        ],
      },
    ],
  };
  return mirrorModelMock(original, async (imp) => {
    const actual = await imp<typeof import('../main/ipc/modelGatewayIpc')>();
    return {
      resolveModel: (ref: Parameters<typeof actual.resolveModel>[0]) =>
        actual.resolveModel(ref, config),
      handleGenerateText: async () => {
        throw new Error('unowned transport forbidden');
      },
      handleGenerateTextStream: async () => {
        throw new Error('unowned transport forbidden');
      },
    };
  });
});
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({
    keys: [
      {
        id: 'durable-chapter-fixture',
        name: 'Owned responder',
        protocol: 'openai-compatible',
        baseUrl: 'https://durable-chapter.invalid/v1',
        apiKey: 'synthetic-only',
        models: [
          { id: 'bounded-chapter', alias: 'Owned chapter', capability: 'text', enabled: true },
        ],
      },
    ],
  }),
}));
vi.mock('@closure/shell-core/config/configPathsAndSecrets', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@closure/shell-core/config/configPathsAndSecrets')>()),
  encrypt: () => {
    throw new Error('credentials forbidden');
  },
  decrypt: () => {
    throw new Error('credentials forbidden');
  },
}));
vi.mock('../main/ipc/projectIpc', () => ({ getSenderWatchedProjectDir: () => undefined }));

import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { createWorkflowRuntime, setTaskSlotResolver } from '@closure/desktop-agent';
import { _setAuthorProfilePathForTest } from '../../../agent/src/runtime/workflow';
import type { GenerateFn } from '../../../agent/src/nodes/llm-node';
import type { SessionMessage } from '../../../agent/src/types';
import { finiteWriterPrelude } from '../../../agent/test/finiteChapterWorkflowFixture';
import { openClosureDialogueHost } from '../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { captureNativeOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import {
  createNativeChapterSourceValidator,
  readNativeChapterProjectDocument,
} from '../main/runtime/nativeChapterSourceReceipt';
import { currentNativePreparationContext } from '@closure/pi-runtime-host/runtime/piDurable/nativePreparationWitness';

export function messagesForScript(messages: readonly GenerationMessage[]): SessionMessage[] {
  return messages.map((message, index) => {
    const content =
      typeof message.content === 'string'
        ? message.content
        : message.content
            .map((part) => {
              if (part.type !== 'text') throw new Error('chapter fixture accepts text only');
              return part.text;
            })
            .join('\n');
    const call =
      message.role === 'tool'
        ? messages
            .slice(0, index)
            .reverse()
            .flatMap((item) => (item.role === 'assistant' ? (item.toolCalls ?? []) : []))
            .find((item) => item.id === message.toolCallId)
        : undefined;
    if (message.role === 'tool' && !call)
      throw new Error('chapter fixture tool result has no exact call');
    return {
      id: `wire:${index}`,
      role: message.role,
      content,
      createdAt: 0,
      ...(message.role === 'assistant' && message.toolCalls
        ? { toolCalls: message.toolCalls.map((item) => ({ ...item })) }
        : {}),
      ...(call
        ? { toolResults: [{ toolCallId: call.id, toolName: call.name, output: content }] }
        : {}),
    };
  });
}

/** Real native authority/SQLite + real durable bridge; only the physical responder is scripted. */
export async function openDurableNativeWorkflow(
  projectPath: string,
  generate: GenerateFn,
  runState?: NonNullable<Parameters<typeof createWorkflowRuntime>[0]>['runState'],
) {
  const ref = { keyId: 'durable-chapter-fixture', modelId: 'bounded-chapter' };
  const document = join(projectPath, 'project.yaml');
  if (!existsSync(document)) {
    const doc = createEmptyProjectDocument('Owned cold chapter', 'novel');
    doc.meta.id = 'durable-work-fixture';
    doc.meta.project_id = '00001';
    saveProject(projectPath, doc);
  }
  _setAuthorProfilePathForTest(join(projectPath, '.closure', 'fixture-author.md'));
  setTaskSlotResolver(() => ref);
  const gatewayDispatches: Array<{ readonly signalAbortedAtDispatch: boolean }> = [];
  const gateway = createGatewayModels({
    gatewayDispatch: async (call): Promise<TextGenerationResponse> => {
      gatewayDispatches.push({ signalAbortedAtDispatch: call.signal?.aborted === true });
      await currentNativePreparationContext()?.assertCurrent();
      const projected = messagesForScript(call.payload.request.messages);
      const system = projected
        .filter((message) => message.role === 'system')
        .map((message) => message.content)
        .join('\n');
      const messages = projected.filter((message) => message.role !== 'system');
      const result =
        finiteWriterPrelude(messages, system) ??
        (await generate(messages, system, [], call.signal ?? new AbortController().signal));
      const finishReason = result.finishReason ?? 'stop';
      if (
        finishReason !== 'stop' &&
        finishReason !== 'tool_use' &&
        finishReason !== 'length' &&
        finishReason !== 'content_filter' &&
        finishReason !== 'other'
      )
        throw new Error('unsupported scripted finish reason');
      return {
        model: ref.modelId,
        text: result.content,
        finishReason,
        ...(result.toolCalls ? { toolCalls: result.toolCalls } : {}),
        usage: { promptTokens: 4, completionTokens: 6, totalTokens: 10 },
      };
    },
  });
  gateway.setModelHardLimits(ref.keyId, ref.modelId, {
    version: 1,
    provenance: 'owned-finite-cold-workflow-responder',
    contextWindow: 4096,
    maxOutputTokens: 2048,
  });
  const host = await openClosureDialogueHost({
    projectPath,
    gateway,
    runBudgetPlans: { resolve: () => ({ ceilingTokens: 1_000_000 }) },
    resolveWorkIdentity: () => {
      let registryId = '00001';
      try {
        const raw = JSON.parse(
          process
            .getBuiltinModule('node:fs')
            .readFileSync(join(projectPath, 'project.yaml'), 'utf8'),
        ) as { meta?: { project_id?: unknown } };
        if (typeof raw?.meta?.project_id === 'string' && raw.meta.project_id.trim()) {
          registryId = raw.meta.project_id.trim();
        }
      } catch {
        // YAML or absent project.yaml uses default fixture registryId.
      }
      return {
        namespace: 'project',
        workId: 'durable-work-fixture',
        registryId,
      };
    },
  });
  const makeFixtureReadContext = (
    sessionId: string,
    originalRequestId: string,
    episodeId: string,
  ): NativeReadContext => {
    const orderedEpisodeIds = [episodeId];
    return nativeReadContextSchema.parse({
      version: 1,
      workId: 'durable-work-fixture',
      projectPath,
      sessionId,
      originalRequestId,
      target: { episodeId, targetOrdinal: 0 },
      presentationOrder: {
        orderedEpisodeIds,
        witnessSha256: createHash('sha256').update(JSON.stringify(orderedEpisodeIds)).digest('hex'),
      },
      h: { kind: 'chapter-bounded', targetOrdinal: 0, includeTargetPreEdit: true },
      t: { kind: 'unknown', reason: 'durable-fixture-story-time-not-selected' },
      pov: { kind: 'author' },
      provenance: {
        source: 'native-question',
        questionEntryId: 'durable-fixture-question',
        answerEntryId: 'durable-fixture-answer',
      },
      contextSha256: createHash('sha256')
        .update(JSON.stringify({ projectPath, sessionId, originalRequestId, episodeId }))
        .digest('hex'),
    });
  };
  const FIXTURE_RC_REQUEST_ID = 'durable-workflow-fixture-rc';
  let inClaim = false;
  const ports: NativeDialoguePorts = {
    ...host.ports,
    readNativeChapterCheckpoint: async (input) => {
      const result = await host.ports.readNativeChapterCheckpoint!(input);
      if (!inClaim || !result) return result;
      const snap = result.snapshot as Record<string, unknown>;
      const artifacts = snap.artifacts as Record<string, unknown>;
      if (artifacts.read_context !== undefined) return result;
      const briefInput = artifacts.chapter_brief_input as { episodeId?: unknown } | undefined;
      const episodeId =
        typeof briefInput?.episodeId === 'string' && briefInput.episodeId.trim()
          ? briefInput.episodeId.trim()
          : 'ep1';
      return {
        ...result,
        snapshot: {
          ...snap,
          artifacts: {
            ...artifacts,
            read_context: {
              context: makeFixtureReadContext(
                input.parentSessionId,
                FIXTURE_RC_REQUEST_ID,
                episodeId,
              ),
            },
          },
        },
      };
    },
    readNativeReadContext: async (input) => {
      const actual = await host.ports.readNativeReadContext!(input);
      if (actual.status === 'qualified') return actual;
      if (
        input.source === 'ordinary' &&
        input.projectPath === projectPath &&
        input.originalRequestId === FIXTURE_RC_REQUEST_ID
      ) {
        const expected = makeFixtureReadContext(
          input.sessionId,
          input.originalRequestId,
          input.episodeId ?? 'ep1',
        );
        if (
          !input.expectedContextSha256 ||
          input.expectedContextSha256 === expected.contextSha256
        ) {
          return { status: 'qualified', context: expected };
        }
      }
      return actual;
    },
    createNativeChapterSourceValidator: async (input) =>
      createNativeChapterSourceValidator({
        ...input,
        readOriginalSourceRevisions: (request) =>
          host.ports.readNativeOperationSourceRevisions!(request),
        readReceipts: (request) => host.ports.readNativeOperationSourceReceipts!(request),
      }),
  };
  const runtime = createWorkflowRuntime({
    nativeDialogue: ports,
    ...(runState ? { runState } : {}),
    generate: async () => {
      throw new Error('a second model executor is forbidden');
    },
  });
  const origClaim = runtime.claimChapterSnapshotForResume.bind(runtime);
  runtime.claimChapterSnapshotForResume = async (...args) => {
    inClaim = true;
    try {
      return await origClaim(...args);
    } finally {
      inClaim = false;
    }
  };
  return {
    runtime,
    host,
    ports,
    gatewayDispatches,
    close: () => host.close(),
    async prepare(sessionId: string, artifacts: Record<string, unknown>) {
      const candidates = runtime.captureChapterRoleToolCandidates('suggest');
      const roles: Record<string, PiNativeOperationRoleConfig> = {};
      for (const slot of [
        'dispatch',
        'review-judge',
        'route-judge',
        'plan-review',
        'multi-review',
        'revision-guard',
        'extraction',
        'writer-draft',
        'writer-selfcheck',
      ] as const) {
        roles[slot] = {
          slot,
          toolCandidates: candidates[slot] ?? [],
          permissionMode: 'suggest',
          maxRounds: 50,
        };
      }
      roles.director = {
        slot: 'dispatch',
        toolCandidates: candidates.director,
        permissionMode: 'suggest',
        maxRounds: 50,
      };
      roles['chain-mutation'] = {
        slot: 'dispatch',
        toolCandidates: candidates['chain-mutation'],
        permissionMode: 'suggest',
        maxRounds: 50,
      };
      const capture = captureNativeOperation(
        { projectPath, roles, runPlan: { planId: 'owned-cold-workflow' } },
        () => ({ ceilingTokens: 1_000_000 }),
      );
      await runtime.prepareChapterOperation(sessionId, artifacts, {
        capture,
        basis: {
          version: 1,
          project: readNativeChapterProjectDocument(projectPath),
          style: { state: 'absent' },
          world: { state: 'absent' },
          priorChapters: [],
        },
      });
    },
  };
}
