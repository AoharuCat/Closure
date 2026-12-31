import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import type { TextGenerationResponse } from '@closure/shared-contracts';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { _setModelConfigDirForTest } from '@closure/shell-core/config/configPathsAndSecrets';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { openClosureDialogueHost } from '../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { __setNativeRoutingPortsForTest } from '@closure/pi-runtime-host/runtime/piDurable/nativeOneShotRouting';
import type {
  NativePipelineCall,
  NativePipelineOperation,
  NativePipelineOperationOptions,
} from '@closure/pi-runtime-host/ipc/toolHandlers/nativePipelineOperation';
import { rmBestEffort } from './rmBestEffort';

type WireInput = {
  modelRef: { keyId: string; modelId: string };
  system?: string;
  user: string;
  generation: { temperature?: number; thinking?: unknown };
  maxOutputTokens?: number;
};
type PipelineCore = {
  createOperation?: (options: NativePipelineOperationOptions) => NativePipelineOperation;
};

/** Actual finite main capture/source/SQLite operation; only the physical HTTP answer is scripted. */
export async function openFinitePipelineWiring(
  source: NativePipelineOperationOptions['source'],
  answer: (
    input: WireInput,
  ) => Promise<Pick<TextGenerationResponse, 'text' | 'finishReason' | 'usage'>>,
) {
  const projectPath = mkdtempSync(join(tmpdir(), 'finite-pipeline-wiring-'));
  saveProject(projectPath, createEmptyProjectDocument('Owned pipeline wiring', 'novel'));
  const document = join(projectPath, 'project.yaml');
  const original = createHash('sha256').update(readFileSync(document)).digest('hex');
  const config = join(projectPath, '.model');
  mkdirSync(join(config, 'keys'), { recursive: true });
  for (const [keyId, models] of [
    ['default', ['default']],
    ['key-ext', ['extractor-x', 'decon-extractor-x']],
  ] as const) {
    writeFileSync(
      join(config, 'keys', `${keyId}.yaml`),
      [
        `id: ${keyId}`,
        `name: Owned ${keyId}`,
        'protocol: openai-compatible',
        'baseUrl: https://fixture.invalid/v1',
        'apiKey: synthetic-pipeline-only',
        ...models.flatMap((id, i) => [
          `models.${i}.id: ${id}`,
          `models.${i}.alias: Owned ${id}`,
          `models.${i}.capability: text`,
          `models.${i}.enabled: true`,
        ]),
      ].join('\n'),
    );
  }
  _setModelConfigDirForTest(config);
  allowPath(projectPath);
  const gateway = createGatewayModels({
    gatewayDispatch: async (call) => {
      await call.native.preparation?.assertCurrent();
      const request = call.payload.request;
      const systems = request.messages.filter((message) => message.role === 'system');
      const users = request.messages.filter((message) => message.role === 'user');
      const response = await answer({
        modelRef: call.payload.ref,
        ...(systems.length ? { system: systems.map((message) => message.content).join('\n') } : {}),
        user: String(users.at(-1)?.content ?? ''),
        generation: {
          ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
          ...(request.thinking === undefined ? {} : { thinking: request.thinking }),
        },
        maxOutputTokens: request.maxTokens,
      });
      return {
        model: call.payload.ref.modelId,
        usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5 },
        ...response,
        finishReason: response.finishReason ?? 'stop',
      };
    },
  });
  for (const [keyId, modelId] of [
    ['default', 'default'],
    ['key-ext', 'extractor-x'],
    ['key-ext', 'decon-extractor-x'],
  ]) {
    gateway.setModelHardLimits(keyId, modelId, {
      version: 1,
      provenance: 'owned-pipeline-wiring',
      contextWindow: 4096,
      maxOutputTokens: 32768,
    });
  }
  const host = await openClosureDialogueHost({
    projectPath,
    gateway,
    runBudgetPlans: { resolve: () => ({ ceilingTokens: 1_000_000 }) },
  });
  __setNativeRoutingPortsForTest(host.ports);
  const operations = new WeakMap<PipelineCore, NativePipelineOperation>();
  const operation = (core: PipelineCore) => {
    const previous = operations.get(core);
    if (previous) return previous;
    if (!core.createOperation) throw new Error('finite fixture: production author factory missing');
    const captured = core.createOperation({
      projectPath,
      source,
      invocationKey: `owned-action:${randomUUID()}`,
      allowCreate: true,
      sourceRevisions: { 'owned.project': original },
      validateSource: () => {
        if (createHash('sha256').update(readFileSync(document)).digest('hex') !== original)
          throw new Error('owned pipeline source changed');
      },
    });
    operations.set(core, captured);
    return captured;
  };
  return {
    projectPath,
    operation,
    newAction: (core: PipelineCore) => {
      operations.delete(core);
    },
    facts() {
      const dbFile = join(projectPath, '.closure/runtime/pi-durable.sqlite');
      if (!existsSync(dbFile)) return { attempts: [], assistants: [] };
      const db = new Database(dbFile, { readonly: true });
      try {
        return {
          attempts: db
            .prepare(
              'SELECT status,usage_json,outcome_json FROM closure_pi_attempts ORDER BY rowid',
            )
            .all(),
          assistants: db
            .prepare(
              "SELECT record FROM entries WHERE json_extract(record,'$.kind')='pi.assistant' ORDER BY id",
            )
            .all(),
        };
      } finally {
        db.close();
      }
    },
    generate: (core: PipelineCore, input: NativePipelineCall) =>
      operation(core).generateText(input),
    async close() {
      await host.close();
      __setNativeRoutingPortsForTest(undefined);
      _setModelConfigDirForTest(null);
      revokePath(projectPath);
      rmBestEffort(projectPath);
    },
  };
}
