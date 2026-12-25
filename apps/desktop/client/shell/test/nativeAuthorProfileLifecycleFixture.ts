import { afterAll, afterEach, beforeEach, vi } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { rmBestEffort } from './rmBestEffort';
import { INSTALLED_ELECTRON_RUNTIME } from './helpers/installedElectronRuntime';

// Worker-local environment changes do not update Electron's cached native homedir.
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const owned = { ...actual, homedir: () => process.env.HOME ?? actual.homedir() };
  return { ...owned, default: owned };
});
import type {
  AuthorSessionCandidate,
  PiNativeToolCall,
  PiNativeTurnInput,
  TextGenerationResponse,
} from '@closure/shared-contracts';
import Database from 'better-sqlite3';
import { createEmptyProjectDocument, saveProject } from '../main/sync';

vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [] }),
}));
vi.mock('../main/ipc/modelGatewayIpc', async (original) => {
  const actual = await original<typeof import('../main/ipc/modelGatewayIpc')>();
  return {
    ...actual,
    resolveModel: (model: Record<string, unknown>) => ({
      ...model,
      protocol: 'openai-compatible' as const,
      baseUrl: 'http://127.0.0.1:1',
      apiKey: 'offline',
      capability: 'text' as const,
    }),
    handleGenerateText: async () => {
      throw new Error('offline profile fixture');
    },
    handleGenerateTextStream: async () => {
      throw new Error('offline profile fixture');
    },
  };
});
vi.mock('electron', () => ({
  app: { getPath: () => process.env.HOME || tmpdir(), isPackaged: false },
  ipcMain: { handle: () => undefined },
}));
vi.mock('../main/runtime/piDurable/dialogueHostRegistry', async (original) => {
  const actual = await original<typeof import('../main/runtime/piDurable/dialogueHostRegistry')>();
  return {
    ...actual,
    captureResearchToolParentForProject: vi.fn(),
    ensureDialogueHost: async (project: string) => {
      const host = profileHosts.get(project);
      if (!host) throw new Error('fixture host absent');
      return host;
    },
    nativeDialoguePorts: {
      ...actual.nativeDialoguePorts,
      readNativeWorkbench: async (
        input: Parameters<NonNullable<ClosureDialogueHost['ports']['readNativeWorkbench']>>[0],
      ) => {
        const host = profileHosts.get(input.projectPath);
        if (!host?.ports.readNativeWorkbench) throw new Error('fixture current host absent');
        return host.ports.readNativeWorkbench(input);
      },
      readNativeWorkbenchPolicy: async (
        input: Parameters<
          NonNullable<ClosureDialogueHost['ports']['readNativeWorkbenchPolicy']>
        >[0],
      ) => {
        const host = profileHosts.get(input.projectPath);
        if (!host?.ports.readNativeWorkbenchPolicy) throw new Error('fixture current host absent');
        return host.ports.readNativeWorkbenchPolicy(input);
      },
      assertNativeWorkbenchEffect: async (
        input: Parameters<
          NonNullable<ClosureDialogueHost['ports']['assertNativeWorkbenchEffect']>
        >[0],
      ) => {
        const host = profileHosts.get(input.projectPath);
        if (!host?.ports.assertNativeWorkbenchEffect)
          throw new Error('fixture current host absent');
        return host.ports.assertNativeWorkbenchEffect(input);
      },
      prepareNativeWorkbenchEffect: async (
        input: Parameters<
          NonNullable<ClosureDialogueHost['ports']['prepareNativeWorkbenchEffect']>
        >[0],
      ) => {
        const host = profileHosts.get(input.projectPath);
        if (!host?.ports.prepareNativeWorkbenchEffect)
          throw new Error('fixture current host absent');
        return host.ports.prepareNativeWorkbenchEffect(input);
      },
      readNativeOperationSourceRevisions: async (
        input: Parameters<
          NonNullable<ClosureDialogueHost['ports']['readNativeOperationSourceRevisions']>
        >[0],
      ) => {
        const host = profileHosts.get(input.operation.projectPath);
        if (!host?.ports.readNativeOperationSourceRevisions)
          throw new Error('fixture current host absent');
        return host.ports.readNativeOperationSourceRevisions(input);
      },
      qualifyNativeAuthorProfileTool: async (
        input: Parameters<
          NonNullable<ClosureDialogueHost['ports']['qualifyNativeAuthorProfileTool']>
        >[0],
      ) => {
        const host = profileHosts.get(input.projectPath);
        if (!host?.ports.qualifyNativeAuthorProfileTool)
          throw new Error('fixture current host absent');
        return host.ports.qualifyNativeAuthorProfileTool(input);
      },
      runNativeOperationTool: async (
        input: Parameters<NonNullable<ClosureDialogueHost['ports']['runNativeOperationTool']>>[0],
        execute: (
          context: import('@closure/shared-contracts').PiNativeOccurrenceContext,
        ) => Promise<unknown>,
      ) => {
        const host = profileHosts.get(input.operation.projectPath);
        if (!host?.ports.runNativeOperationTool) throw new Error('fixture current host absent');
        const hooks = profileAutoHooks.get(input.operation.projectPath);
        hooks?.beforeAdapter?.(input.operation.projectPath);
        return host.ports.runNativeOperationTool(input, async (context) => {
          hooks?.beforeAppend?.(input.operation.projectPath);
          return execute(context);
        });
      },
    },
  };
});

import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { handleToolExecute } from '../main/ipc/toolExecution';
import { allowPath } from '@closure/shell-core/core/pathGuard';
import { resolveClosureConfigDir } from '@closure/shell-core/bootstrap/closureUserDirs';
import { closeDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import {
  _setAuthorProfilePathForTest,
  authorProfileUpdateHandler,
  getAuthorProfilePath,
} from '../main/ipc/toolHandlers/authorProfileHandlers';
export { getAuthorProfilePath };
import { captureNativeAuthorOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { captureNativeOrdinarySource } from '../main/runtime/piDurable/nativeOrdinarySource';
import { resolveProjectWorkIdentity } from '../main/fs/sourceObserver';

export const profileHosts = new Map<string, ClosureDialogueHost>();
export const profileAutoHooks = new Map<
  string,
  { beforeAdapter?: (project: string) => void; beforeAppend?: (project: string) => void }
>();
export function profileDb<T>(project: string, use: (db: Database.Database) => T): T {
  const connection = new Database(join(project, '.closure', 'runtime', 'pi-durable.sqlite'));
  try {
    return use(connection);
  } finally {
    connection.close();
  }
}
export const profileBudgetFacts = (project: string) =>
  profileDb(project, (connection) => ({
    attempts: connection.prepare('SELECT * FROM closure_pi_attempts ORDER BY attempt_id').all(),
    bindings: connection
      .prepare('SELECT * FROM closure_pi_bindings ORDER BY conversation_id,request_id')
      .all(),
  }));
const MODEL = { keyId: 'offline-native-profile', modelId: 'scripted' };
const originalHome = process.env.HOME;
const originalUserProfile = process.env.USERPROFILE;
const ownedRoots: string[] = [];
const markerName = '.native-profile-fixture-owned';
function markOwnedHome(home: string): void {
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, markerName), 'native-profile-fixture-only');
}
if (!process.env.NATIVE_PROFILE_CHILD_PROJECT) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'native-author-profile-lifecycle-')));
  ownedRoots.push(root);
  process.env.HOME = process.env.USERPROFILE = join(root, 'home');
  markOwnedHome(process.env.HOME);
}
const initialHome = process.env.HOME!;
const initialUserProfile = process.env.USERPROFILE!;
afterAll(() => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (originalUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = originalUserProfile;
  for (const root of ownedRoots) rmBestEffort(root);
});

export function requirePrivateHome(): void {
  if (
    process.versions.modules !== INSTALLED_ELECTRON_RUNTIME.modules ||
    process.versions.electron !== INSTALLED_ELECTRON_RUNTIME.electron
  ) {
    throw new Error(
      `private Electron ${INSTALLED_ELECTRON_RUNTIME.electron} ABI ${INSTALLED_ELECTRON_RUNTIME.modules} required`,
    );
  }
  if (
    !initialHome ||
    !existsSync(join(process.env.HOME ?? '', markerName)) ||
    readFileSync(join(process.env.HOME!, markerName), 'utf8') !== 'native-profile-fixture-only' ||
    resolve(homedir()) !== resolve(process.env.HOME!) ||
    resolve(homedir()) !== resolve(process.env.USERPROFILE!)
  ) {
    throw new Error('private matching HOME/USERPROFILE required before profile fixture I/O');
  }
}

beforeEach(() => {
  requirePrivateHome();
  if (!process.env.NATIVE_PROFILE_CHILD_PROJECT) {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'native-profile-case-')));
    ownedRoots.push(root);
    process.env.HOME = process.env.USERPROFILE = join(root, 'home');
    markOwnedHome(homedir());
  }
  requirePrivateHome();
  _setAuthorProfilePathForTest(
    join(resolveClosureConfigDir({ homedir: homedir() }), 'author_profile.md'),
  );
});
afterEach(async () => {
  for (const host of profileHosts.values()) await host.close();
  profileHosts.clear();
  profileAutoHooks.clear();
  closeDb();
  _setAuthorProfilePathForTest(null);
  process.env.HOME = initialHome;
  process.env.USERPROFILE = initialUserProfile;
});

export async function profileFixture(
  options: {
    project?: string;
    seed?: boolean;
    note?: string;
    autoApply?: boolean;
    preSettle?: () => void;
    now?: () => number;
    initialProfile?: string;
  } = {},
) {
  requirePrivateHome();
  const project =
    options.project ?? realpathSync.native(mkdtempSync(join(tmpdir(), 'native-profile-project-')));
  if (options.initialProfile !== undefined) {
    mkdirSync(dirname(getAuthorProfilePath()), { recursive: true });
    writeFileSync(getAuthorProfilePath(), options.initialProfile);
  }
  if (options.seed !== false) {
    saveProject(project, createEmptyProjectDocument('Private profile fixture', 'novel'));
    ensureProject({
      name: 'Private profile fixture',
      type: 'novel',
      localFingerprint: project,
      path: project,
    });
  }
  allowPath(project);
  const calls: unknown[] = [];
  let produced = options.seed === false;
  const gateway = createGatewayModels({
    gatewayDispatch: async (call): Promise<TextGenerationResponse> => {
      calls.push(call);
      const first = !produced;
      produced = true;
      return {
        model: MODEL.modelId,
        text: first ? '' : 'Offline profile proposal complete.',
        finishReason: first ? 'tool_use' : 'stop',
        usage: { promptTokens: 6, completionTokens: 4, totalTokens: 10 },
        ...(first
          ? {
              toolCalls: [
                {
                  id: 'profile-call',
                  name: 'author_profile_update',
                  arguments: JSON.stringify({
                    note: options.note ?? 'Prefer concrete examples.',
                    ...(options.autoApply ? { autoApply: true } : {}),
                  }),
                },
              ],
            }
          : {}),
      };
    },
  });
  gateway.setModelHardLimits(MODEL.keyId, MODEL.modelId, {
    version: 1,
    provenance: 'private-profile-fixture',
    contextWindow: 1024,
    maxOutputTokens: 512,
  });
  const host = await openClosureDialogueHost({
    projectPath: project,
    gateway,
    research: true,
    authorApplication: true,
    resolveWorkbenchIdentity: () => {
      const res = resolveProjectWorkIdentity(project);
      if (!res.ok) throw new Error(`workbench-identity-${res.errorKind}`);
      return res.identity;
    },
    runBudgetPlans: { resolve: () => ({ ceilingTokens: 100000 }) },
    ...(options.preSettle ? { onAuthorApplyPreSettle: options.preSettle } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
  profileHosts.set(project, host);
  if (options.seed === false)
    await host.ports.readNativeSessionHistory!({
      projectPath: project,
      sessionId: 'owner',
      limit: 1,
    });
  const tools = [
    {
      id: 'author_profile_update',
      description: 'Private native profile producer',
      parametersJson: { type: 'object', properties: {}, additionalProperties: true },
    },
  ];
  let operationCapture: ReturnType<typeof captureNativeAuthorOperation>;
  if (options.autoApply && options.seed !== false) {
    operationCapture = captureNativeAuthorOperation(
      { projectPath: project, permissionMode: 'execution', tools, roleToolCandidates: {} },
      { planId: 'profile-plan' },
      () => ({ ceilingTokens: 100000 }),
    );
    if (operationCapture) captureNativeOrdinarySource(operationCapture, project);
  }
  const turn = (extra: Partial<PiNativeTurnInput> = {}): PiNativeTurnInput => ({
    projectPath: project,
    sessionId: 'owner',
    requestId: 'profile-original',
    userContent: 'Observe one author preference.',
    systemPrompt: 'Offline private fixture.',
    modelRef: MODEL,
    role: 'writer',
    tools,
    thinkingLevel: 'off',
    permissionMode: options.autoApply ? 'execution' : 'suggest',
    maxRounds: 4,
    ...(operationCapture ? { operationCapture } : {}),
    sourceRevisions: { source: 'accepted-profile-v1' },
    runPlan: { planId: 'profile-plan' },
    abort: new AbortController().signal,
    onEvent: () => undefined,
    ...extra,
  });
  let workbenchGranted = false;
  const execute = async (call: PiNativeToolCall) => {
    const args = call.args as Record<string, unknown>;
    if (options.autoApply && options.seed !== false && !workbenchGranted) {
      workbenchGranted = true;
      const scope = {
        taskId: 'profile-original',
        goal: 'Append one bounded author profile note',
        targets: [{ domain: 'profile' as const, id: 'author' }],
        toolIds: ['author_profile_update'],
        termination: { kind: 'task' as const, taskId: 'profile-original' },
      };
      const wb = await host.ports.readNativeWorkbench!({
        projectPath: project,
        sessionId: 'owner',
      });
      const req = await host.ports.requestNativeWorkbenchExecution!({
        projectPath: project,
        sessionId: 'owner',
        id: 'profile-exec-q',
        text: 'Allow author profile update',
        scope,
        expectedRevision: wb?.revision ?? 0,
      });
      await host.ports.answerNativeWorkbenchExecution!({
        projectPath: project,
        sessionId: 'owner',
        id: 'profile-exec-a',
        questionId: 'profile-exec-q',
        text: 'Allow',
        allow: true,
        scope,
        expectedRevision: req.revision,
      });
    }
    return authorProfileUpdateHandler({
      params: args,
      projectDir: project,
      sessionId: 'owner',
      abort: new AbortController().signal,
      nativeTurnReference: {
        sessionId: 'owner',
        originalRequestId: 'profile-original',
        toolOccurrence: {
          kind: 'live-tool',
          sourceMessageId: call.sourceMessageId,
          callId: call.callId,
          callIndex: call.callIndex,
          toolName: call.toolName,
        },
      },
    });
  };
  const pending = async (): Promise<readonly AuthorSessionCandidate[]> => {
    const result = await host.authorApplication!.sessionPending(project, 'owner');
    if (result.status !== 'accepted') throw new Error(result.reason);
    return result.candidates;
  };
  return { project, host, calls, turn, execute, pending, profilePath: getAuthorProfilePath() };
}
