import { afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import type {
  AuthorSessionCandidate,
  PiNativeToolCall,
  PiNativeTurnInput,
  TextGenerationResponse,
} from '@closure/shared-contracts';
import { createEmptyProjectDocument, saveProject } from '../main/sync';

vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (original) => {
  const actual = await original<typeof import('@closure/pi-runtime-host/runtime/modelGateway/modelResolution')>();
  return {
    ...actual,
    resolveModel: (model: unknown) => model,
  };
});
vi.mock('../main/ipc/modelGatewayIpc', async (original) => {
  const actual = await original<typeof import('../main/ipc/modelGatewayIpc')>();
  return {
    ...actual,
    resolveModel: (model: unknown) => model,
    resolveSummaryModel: () => undefined,
    handleGenerateText: async () => {
      throw new Error('unqualified provider dispatch');
    },
    handleGenerateTextStream: async () => {
      throw new Error('unqualified provider dispatch');
    },
  };
});
vi.mock('../main/ipc/projectIpc', () => ({ getSenderWatchedProjectDir: () => undefined }));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [] }),
}));
vi.mock('electron', () => ({
  app: { getPath: () => process.env.HOME || tmpdir(), isPackaged: false },
  ipcMain: { handle: () => undefined },
}));

import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { handleToolExecute } from '../main/ipc/toolExecution';
import { genreContractUpdateHandler } from '../main/ipc/toolHandlers/genreContractHandlers';
import { assetCardsUpdateHandler } from '../main/ipc/toolHandlers/assetCardsHandlers';
import { outlineUpdateHandler } from '../main/ipc/toolHandlers/outlineHandlers';
import { overviewUpdateHandler } from '../main/ipc/toolHandlers/overviewHandlers';
import { settingMdUpdateHandler } from '../main/ipc/toolHandlers/settingMdHandlers';
import { storyDecisionsUpdateHandler } from '../main/ipc/toolHandlers/storyDecisionHandlers';
import { sceneGraphUpdateHandler } from '../main/ipc/toolHandlers/sceneGraphHandlers';
import type { ToolHandler } from '../main/ipc/toolHandlers/types';
import { allowPath } from '@closure/shell-core/core/pathGuard';
import { resolveProjectWorkIdentity } from '../main/fs/sourceObserver';
import { closeDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';

const PROPOSAL_HANDLERS: Record<string, ToolHandler> = {
  genre_contract_update: genreContractUpdateHandler,
  asset_cards_update: assetCardsUpdateHandler,
  outline_update: outlineUpdateHandler,
  overview_update: overviewUpdateHandler,
  setting_md_update: settingMdUpdateHandler,
  story_decisions_update: storyDecisionsUpdateHandler,
  scene_graph_update: sceneGraphUpdateHandler,
};

const MODEL = { keyId: 'offline-native-author', modelId: 'scripted' };
export const hosts = new Set<ClosureDialogueHost>();
const tools = [
  'genre_contract_update',
  'asset_cards_update',
  'outline_update',
  'overview_update',
  'custom_fields',
].map((id) => ({
  id,
  description: 'Offline finite author producer',
  parametersJson: { type: 'object', properties: {}, additionalProperties: true },
}));
export type Round = { name: string; args: Record<string, unknown>; callId?: string };
export const genre: Round = {
  name: 'genre_contract_update',
  args: { genre_tags: ['suspense'], world_constitution: ['Every pact has a witnessed cost.'] },
};
const card = (id: string) => ({
  id,
  name: id,
  type: 'character',
  details: {
    background: `${id} has a complete witnessed history.`,
    desire: 'Find the missing original.',
    appearance: 'A distinct silhouette.',
  },
});
export const adds = (...ids: string[]): Round => ({
  name: 'asset_cards_update',
  args: { actions: ids.map((id) => ({ op: 'add_card', card: card(id) })) },
});
afterEach(async () => {
  for (const host of hosts) await host.close();
  hosts.clear();
  closeDb();
});

export async function fixture(
  rounds: readonly Round[],
  options: {
    project?: string;
    seed?: boolean;
    preSettle?: () => void;
    finalGate?: Promise<void>;
  } = {},
) {
  const project =
    options.project ?? realpathSync.native(mkdtempSync(join(tmpdir(), 'native-author-')));
  if (options.seed !== false) {
    mkdirSync(join(homedir(), WORKSPACE_DIRECTORY_NAME, 'data'), { recursive: true });
    const doc = createEmptyProjectDocument('Native author fixture', 'novel');
    saveProject(project, doc);
    const rec = ensureProject({
      name: doc.meta.name,
      type: 'novel',
      localFingerprint: resolve(project),
      path: resolve(project),
    });
    doc.meta.project_id = rec.projectId;
    saveProject(project, doc);
    mkdirSync(join(project, WORKSPACE_DIRECTORY_NAME), { recursive: true });
    writeFileSync(
      join(project, WORKSPACE_DIRECTORY_NAME, 'run-budget-plans.json'),
      JSON.stringify({
        schema: 1,
        defaultPlanId: 'original-plan-A',
        plans: {
          'original-plan-A': { ceilingTokens: 100000 },
          'original-plan-B': { ceilingTokens: 100000 },
        },
      }),
    );
  }
  allowPath(project);
  const calls: unknown[] = [];
  const script = [...rounds];
  let callSequence = 0;
  const gateway = createGatewayModels({
    gatewayDispatch: async (call): Promise<TextGenerationResponse> => {
      calls.push(call);
      const round = script.shift();
      if (!round && options.finalGate) await options.finalGate;
      return {
        model: MODEL.modelId,
        text: round ? '' : 'Completed offline proposal generation.',
        finishReason: round ? 'tool_use' : 'stop',
        usage: { promptTokens: 6, completionTokens: 4, totalTokens: 10 },
        ...(round
          ? {
              toolCalls: [
                {
                  id: round.callId ?? `call-${++callSequence}`,
                  name: round.name,
                  arguments: JSON.stringify(round.args),
                },
              ],
            }
          : {}),
      };
    },
  });
  gateway.setModelHardLimits(MODEL.keyId, MODEL.modelId, {
    version: 1,
    provenance: 'native-author-offline-fixture',
    contextWindow: 1024,
    maxOutputTokens: 512,
  });
  const workIdentity = options.seed !== false ? resolveProjectWorkIdentity(project) : undefined;
  const host = await openClosureDialogueHost({
    projectPath: project,
    gateway,
    research: true,
    authorApplication: true,
    ...(workIdentity?.ok ? { resolveWorkIdentity: () => workIdentity.identity } : {}),
    resolveExternalModel: (ref) => ({
      ...MODEL,
      ...ref,
      protocol: 'openai-compatible',
      capability: 'text',
      apiKey: 'synthetic-no-network',
      baseUrl: 'http://127.0.0.1:1',
    }),
    runBudgetPlans: { resolve: () => ({ ceilingTokens: 100000 }) },
    ...(options.preSettle ? { onAuthorApplyPreSettle: options.preSettle } : {}),
  });
  hosts.add(host);
  if (options.seed === false)
    await host.ports.readNativeSessionHistory!({
      projectPath: project,
      sessionId: 'owner',
      limit: 1,
    });
  const turn = (extra: Partial<PiNativeTurnInput> = {}): PiNativeTurnInput => ({
    projectPath: project,
    sessionId: 'owner',
    requestId: 'original-A',
    userContent: 'Produce complete candidate fields.',
    systemPrompt: 'Offline fixture only.',
    modelRef: MODEL,
    role: 'writer',
    tools,
    thinkingLevel: 'off',
    permissionMode: 'suggest',
    maxRounds: 12,
    sourceRevisions: { source: 'accepted-v1' },
    runPlan: { planId: 'original-plan-A' },
    abort: new AbortController().signal,
    onEvent: () => undefined,
    ...extra,
  });
  const execute = async (call: PiNativeToolCall) => {
    const proposalHandler = PROPOSAL_HANDLERS[call.toolName];
    if (proposalHandler) {
      return proposalHandler({
        params: call.args as Record<string, unknown>,
        projectDir: project,
        sessionId: 'owner',
        abort: new AbortController().signal,
      });
    }
    return handleToolExecute({
      toolId: call.toolName,
      params: call.args as Record<string, unknown>,
      projectDir: project,
      sessionId: 'owner',
      abort: new AbortController().signal,
    });
  };
  const pending = async (sessionId = 'owner'): Promise<readonly AuthorSessionCandidate[]> => {
    const result = await host.authorApplication!.sessionPending(project, sessionId);
    if (result.status !== 'accepted') throw new Error(result.reason);
    return result.candidates;
  };
  return {
    project,
    host,
    calls,
    turn,
    execute,
    pending,
    appendRounds: (...rounds: Round[]) => {
      script.push(...rounds);
    },
  };
}

export function db<T>(project: string, use: (db: Database.Database) => T): T {
  const connection = new Database(
    join(project, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'),
  );
  try {
    return use(connection);
  } finally {
    connection.close();
  }
}
export const budgetFacts = (project: string) =>
  db(project, (connection) => ({
    attempts: connection.prepare('SELECT * FROM closure_pi_attempts ORDER BY attempt_id').all(),
    bindings: connection
      .prepare('SELECT * FROM closure_pi_bindings ORDER BY conversation_id, request_id')
      .all(),
  }));
