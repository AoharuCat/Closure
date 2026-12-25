import Database from 'better-sqlite3';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import { WORKSPACE_DIRECTORY_NAME, type ResolvedModel } from '@closure/shared-contracts';
import type { WorkbenchSourceUpdatePrepareInput } from '../../../../../../packages/shared-contracts/src/contracts/workbench-source-update';

/** Import this fixture before consumer modules. Only platform/config/model I/O
 * is simulated; native originals, source receipts, authority, history, SQLite,
 * accounting, completion and product association functions remain real. */
const fixtureState = vi.hoisted(() => ({
  home: '',
  nextProject: 0,
  configPatch: {} as Partial<ResolvedModel>,
  recipeDrift: false,
  afterPromptRead: undefined as ((role: string) => void) | undefined,
  beforeNativeDatabaseOpen: undefined as
    | ((file: string, options: { readonly?: boolean } | undefined) => void)
    | undefined,
  windows: [] as { webContents: unknown }[],
  ipcHandlers: new Map<string, (...args: unknown[]) => unknown>(),
}));
vi.mock('better-sqlite3', async (original) => {
  const module = await original<{ default: typeof Database }>();
  const NativeDatabase = new Proxy(module.default, {
    construct(target, args, newTarget) {
      fixtureState.beforeNativeDatabaseOpen?.(String(args[0]), args[1]);
      return Reflect.construct(target, args, newTarget);
    },
  });
  return { ...module, default: NativeDatabase };
});
vi.mock('node:os', async (original) => {
  const module = await original<typeof import('node:os')>();
  const homedir = () => fixtureState.home || module.homedir();
  return { ...module, homedir, default: { ...module, homedir } };
});
vi.mock('electron', () => ({
  app: { getPath: () => fixtureState.home || process.env.APPDATA!, isPackaged: false },
  BrowserWindow: {
    getAllWindows: () => fixtureState.windows,
    fromWebContents: (sender: unknown) =>
      fixtureState.windows.find((window) => window.webContents === sender),
  },
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      fixtureState.ipcHandlers.set(channel, handler);
    },
  },
  dialog: {
    showOpenDialog: () => {
      throw new Error('TEST no system dialog');
    },
  },
  shell: {
    trashItem: () => {
      throw new Error('TEST no system trash');
    },
  },
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [] }),
}));
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (original) => {
  const actual = await original<typeof import('@closure/pi-runtime-host/runtime/modelGateway/modelResolution')>();
  return {
    ...actual,
    resolveModel: () => ({
      keyId: 'owned',
      modelId: 'bounded',
      protocol: 'openai-compatible' as const,
      baseUrl: 'http://owned.invalid',
      apiKey: 'TEST offline',
      capability: 'text' as const,
      ...fixtureState.configPatch,
    }),
  };
});
vi.mock('../../main/ipc/modelGatewayIpc', async (original) => {
  const actual = await original<typeof import('../../main/ipc/modelGatewayIpc')>();
  return {
    ...actual,
    resolveEmbeddingModel: () => null,
    resolveRerankModel: () => null,
    resolveSummaryModel: () => null,
    resolveModel: () => ({
      keyId: 'owned',
      modelId: 'bounded',
      protocol: 'openai-compatible' as const,
      baseUrl: 'http://owned.invalid',
      apiKey: 'TEST offline',
      capability: 'text' as const,
      ...fixtureState.configPatch,
    }),
    handleGenerateText: () => {
      throw new Error('TEST external provider forbidden');
    },
    handleGenerateTextStream: () => {
      throw new Error('TEST external provider forbidden');
    },
  };
});
vi.mock('@closure/desktop-agent', async (original) => {
  const module = await original<typeof import('@closure/desktop-agent')>();
  return {
    ...module,
    loadAgentPrompt: async (role: string) => {
      const prompt = await module.loadAgentPrompt(role);
      fixtureState.afterPromptRead?.(role);
      return fixtureState.recipeDrift
        ? { ...prompt, system: `${prompt.system}\nTEST changed effective extraction recipe.` }
        : prompt;
    },
  };
});

import { closeDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { readDerivedAxisUsage } from '../../main/db/derivedAxisUsage';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { resolveProjectWorkIdentity } from '../../main/fs/sourceObserver';
import { captureNativeOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { captureNativeSourceUpdateAction } from '../../main/runtime/piDurable/sourceUpdateActions';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { rmBestEffort } from '../rmBestEffort';

// Mock factories use the private hoisted binding. Consumers receive an ordinary
// export of that same object after the module's imports have initialized.
export const nativeAxisFixtureState = fixtureState;

const hosts: ClosureDialogueHost[] = [];
const roots: string[] = [];

export async function disposeNativeAxisCompletionFixtures(): Promise<void> {
  nativeAxisFixtureState.afterPromptRead = undefined;
  nativeAxisFixtureState.beforeNativeDatabaseOpen = undefined;
  while (hosts.length) await hosts.pop()!.close();
  for (const root of roots.splice(0)) revokePath(root);
  closeDb();
  if (nativeAxisFixtureState.home) rmBestEffort(nativeAxisFixtureState.home);
  nativeAxisFixtureState.home = '';
  nativeAxisFixtureState.nextProject = 0;
  nativeAxisFixtureState.configPatch = {};
  nativeAxisFixtureState.recipeDrift = false;
  nativeAxisFixtureState.windows = [];
  nativeAxisFixtureState.ipcHandlers.clear();
}

/** Real private native source-update fixture. `start()` is explicit; creation
 * only commits the original author action and never calls a model. All numeric
 * usage counters are bounded TEST gateway observations, not provider fees. */
export async function createNativeAxisCompletionFixture() {
  if (!nativeAxisFixtureState.home)
    nativeAxisFixtureState.home = mkdtempSync(path.join(tmpdir(), 'native-axis-completion-'));
  const root = path.join(
    nativeAxisFixtureState.home,
    `work-${++nativeAxisFixtureState.nextProject}`,
  );
  const chapterId = 'chapter-1';
  mkdirSync(path.join(root, 'chapters'), { recursive: true });
  allowPath(root);
  roots.push(root);
  const doc = createEmptyProjectDocument('Native axis completion TEST');
  doc.novel = {
    chapters: [
      {
        id: chapterId,
        title: 'Chapter',
        sort_order: 0,
        status: 'draft',
        sections: [{ id: 'section-1', sort_order: 0, content_file: `chapters/${chapterId}.md` }],
      },
    ],
    story_decisions: [],
  };
  Object.assign(doc, { episode_outlines: [{ id: 'episode-1', title: 'Episode', index: 0 }] });
  writeFileSync(path.join(root, 'chapters', `${chapterId}.md`), 'Saved exact chapter prose.');
  saveProject(root, doc);
  const registered = ensureProject({
    name: doc.meta.name,
    type: 'novel',
    localFingerprint: path.resolve(root),
    path: path.resolve(root),
  });
  doc.meta.project_id = registered.projectId;
  saveProject(root, doc);
  const control = { malformedAt: 0, unknownUsageAt: 0, lengthAt: 0 };
  let calls = 0;
  const gateway = createGatewayModels({
    gatewayDispatch: async () => {
      calls++;
      return {
        model: 'bounded',
        text:
          calls === control.malformedAt
            ? 'TEST settled non-JSON answer'
            : JSON.stringify({
                storyTime: 0,
                title: 'Exact native TEST extraction',
                patches: [
                  {
                    subjectId: 'hero',
                    path: '/place',
                    op: 'replace',
                    value: 'Saved place',
                    summary: 'Saved change',
                    grounding: 'Saved exact chapter prose.',
                  },
                ],
                subjects: [{ id: 'hero', type: 'character', name: 'Hero' }],
              }),
        finishReason: calls === control.lengthAt ? ('length' as const) : ('stop' as const),
        ...(calls === control.unknownUsageAt
          ? {}
          : { usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 } }),
      };
    },
  });
  gateway.setModelHardLimits('owned', 'bounded', {
    version: 1,
    provenance: 'native-axis-owned-TEST',
    contextWindow: 100000,
    maxOutputTokens: 4096,
  });
  const host = await openClosureDialogueHost({
    projectPath: root,
    gateway,
    resolveWorkIdentity: () => {
      const work = resolveProjectWorkIdentity(root);
      if (!work.ok) throw new Error(`TEST identity ${work.errorKind}`);
      return work.identity;
    },
  });
  hosts.push(host);
  const input: WorkbenchSourceUpdatePrepareInput = {
    projectPath: root,
    actionId: 'native-axis-original',
    chapterIds: [chapterId],
    stages: ['world'],
  };
  await captureNativeSourceUpdateAction(input, () =>
    captureNativeOperation(
      {
        projectPath: root,
        runPlan: { planId: 'native-axis-TEST-plan' },
        roles: {
          'source-update-world': {
            slot: 'extraction',
            permissionMode: 'readonly',
            toolCandidates: [],
            maxRounds: 1,
            generation: { responseMode: 'json' },
          },
        },
      },
      () => ({ ceilingTokens: 1000000 }),
    ),
  );
  const prepared = await host.ports.prepareNativeSourceUpdate!(input);
  const operation = prepared.operation;
  const action = { operation, expectedPacketHash: prepared.packetHash };
  const readInput = { projectId: registered.projectId, operation, chapterId };
  const completionInput = { ...action, chapterId };
  const withNativeDb = <T>(read: (db: Database.Database) => T): T => {
    const db = new Database(
      path.join(root, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'),
    );
    try {
      return read(db);
    } finally {
      db.close();
    }
  };
  return {
    root,
    projectId: registered.projectId,
    chapterId,
    operation,
    host,
    ports: host.ports,
    prepared,
    action,
    readInput,
    completionInput,
    control,
    withNativeDb,
    get calls() {
      return calls;
    },
    start: () => host.ports.startNativeSourceUpdate!(action),
    readCompletions: () => host.ports.readNativeSourceUpdateAxisCompletions(completionInput),
    readDiagnostic: () => readDerivedAxisUsage(readInput, host.ports),
    readUsage: () => host.ports.readNativeOperationUsage!({ operation }),
  };
}

export type NativeAxisCompletionFixture = Awaited<
  ReturnType<typeof createNativeAxisCompletionFixture>
>;
