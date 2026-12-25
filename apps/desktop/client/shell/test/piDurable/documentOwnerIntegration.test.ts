import type { Material } from '@closure/shared-contracts';
import { DEFAULT_SINGLE_INSTANCE_LEASE_MS } from '../../main/runtime/piDurable/ownerFence';
import { materialIdFor } from '../../main/ipc/toolHandlers/materialIngest';
import { getProjectDocumentParseIndexResources } from '../../main/runtime/piDurable/dialogueHostRegistry';
import * as indexConsumer from '../../main/db/documentParseIndexConsumer';
import * as vectorIntegration from '../../main/db/vectorIntegration';
import {
  getMaterialRow,
  upsertMaterialRow,
  derivedRelPathForMaterial,
  withMaterialResourceAdmission,
} from '../../main/db/materialIndexer';
import { readDocumentParseSource } from '../../main/research/documentParseSource';
import {
  newDocumentParseJob,
  documentParseRecipe,
  type DocumentParseOriginal,
} from '../../main/research/documentParseJob';
import { captureDocumentParserConfig } from '../../main/research/docParserConfigV2';
import {
  decodeDocumentParseArchive,
  persistDocumentParseArchive,
  documentParseManifestHash,
} from '../../main/research/documentParseArtifacts';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import JSZip from 'jszip';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { defineExtension } from '@earendil-works/pi-durable';
import type { BetterSqliteTransactionContext } from '../../main/runtime/piDurable/sqliteAdapter';
import { currentCommitSeq } from '../../main/runtime/piDurable/hostFacts';
import * as documentContext from '../../main/runtime/piDurable/nativeInboxDocumentContext';
import {
  DEFAULT_DOC_PARSER_V2_SETTINGS,
  WORKSPACE_DIRECTORY_NAME,
} from '@closure/shared-contracts';
import type { IpcMainInvokeEvent } from 'electron';
const ipc = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  projectPath: '',
  encryption: false,
  association: undefined as { sender: unknown } | undefined,
  generate: undefined as (() => unknown) | undefined,
  parserFetch: undefined as ((url: string, init?: RequestInit) => Promise<Response>) | undefined,
}));
vi.mock('electron', () => ({
  ipcMain: {
    handle: (name: string, fn: (...args: unknown[]) => unknown) => ipc.handlers.set(name, fn),
  },
  safeStorage: {
    isEncryptionAvailable: () => ipc.encryption,
    encryptString: (text: string) => Buffer.from('v10' + text),
    decryptString: (bytes: Buffer) => bytes.subarray(3).toString(),
    getSelectedStorageBackend: () => 'gnome_libsecret',
  },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../../main/core/watchedProjectRegistry', () => ({
  getSenderWatchedProjectDir: (id: number) => (id === 891 ? ipc.projectPath : undefined),
  getSenderWatchedProjectAssociation: () => ipc.association,
}));
vi.mock('../../main/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveModel: (ref: { keyId: string; modelId: string }) => ({
      ...ref,
      protocol: 'openai-compatible',
    }),
    handleGenerateText: () => {
      if (!ipc.generate) throw new Error('unexpected transport');
      return ipc.generate();
    },
    handleGenerateTextStream: () => {
      if (!ipc.generate) throw new Error('unexpected transport');
      return ipc.generate();
    },
  })),
);
vi.mock('../../main/research/researchSession', () => ({
  getResearchSession: () => ({
    fetch: (url: string, init?: RequestInit) => {
      if (!ipc.parserFetch) throw new Error('unexpected parser transport');
      return ipc.parserFetch(url, init);
    },
  }),
}));
vi.mock('node:dns/promises', () => ({
  lookup: async () => [{ address: '93.184.216.34', family: 4 }],
}));
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import * as dialogueHost from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '../../main/runtime/piDurable/modelsGateway';
import { resolveProjectWorkIdentity } from '../../main/fs/sourceObserver';
import { ensureProject } from '../../main/db/projectRepository';
import { closeDb } from '../../main/db';
import { allowPath, revokePath } from '../../main/core/pathGuard';
import { currentNativeInboxDocumentContext } from '../../main/runtime/piDurable/nativeInboxDocumentContext';
import { parseNativeInboxDocumentFromMain } from '../../main/runtime/piDurable/nativeInboxDocumentParser';
import * as parser from '../../main/research/documentParseService';
import { registerDocumentParseIpc } from '../../main/ipc/documentParseIpc';
import {
  ensureDialogueHost,
  ensureDocumentParserOwnerForProject,
  readProjectDocumentParseIndex,
  closeDialogueHostsForProject,
} from '../../main/runtime/piDurable/dialogueHostRegistry';
import { handleToolExecute } from '../../main/ipc/toolExecution';
import { _setModelConfigDirForTest } from '../../main/ipc/configIpc';
import {
  prepareDocParserConfigWrite,
  readDocParserV2View,
} from '../../main/research/docParserConfigV2';
import { createDocumentParseNativeStore } from '../../main/research/documentParseNativeStore';
import type { DocumentParseJobOriginal } from '../../main/research/documentParseJob';
import { captureAuthorizedNativeProject } from '../../main/core/nativeProjectAuthority';
import { createNativeRestoreWriteOwner } from '../../main/runtime/piDurable/nativeRestoreAuthorWrite';
import { sealProjectWritesForRestore } from '../../main/fs/projectWriteLock';
import { rmBestEffort } from '../rmBestEffort';
const root = mkdtempSync(join(process.env.NATIVE_DOCUMENT_FIXTURE_ROOT ?? tmpdir(), 'doc-'));
allowPath(root);
const hosts: ClosureDialogueHost[] = [];
const registeredProjects: string[] = [];
const modelRef = { keyId: 'document-owner', modelId: 'synthetic-model' };
afterEach(async () => {
  while (hosts.length) await hosts.pop()!.close();
  while (registeredProjects.length) await closeDialogueHostsForProject(registeredProjects.pop()!);
  ipc.encryption = false;
  ipc.generate = undefined;
  ipc.parserFetch = undefined;
  ipc.association = undefined;
  _setModelConfigDirForTest(null);
  vi.restoreAllMocks();
});
afterAll(() => {
  closeDb();
  revokePath(root);
  rmBestEffort(root);
});
function project(name: string) {
  const projectPath = join(root, name);
  mkdirSync(projectPath);
  writeFileSync(
    join(projectPath, 'project.yaml'),
    JSON.stringify({ meta: { id: 'work-' + name, name }, novel: { chapters: [] } }),
  );
  ensureProject({ name, type: 'novel', localFingerprint: projectPath, path: projectPath });
  const identity = () => {
    const current = resolveProjectWorkIdentity(projectPath);
    if (!current.ok) throw new Error(current.errorKind);
    return current.identity;
  };
  return { projectPath, identity };
}
async function open(name: string, gateway = createGatewayModels()) {
  const p = project(name),
    host = await openClosureDialogueHost({
      projectPath: p.projectPath,
      gateway,
      resolveWorkIdentity: p.identity,
    });
  hosts.push(host);
  return { ...p, host };
}
it('renews only explicit Main parser admissions on an idle actual owner and keeps stored guards readonly', async () => {
  let clock = Date.now();
  const p = project('parser-idle-first-start');
  const host = await openClosureDialogueHost({
    projectPath: p.projectPath,
    resolveWorkIdentity: p.identity,
    authorApplication: true,
    now: () => clock,
  });
  hosts.push(host);
  const register = vi.spyOn(parser, 'registerDocumentParseNativeOwner');
  await host.ensureAuthorApplicationLane();
  const lease = () => {
    const db = new Database(
      join(p.projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime/pi-durable.sqlite'),
      { readonly: true, fileMustExist: true },
    );
    try {
      const row = db
        .prepare<[], { owner_id: string; owner_epoch: number; lease_expires_at_ms: number }>(
          'SELECT owner_id,owner_epoch,lease_expires_at_ms FROM closure_pi_owner WHERE singleton=1',
        )
        .get();
      if (!row) throw new Error('actual parser owner lease unavailable');
      return row;
    } finally {
      db.close();
    }
  };
  expect(register).not.toHaveBeenCalled();
  const initial = lease();
  clock = initial.lease_expires_at_ms + 1;
  await expect(host.registerDocumentParser()).rejects.toThrow(
    'native-document-owner-lease-expired',
  );
  expect(register).not.toHaveBeenCalled();
  expect(lease()).toEqual(initial);
  // This callback represents the external Main admission boundary only. The
  // actual Host/runtime/registration below are not mocked; no worker/OCR runs.
  let currentMain = true;
  const admission = vi.fn(() => {
    if (!currentMain) throw new Error('parser-main-admission-revoked');
  });
  await host.registerDocumentParser(admission);
  expect(admission).toHaveBeenCalledTimes(2);
  expect(register).toHaveBeenCalledOnce();
  const input = register.mock.calls[0][0],
    renewed = lease();
  expect(input.artifactRoot).toBe(
    join(p.projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime/parser-artifacts'),
  );
  expect(renewed).toEqual({
    ...initial,
    lease_expires_at_ms: clock + DEFAULT_SINGLE_INSTANCE_LEASE_MS,
  });
  input.assertCurrent();
  currentMain = false;
  input.assertCurrent();
  expect(admission).toHaveBeenCalledTimes(2);
  clock = renewed.lease_expires_at_ms + 1;
  expect(() => input.assertCurrent()).toThrow('native-document-owner-lease-expired');
  expect(lease()).toEqual(renewed);
  await expect(host.registerDocumentParser()).rejects.toThrow(
    'native-document-owner-lease-expired',
  );
  await expect(host.registerDocumentParser(admission)).rejects.toThrow(
    'parser-main-admission-revoked',
  );
  expect(lease()).toEqual(renewed);
  expect(register).toHaveBeenCalledOnce();
  expect(await input.runtime.adapter.all('SELECT * FROM closure_pi_attempts')).toEqual([]);
  await host.close();
  const closed = lease();
  await expect(host.registerDocumentParser(admission)).rejects.toThrow(
    'native-document-intake-closed',
  );
  expect(lease()).toEqual(closed);
});

it('explicit project registration uses one real host runtime and unregisters only after successful close', async () => {
  const register = vi.spyOn(parser, 'registerDocumentParseNativeOwner');
  const f = await open('singleflight');
  expect(register).not.toHaveBeenCalled();
  await Promise.all([
    f.host.registerDocumentParser(),
    f.host.registerDocumentParser(),
    f.host.registerDocumentParser(),
  ]);
  expect(register).toHaveBeenCalledTimes(1);
  const input = register.mock.calls[0][0];
  expect(input.namespace).toEqual({
    kind: 'project',
    projectPath: f.projectPath,
    workId: f.identity().workId,
    registryId: f.identity().registryId,
  });
  expect(input.artifactRoot).toBe(join(f.projectPath, '.closure/runtime/parser-artifacts'));
  input.assertCurrent();
  // Task10 also calls this qualifier from its real store's before-COMMIT hook.
  expect(() => input.runtime.adapter.transactionSync(() => input.assertCurrent())).not.toThrow();
  await f.host.close();
  expect(() => input.assertCurrent()).toThrow();
  const reopened = await openClosureDialogueHost({
    projectPath: f.projectPath,
    resolveWorkIdentity: f.identity,
  });
  hosts.push(reopened);
  await reopened.registerDocumentParser();
  expect(register).toHaveBeenCalledTimes(2);
});
it('close during actual asynchronous host/import registration prevents late owner installation', async () => {
  const register = vi.spyOn(parser, 'registerDocumentParseNativeOwner');
  const f = await open('close-race');
  const registering = f.host.registerDocumentParser();
  const closing = f.host.close();
  await expect(registering).rejects.toThrow('native-document-intake-closed');
  await closing;
  expect(register).not.toHaveBeenCalled();
  await expect(f.host.registerDocumentParser()).rejects.toThrow('native-document-intake-closed');
});
it('project index reader stays inert and delegates only to its actual registered Task10 handle', async () => {
  const register = vi.spyOn(parser, 'registerDocumentParseNativeOwner');
  const f = await open('index-reader-handle');
  const locator = {
    namespace: {
      kind: 'project' as const,
      projectPath: f.projectPath,
      workId: f.identity().workId,
      registryId: f.identity().registryId,
    },
    sourceId: 'missing-source',
    jobId: 'missing-job',
  };
  await expect(f.host.documentParseIndexRead(locator)).rejects.toThrow(
    'native-document-owner-unavailable',
  );
  expect(register).not.toHaveBeenCalled();
  await f.host.registerDocumentParser();
  const registration = register.mock.results[0]
    .value as parser.DocumentParseNativeOwnerRegistration;
  const actualRead = vi.spyOn(registration, 'documentParseIndexRead');
  await expect(f.host.documentParseIndexRead(locator)).rejects.toThrow(
    'mineru-index-native-documents-unavailable',
  );
  expect(actualRead).toHaveBeenCalledExactlyOnceWith(locator);
  expect(register).toHaveBeenCalledTimes(1);
  await f.host.close();
  await expect(f.host.documentParseIndexRead(locator)).rejects.toThrow(
    'native-document-intake-closed',
  );
});
it('project index registry routing never creates a runtime or parser for an absent reader owner', async () => {
  const register = vi.spyOn(parser, 'registerDocumentParseNativeOwner');
  const f = project('index-reader-registry');
  const locator = {
    namespace: {
      kind: 'project' as const,
      projectPath: f.projectPath,
      workId: f.identity().workId,
      registryId: f.identity().registryId,
    },
    sourceId: 'missing-source',
    jobId: 'missing-job',
  };
  await expect(readProjectDocumentParseIndex(locator)).rejects.toThrow(
    'native-document-owner-unavailable',
  );
  expect(register).not.toHaveBeenCalled();
  await ensureDocumentParserOwnerForProject(f.projectPath);
  registeredProjects.push(f.projectPath);
  const registration = register.mock.results[0]
    .value as parser.DocumentParseNativeOwnerRegistration;
  const actualRead = vi.spyOn(registration, 'documentParseIndexRead');
  await expect(readProjectDocumentParseIndex(locator)).rejects.toThrow(
    'mineru-index-native-documents-unavailable',
  );
  expect(actualRead).toHaveBeenCalledExactlyOnceWith(locator);
  expect(register).toHaveBeenCalledTimes(1);
});
it.each(['host', 'registry'] as const)(
  'project %s opening is entered before its first await and joined by the real intake fence',
  async (route) => {
    const register = vi.spyOn(parser, 'registerDocumentParseNativeOwner');
    const f = project('opening-' + route);
    const host =
      route === 'host'
        ? await openClosureDialogueHost({
            projectPath: f.projectPath,
            resolveWorkIdentity: f.identity,
          })
        : undefined;
    if (host) hosts.push(host);
    else registeredProjects.push(f.projectPath);
    const activate = () =>
      host ? host.registerDocumentParser() : ensureDocumentParserOwnerForProject(f.projectPath);
    const opening = activate();
    const outcome = opening.then(
      () => undefined,
      (error: unknown) => error,
    );
    // Activation has entered the real operation, but its first awaited native
    // open has not completed. Seal must observe that original opening promise.
    const fence = parser.sealDocumentParseIntake();
    const draining = fence.drain();
    const drainOutcome = draining.then(
      () => undefined,
      (error: unknown) => error,
    );
    try {
      const error = await outcome;
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe('mineru-native-owner-opening-expired');
      const drainError = await drainOutcome;
      expect(drainError).toBeInstanceOf(AggregateError);
      expect((drainError as AggregateError).errors).toContain(error);
      expect(register.mock.results.filter((result) => result.type === 'return')).toHaveLength(0);
      await expect(activate()).rejects.toThrow('mineru-native-intake-sealed');
    } finally {
      await Promise.allSettled([opening, draining]);
      fence.resume();
    }
    // Resuming never revives the expired scope: the actual entrypoint must enter
    // a fresh one, reusing its existing host rather than making another owner.
    await activate();
    expect(register.mock.results.filter((result) => result.type === 'return')).toHaveLength(1);
    expect(register.mock.calls.at(-1)![0].namespace).toEqual({
      kind: 'project',
      projectPath: f.projectPath,
      workId: f.identity().workId,
      registryId: f.identity().registryId,
    });
  },
);
it('project registration rebind uses the replacement host and its same held reader after actual drain and unregister', async () => {
  const register = vi.spyOn(parser, 'registerDocumentParseNativeOwner');
  const f = await open('opening-rebind');
  await f.host.registerDocumentParser();
  const original = register.mock.calls[0][0];
  const locator = {
    namespace: {
      kind: 'project' as const,
      projectPath: f.projectPath,
      workId: f.identity().workId,
      registryId: f.identity().registryId,
    },
    sourceId: 'missing-source',
    jobId: 'missing-job',
  };
  const fence = parser.sealDocumentParseIntake();
  let rebound = false,
    replacement: ClosureDialogueHost | undefined;
  try {
    fence.stopWaiting();
    await fence.drain();
    await expect(f.host.documentParseIndexRead(locator)).rejects.toThrow(
      'mineru-native-intake-sealed',
    );
    await f.host.close();
    expect(() => original.assertCurrent()).toThrow('native-document-owner-unavailable');
    replacement = await fence.rebind(async () => {
      const host = await openClosureDialogueHost({
        projectPath: f.projectPath,
        resolveWorkIdentity: f.identity,
      });
      replacement = host;
      hosts.push(host);
      await Promise.all([host.registerDocumentParser(), host.registerDocumentParser()]);
      return host;
    });
    rebound = true;
    expect(register).toHaveBeenCalledTimes(2);
    const current = register.mock.calls[1][0];
    expect(current.runtime).not.toBe(original.runtime);
    expect(current.namespace).toEqual(original.namespace);
    expect(current.artifactRoot).toBe(original.artifactRoot);
    current.assertCurrent();
    const registration = register.mock.results[1]
      .value as parser.DocumentParseNativeOwnerRegistration;
    const read = vi.spyOn(registration, 'documentParseIndexRead');
    await expect(replacement.documentParseIndexRead(locator)).rejects.toThrow(
      'mineru-index-native-documents-unavailable',
    );
    expect(read).toHaveBeenCalledExactlyOnceWith(locator);
  } finally {
    if (!rebound) {
      await f.host.close();
      await replacement?.close();
      await fence.drain();
      fence.resume();
    }
  }
});
it('actual work replacement invalidates the installed owner without creating another owner', async () => {
  const register = vi.spyOn(parser, 'registerDocumentParseNativeOwner');
  const f = await open('work-drift');
  await f.host.registerDocumentParser();
  const input = register.mock.calls[0][0];
  input.assertCurrent();
  writeFileSync(
    join(f.projectPath, 'project.yaml'),
    JSON.stringify({ meta: { id: 'different-work' }, novel: { chapters: [] } }),
  );
  expect(() => input.assertCurrent()).toThrow('native-document-work-changed');
  await expect(f.host.registerDocumentParser()).rejects.toThrow('native-document-work-changed');
  expect(register).toHaveBeenCalledTimes(1);
});
it('captures true ordinary native parse_document input and occurrence only inside the Main tool callback', async () => {
  let calls = 0,
    seen = false,
    releaseLate!: () => void;
  const lateGate = new Promise<void>((resolve) => {
    releaseLate = resolve;
  });
  let late: Promise<void> | undefined;
  const gateway = createGatewayModels({
    gatewayDispatch: async () => {
      calls++;
      return calls === 1
        ? {
            model: modelRef.modelId,
            text: '',
            finishReason: 'tool_use',
            toolCalls: [
              {
                id: 'parse-call',
                name: 'parse_document',
                arguments: JSON.stringify({ filePath: 'inbox/a.pdf' }),
              },
            ],
            usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
          }
        : {
            model: modelRef.modelId,
            text: 'done',
            finishReason: 'stop',
            usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
          };
    },
  });
  const f = await open('native-context', gateway);
  mkdirSync(join(f.projectPath, 'inbox'));
  writeFileSync(join(f.projectPath, 'inbox/a.pdf'), Buffer.from([37, 80, 68, 70, 255, 0]));
  expect(currentNativeInboxDocumentContext()).toBeUndefined();
  let callbackError: unknown;
  const result = await f.host.ports.runNativeTurn(
    {
      projectPath: f.projectPath,
      sessionId: 'parse-session',
      requestId: 'parse-original',
      modelRef,
      userContent: 'parse the selected inbox PDF',
      tools: [
        {
          id: 'parse_document',
          description: 'Parse native source',
          parametersJson: {
            type: 'object',
            properties: { filePath: { type: 'string' } },
            required: ['filePath'],
          },
        },
      ],
      maxRounds: 2,
      permissionMode: 'default',
      abort: new AbortController().signal,
      onEvent: () => {},
    },
    async (call) => {
      try {
        const context = currentNativeInboxDocumentContext();
        expect(context).toBeDefined();
        expect(context).toMatchObject({
          kind: 'native-inbox',
          projectPath: f.projectPath,
          work: f.identity(),
          original: {
            sessionId: 'parse-session',
            originalRequestId: 'parse-original',
            toolOccurrence: {
              sourceMessageId: call.sourceMessageId,
              callId: call.callId,
              toolName: call.toolName,
            },
          },
        });
        context!.assertCurrent();
        seen = true;
        late = (async () => {
          await lateGate;
          expect(() => currentNativeInboxDocumentContext()).toThrow('native-inbox-context-expired');
          expect(() => context!.assertCurrent()).toThrow('native-inbox-context-expired');
        })();
        return {
          output: 'context captured; parser execution not invoked by this test',
          isError: false,
        };
      } catch (error) {
        callbackError = error;
        return { output: 'fixture failed', isError: true };
      }
    },
  );
  releaseLate();
  await late;
  if (callbackError) throw callbackError;
  expect(result).toMatchObject({ status: 'completed' });
  expect(seen).toBe(true);
  expect(calls).toBe(2);
  expect(currentNativeInboxDocumentContext()).toBeUndefined();
});

it('Main state read stays inert while explicit project action registers the same registry host before source refusal', async () => {
  const p = project('ipc-action');
  ipc.projectPath = p.projectPath;
  const host = await ensureDialogueHost(p.projectPath);
  registeredProjects.push(p.projectPath);
  hosts.push(host);
  const activate = vi.spyOn(host, 'registerDocumentParser');
  registerDocumentParseIpc();
  const frame = {},
    event = { sender: { id: 891, mainFrame: frame, isDestroyed: () => false }, senderFrame: frame };
  const target = { scope: 'project', projectPath: p.projectPath, materialId: 'nonexistent-source' };
  await ipc.handlers.get('research:document-parse-state')!(event, target);
  expect(activate).not.toHaveBeenCalled();
  const actions = Array.from({ length: 3 }, () =>
    ipc.handlers.get('research:document-parse-action')!(event, {
      target,
      action: 'start',
      expectedConfigRevision: 'synthetic-no-config',
    }),
  );
  const results = await Promise.allSettled(actions);
  for (const result of results) {
    expect(result.status).toBe('rejected');
    if (result.status === 'rejected')
      expect(String(result.reason)).toContain('mineru-material-unavailable');
  }
  expect(activate).toHaveBeenCalledTimes(3);
  // No material, job or successful parser result was fabricated to qualify this activation.
});

it('renews only fresh Main status reads of the original registered pending parser job', async () => {
  let clock = Date.now();
  const openActual = dialogueHost.openClosureDialogueHost;
  const opened = vi
    .spyOn(dialogueHost, 'openClosureDialogueHost')
    .mockImplementation((options) => openActual({ ...options, now: () => clock }));
  const register = vi.spyOn(parser, 'registerDocumentParseNativeOwner');
  const p = project('parser-main-state-idle');
  ipc.projectPath = p.projectPath;
  registerDocumentParseIpc();
  const frame = {},
    event = { sender: { id: 891, mainFrame: frame, isDestroyed: () => false }, senderFrame: frame };
  const stateHandler = ipc.handlers.get('research:document-parse-state')!;
  const actionHandler = ipc.handlers.get('research:document-parse-action')!;
  const coldTarget = {
    scope: 'project',
    projectPath: p.projectPath,
    materialId: 'not-yet-registered',
  };
  expect(await stateHandler(event, coldTarget)).toMatchObject({
    jobs: [],
    unavailableReason: 'mineru-native-owner-unavailable',
  });
  expect(opened).not.toHaveBeenCalled();
  expect(register).not.toHaveBeenCalled();
  const databasePath = join(p.projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime/pi-durable.sqlite');
  expect(existsSync(databasePath)).toBe(false);

  const host = await ensureDialogueHost(p.projectPath);
  registeredProjects.push(p.projectPath);
  hosts.push(host);
  await stateHandler(event, coldTarget);
  expect(opened).toHaveBeenCalledOnce();
  expect(register).not.toHaveBeenCalled();
  expect(existsSync(databasePath)).toBe(false);
  const configDir = join(root, 'parser-main-state-config');
  mkdirSync(configDir);
  _setModelConfigDirForTest(configDir);
  ipc.encryption = true;
  const change = prepareDocParserConfigWrite({
    v2: {
      version: 2,
      expectedRevision: readDocParserV2View().revision,
      ...DEFAULT_DOC_PARSER_V2_SETTINGS,
      mode: 'online',
      onlineApiKey: 'synthetic-parser-key',
    },
  });
  try {
    change.commit();
  } finally {
    change.release();
  }
  const materials = join(p.projectPath, 'materials');
  mkdirSync(materials);
  const sourcePath = join(materials, 'pending.pdf');
  writeFileSync(sourcePath, onePagePdf());
  const source = readDocumentParseSource(sourcePath, materials),
    identity = p.identity();
  const material: Material = {
    materialId: materialIdFor('project', 'materials/pending.pdf', identity.registryId),
    name: 'Pending registered PDF',
    kind: 'reference',
    chapters: [],
    chunkSpans: [],
    scope: 'project',
    projectId: identity.registryId,
    format: 'pdf',
    status: 'ready',
    contentHash: 'sha256:' + createHash('sha256').update('before extraction').digest('hex'),
    sourceByteHash: 'sha256:' + source.source.sha256,
    quality: {
      ok: true,
      scanned: false,
      nonUtf8: false,
      parseNotes: [],
      charCount: 0,
      chapterDetection: { method: 'none', confidence: 'low', matchedFormats: [] },
    },
    provenance: {
      sourcePath: 'materials/pending.pdf',
      medium: 'pdf',
      tier: 'original',
      via: 'status-read-fixture',
      extractor: 'mineru',
      ingestedAt: '2026-11-04',
      author: null,
      lang: null,
      originDate: null,
      description: null,
      url: null,
    },
  };
  upsertMaterialRow(material);
  const target = { scope: 'project', projectPath: p.projectPath, materialId: material.materialId };
  const waiting = deferred(),
    release = deferred();
  let posts = 0,
    uploads = 0,
    polls = 0;
  // Only the remote parser transport is a fixture. Main Start, source/original
  // capture, native job writes and state reads use the actual registered owner.
  ipc.parserFetch = async (url, init) => {
    if (url === 'https://mineru.net/api/v4/file-urls/batch') {
      expect(init?.method).toBe('POST');
      posts++;
      return Response.json({
        code: 0,
        data: {
          batch_id: 'status-read-batch',
          file_urls: ['https://upload.synthetic.invalid/pending'],
        },
      });
    }
    if (url === 'https://upload.synthetic.invalid/pending') {
      expect(init?.method).toBe('PUT');
      uploads++;
      return new Response(null, { status: 204 });
    }
    expect(url).toBe('https://mineru.net/api/v4/extract-results/batch/status-read-batch');
    polls++;
    waiting.resolve();
    await release.promise;
    return new Response(null, { status: 503 });
  };
  const action = Promise.resolve(
    actionHandler(event, {
      target,
      action: 'start',
      expectedConfigRevision: readDocParserV2View().revision,
    }),
  );
  const actionResult = action.then(
    (value) => ({ ok: true as const, value }),
    (error) => ({ ok: false as const, error }),
  );
  try {
    await Promise.race([
      waiting.promise,
      actionResult.then((result) => {
        if (!result.ok) throw result.error;
        throw new Error('actual Start did not reach parser waiting boundary');
      }),
    ]);
    expect(register).toHaveBeenCalledOnce();
    const input = register.mock.calls[0][0];
    const store = createDocumentParseNativeStore(
      input.runtime,
      JSON.stringify(input.namespace),
      input.assertCurrent,
    );
    const jobs = await store.list(material.materialId);
    expect(jobs).toHaveLength(1);
    const job = jobs[0];
    expect(job).toMatchObject({
      status: 'pending',
      stages: { execution: 'running', fetch: 'pending', persist: 'pending' },
      original: {
        namespace: { kind: 'project', workId: identity.workId, registryId: identity.registryId },
        sourceRef: { work: identity, domain: 'material', sourceId: material.materialId },
        sourceByteHash: material.sourceByteHash,
      },
    });
    const lease = () => {
      const db = new Database(databasePath, { readonly: true, fileMustExist: true });
      try {
        const row = db
          .prepare<[], { owner_id: string; owner_epoch: number; lease_expires_at_ms: number }>(
            'SELECT owner_id,owner_epoch,lease_expires_at_ms FROM closure_pi_owner WHERE singleton=1',
          )
          .get();
        if (!row) throw new Error('actual parser owner lease unavailable');
        return row;
      } finally {
        db.close();
      }
    };
    const initial = lease();
    clock += DEFAULT_SINGLE_INSTANCE_LEASE_MS + 1;
    expect(() => input.assertCurrent()).toThrow('native-document-owner-lease-expired');
    await expect(store.read(job.jobId)).rejects.toThrow('native-document-owner-lease-expired');
    expect(lease()).toEqual(initial);
    const admission = vi.spyOn(host, 'admitDocumentParserStateRead');
    expect(await stateHandler(event, target)).toMatchObject({
      jobs: [
        {
          jobId: job.jobId,
          status: job.status,
          stages: job.stages,
          sourceRevision: job.original.sourceRef.revision,
          sourceByteHash: job.original.sourceByteHash,
        },
      ],
    });
    const renewed = lease();
    expect(renewed).toEqual({
      ...initial,
      lease_expires_at_ms: clock + DEFAULT_SINGLE_INSTANCE_LEASE_MS,
    });
    expect(await store.read(job.jobId)).toEqual(job);
    expect(await store.list(material.materialId)).toEqual(jobs);
    expect({ posts, uploads, polls }).toEqual({ posts: 1, uploads: 1, polls: 1 });
    expect(opened).toHaveBeenCalledOnce();
    expect(register).toHaveBeenCalledOnce();

    const result = admission.mock.results[0];
    if (result.type !== 'return' || !result.value)
      throw new Error('original readonly return bookend required');
    const finalBookend = result.value;
    finalBookend();
    clock += DEFAULT_SINGLE_INSTANCE_LEASE_MS + 1;
    expect(() => finalBookend()).toThrow('native-document-owner-lease-expired');
    expect(lease()).toEqual(renewed);
    ipc.projectPath = '';
    await expect(stateHandler(event, target)).rejects.toThrow('mineru-project-frame-mismatch');
    expect(lease()).toEqual(renewed);
    ipc.projectPath = p.projectPath;
    const projectFile = join(p.projectPath, 'project.yaml'),
      projectBefore = readFileSync(projectFile);
    writeFileSync(
      projectFile,
      JSON.stringify({ meta: { id: 'replacement-work' }, novel: { chapters: [] } }),
    );
    try {
      await expect(stateHandler(event, target)).rejects.toThrow('native-document-work-changed');
      expect(lease()).toEqual(renewed);
    } finally {
      writeFileSync(projectFile, projectBefore);
    }
    const db = new Database(databasePath);
    try {
      db.prepare('UPDATE closure_pi_owner SET owner_epoch=owner_epoch+1 WHERE singleton=1').run();
      await expect(stateHandler(event, target)).rejects.toThrow('fence violated');
      expect(lease()).toEqual({ ...renewed, owner_epoch: renewed.owner_epoch + 1 });
    } finally {
      db.prepare('UPDATE closure_pi_owner SET owner_epoch=? WHERE singleton=1').run(
        renewed.owner_epoch,
      );
      db.close();
    }
    await stateHandler(event, target);
    expect(await store.read(job.jobId)).toEqual(job);
    expect(register).toHaveBeenCalledOnce();
  } finally {
    release.resolve();
    await actionResult;
  }
  const completedAction = await actionResult;
  if (!completedAction.ok) throw completedAction.error;
  // The fixture releases a remote failure, never a successful OCR/model result.
  await host.close();
  await expect(stateHandler(event, target)).rejects.toThrow('native-document-intake-closed');
  expect(opened).toHaveBeenCalledOnce();
  expect(register).toHaveBeenCalledOnce();
});

it('Main parser injection without actual native context returns typed unavailable without activation or HTTP', async () => {
  const f = project('missing-context');
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  try {
    const result = await parseNativeInboxDocumentFromMain(
      f.projectPath,
      'inbox/a.pdf',
      Buffer.from('%PDF synthetic'),
    );
    expect(result).toMatchObject({
      ok: false,
      reason: 'parse-failed',
      kind: 'pdf',
      error: 'native-context-unavailable',
    });
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('registered project owner rejects real persisted lease expiry and a foreign fence epoch', async () => {
  const register = vi.spyOn(parser, 'registerDocumentParseNativeOwner');
  const f = await open('owner-fence');
  await f.host.registerDocumentParser();
  const input = register.mock.calls[0][0];
  input.assertCurrent();
  const db = new Database(join(f.projectPath, '.closure/runtime/pi-durable.sqlite'));
  const prior = db
    .prepare('SELECT lease_expires_at_ms,owner_epoch FROM closure_pi_owner WHERE singleton=1')
    .get() as { lease_expires_at_ms: number; owner_epoch: number };
  try {
    db.prepare('UPDATE closure_pi_owner SET lease_expires_at_ms=1 WHERE singleton=1').run();
    expect(() => input.assertCurrent()).toThrow('native-document-owner-lease-expired');
    db.prepare(
      'UPDATE closure_pi_owner SET lease_expires_at_ms=?,owner_epoch=owner_epoch+1 WHERE singleton=1',
    ).run(prior.lease_expires_at_ms);
    expect(() => input.assertCurrent()).toThrow('fence violated');
  } finally {
    db.prepare(
      'UPDATE closure_pi_owner SET lease_expires_at_ms=?,owner_epoch=? WHERE singleton=1',
    ).run(prior.lease_expires_at_ms, prior.owner_epoch);
    db.close();
  }
  input.assertCurrent();
});

function deferred() {
  let resolve!: () => void;
  return {
    promise: new Promise<void>((done) => {
      resolve = done;
    }),
    resolve: () => resolve(),
  };
}
function observeRegistration() {
  const actual = parser.registerDocumentParseNativeOwner;
  let input!: Parameters<typeof actual>[0], handle!: ReturnType<typeof actual>;
  const released = vi.fn();
  vi.spyOn(parser, 'registerDocumentParseNativeOwner').mockImplementation((value) => {
    input = value;
    const registered = actual(value);
    handle = Object.assign(
      () => {
        released();
        registered();
      },
      {
        sealIntake: () => registered.sealIntake(),
        stopWaiting: () => registered.stopWaiting(),
        drain: () => registered.drain(),
        documentParseIndexRead: registered.documentParseIndexRead,
        documentParseIndexReadCurrent: registered.documentParseIndexReadCurrent,
        indexDocumentParseArtifact: registered.indexDocumentParseArtifact,
      },
    );
    return handle;
  });
  return {
    get input() {
      return input;
    },
    get handle() {
      return handle;
    },
    released,
  };
}
function persistedOwner(projectPath: string) {
  const db = new Database(join(projectPath, '.closure/runtime/pi-durable.sqlite'), {
    readonly: true,
  });
  try {
    return db.prepare('SELECT * FROM closure_pi_owner WHERE singleton=1').get();
  } finally {
    db.close();
  }
}
function onePagePdf(): Buffer {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 800] /Resources << >> /Contents 4 0 R >>',
    '<< /Length 0 >>\nstream\n\nendstream',
  ];
  let text = '%PDF-1.4\n';
  const offsets = [0];
  for (const [index, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(text));
    text += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = Buffer.byteLength(text);
  text +=
    'xref\n0 5\n0000000000 65535 f \n' +
    offsets
      .slice(1)
      .map((offset) => String(offset).padStart(10, '0') + ' 00000 n \n')
      .join('');
  return Buffer.from(text + `trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
}
async function acceptedInbox(
  name: string,
  options: {
    filePath?: string;
    rawFilePath?: string;
    terminal?: boolean;
    changeBeforeDelivery?: boolean;
    queueSessionLookup?: boolean;
    lateReceiptDrift?: 'none' | 'source';
    resumeReceiptDrift?: boolean;
    postResultReadonly?: boolean;
    afterToolFault?: boolean;
  } = {},
) {
  const p = project(name);
  ipc.projectPath = p.projectPath;
  const filePath = options.filePath ?? 'inbox/a.pdf';
  const timestamp = new Date().toISOString();
  writeFileSync(
    join(p.projectPath, 'project.yaml'),
    JSON.stringify({
      meta: {
        id: 'work-' + name,
        name,
        type: 'novel',
        version: 1,
        created_at: timestamp,
        updated_at: timestamp,
      },
      novel: { chapters: [] },
      storyboard: { shots: [] },
    }),
  );
  const configDir = join(root, name + '-config');
  mkdirSync(configDir);
  _setModelConfigDirForTest(configDir);
  ipc.encryption = true;
  const config = prepareDocParserConfigWrite({
    v2: {
      version: 2,
      expectedRevision: readDocParserV2View().revision,
      ...DEFAULT_DOC_PARSER_V2_SETTINGS,
      mode: 'online',
      online: { ...DEFAULT_DOC_PARSER_V2_SETTINGS.online, modelVersion: 'vlm' },
      onlineApiKey: 'synthetic-parser-key',
    },
  });
  try {
    config.commit();
  } finally {
    config.release();
  }
  mkdirSync(join(p.projectPath, filePath.split('/')[0]));
  // Actual PDF metadata reader is allowed to report unknown coverage for this synthetic binary source.
  writeFileSync(
    join(p.projectPath, filePath),
    options.terminal
      ? onePagePdf()
      : Buffer.from('%PDF-1.4\nsynthetic native inbox fixture\n%%EOF'),
  );
  const posted = deferred(),
    stopped = deferred(),
    toolReturned = deferred();
  let posts = 0,
    modelCalls = 0,
    captured: ReturnType<typeof currentNativeInboxDocumentContext>,
    toolOutput: unknown;
  let upload = 0,
    poll = 0,
    download = 0,
    remoteDataId = '',
    remoteFileName = '';
  const markdown = '# Main native project PDF receipt\n\nActual qualified retained text.';
  const archive = new JSZip();
  archive.file('full.md', markdown);
  archive.file(
    'layout.json',
    JSON.stringify({
      _backend: 'vlm',
      _version_name: '3.4.5',
      pdf_info: [
        {
          page_idx: 0,
          page_size: [400, 800],
          para_blocks: [
            {
              type: 'text',
              bbox: [40, 80, 360, 720],
              lines: [{ spans: [{ type: 'text', content: 'Actual qualified retained text.' }] }],
            },
          ],
          discarded_blocks: [],
        },
      ],
    }),
  );
  const zip = options.terminal ? await archive.generateAsync({ type: 'uint8array' }) : undefined;
  ipc.parserFetch = async (url, init) => {
    if (options.terminal) {
      if (url === 'https://mineru.net/api/v4/file-urls/batch') {
        const body = JSON.parse(String(init?.body));
        remoteDataId = body.files[0].data_id;
        remoteFileName = body.files[0].name;
        expect(init?.method).toBe('POST');
        posts++;
        posted.resolve();
        return Response.json({
          code: 0,
          data: {
            batch_id: 'synthetic-batch',
            file_urls: ['https://upload.synthetic.invalid/source'],
          },
        });
      }
      if (url === 'https://upload.synthetic.invalid/source') {
        expect(init?.method).toBe('PUT');
        upload++;
        return new Response(null, { status: 204 });
      }
      if (url === 'https://mineru.net/api/v4/extract-results/batch/synthetic-batch') {
        poll++;
        return Response.json({
          code: 0,
          data: {
            batch_id: 'synthetic-batch',
            extract_result: [
              {
                data_id: remoteDataId,
                file_name: remoteFileName,
                state: 'done',
                full_zip_url: 'https://archive.synthetic.invalid/result.zip',
              },
            ],
          },
        });
      }
      if (url === 'https://archive.synthetic.invalid/result.zip') {
        download++;
        return new Response(Uint8Array.from(zip!).buffer, {
          headers: { 'content-type': 'application/zip' },
        });
      }
      throw new Error('unexpected synthetic parser URL');
    }
    expect(url).toBe('https://mineru.net/api/v4/file-urls/batch');
    expect(init?.method).toBe('POST');
    posts++;
    posted.resolve();
    return await new Promise<Response>((_resolve, reject) => {
      const abort = () => {
        stopped.resolve();
        reject(init?.signal?.reason);
      };
      if (init?.signal?.aborted) abort();
      else init?.signal?.addEventListener('abort', abort, { once: true });
    });
  };
  ipc.generate = () =>
    ++modelCalls === 1
      ? {
          model: modelRef.modelId,
          text: '',
          finishReason: 'tool_use',
          toolCalls: [
            {
              id: 'actual-parse',
              name: 'parse_document',
              arguments: JSON.stringify({ filePath: options.rawFilePath ?? filePath }),
            },
          ],
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        }
      : {
          model: modelRef.modelId,
          text: 'done',
          finishReason: 'stop',
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        };
  const registration = observeRegistration(),
    host = await ensureDialogueHost(p.projectPath);
  let siblingQueued = false,
    afterToolReached = false,
    readonlyQueued = false;
  let readonlyProbe: Promise<{ before: number | undefined; after: number | undefined }> | undefined;
  const siblingWrites: Promise<unknown>[] = [];
  if (
    options.queueSessionLookup ||
    options.lateReceiptDrift !== undefined ||
    options.postResultReadonly ||
    options.afterToolFault
  ) {
    await host.registerDocumentParser();
    const runtime = registration.input.runtime;
    if (options.queueSessionLookup) {
      const queued = runtime.adapter.transactionSyncQueued.bind(runtime.adapter);
      vi.spyOn(runtime.adapter, 'transactionSyncQueued').mockImplementation(async function <T>(
        fn: (tx: BetterSqliteTransactionContext) => T,
      ): Promise<T> {
        const result = await queued(fn);
        if (
          !siblingQueued &&
          result !== null &&
          typeof result === 'object' &&
          'sourceMessageId' in result &&
          'fact' in result
        ) {
          siblingQueued = true;
          const entered = deferred(),
            release = deferred();
          siblingWrites.push(
            runtime.adapter.transaction(async () => {
              entered.resolve();
              await release.promise;
            }),
          );
          await entered.promise;
          // The producer resumes while the actual sibling transaction holds the
          // queue; its mapping read must wait until the next event-loop turn.
          setImmediate(release.resolve);
        }
        return result;
      });
    }
    if (options.postResultReadonly)
      runtime.adapter.appendBeforeCommitHook((tx) => {
        if (readonlyQueued) return;
        const row = tx.getSync<{ record: string }>(
          "SELECT record FROM tasks WHERE json_extract(record,'$.kind')='pi.tool' AND json_extract(record,'$.state.status')='terminal' LIMIT 1",
        );
        const task = row ? JSON.parse(row.record) : undefined;
        const entryId = task?.state?.outcome?.result?.entryId;
        const entry =
          entryId === undefined
            ? undefined
            : tx.getSync<{ record: string }>('SELECT record FROM entries WHERE id=?', entryId);
        if (!entry || JSON.parse(entry.record).kind !== 'pi.tool-result') return;
        readonlyQueued = true;
        const before = currentCommitSeq(tx);
        // Queue behind the actual successful tool commit, before a following
        // native commit can allocate another durable sequence. No await in hook.
        readonlyProbe = runtime.adapter.transactionSyncQueued((read) => ({
          before,
          after: currentCommitSeq(read),
        }));
        void readonlyProbe.catch(() => {});
      });
    if (options.lateReceiptDrift !== undefined || options.afterToolFault)
      runtime.registry.install(
        defineExtension({
          name: 'fixture.document-final-await',
          hooks: [
            {
              task: 'pi.tool',
              handlers: {
                afterTool: async () => {
                  await Promise.resolve();
                  afterToolReached = true;
                  // Pi reports/swallow ordinary hook throws. This returned public result
                  // fails in finalResult after the hook dispatcher, so the actual scheduler
                  // must commit a terminal fault without appending a ToolResult.
                  if (options.afterToolFault)
                    return {
                      get output(): never {
                        throw new Error('owned-document-afterTool-fault');
                      },
                    };
                  if (options.lateReceiptDrift === 'source')
                    writeFileSync(
                      join(p.projectPath, filePath),
                      Buffer.from('%PDF changed in actual Pi afterTool await'),
                    );
                },
              },
            },
          ],
        }),
      );
  }
  if (options.resumeReceiptDrift) {
    const bind = documentContext.bindNativeInboxDocumentRead;
    let checks = 0;
    vi.spyOn(documentContext, 'bindNativeInboxDocumentRead').mockImplementation((assertCurrent) =>
      bind(() => {
        assertCurrent();
        if (++checks === 2)
          queueMicrotask(() =>
            writeFileSync(
              join(p.projectPath, filePath),
              Buffer.from('%PDF changed after scope final check'),
            ),
          );
      }),
    );
  }
  // The fixture owns this real registry host, including explicit failure cleanup below.
  const abort = new AbortController();
  const turn = host.ports.runNativeTurn(
    {
      projectPath: p.projectPath,
      sessionId: name,
      requestId: 'original-' + name,
      modelRef,
      userContent: 'parse inbox/a.pdf',
      tools: [
        {
          id: 'parse_document',
          description: 'Parse source',
          parametersJson: {
            type: 'object',
            properties: { filePath: { type: 'string' } },
            required: ['filePath'],
          },
        },
      ],
      maxRounds: 2,
      permissionMode: 'default',
      abort: abort.signal,
      onEvent: () => {},
    },
    async (call) => {
      captured = currentNativeInboxDocumentContext();
      try {
        const result = await handleToolExecute({
          toolId: call.toolName,
          params: call.args as Record<string, unknown>,
          projectDir: p.projectPath,
          sessionId: name,
          abort: abort.signal,
          nativeTurnReference: {
            sessionId: name,
            originalRequestId: 'original-' + name,
            toolOccurrence: {
              kind: 'live-tool',
              sourceMessageId: call.sourceMessageId,
              callId: call.callId,
              callIndex: call.callIndex,
              toolName: call.toolName,
            },
          },
        });
        toolOutput = result;
        if (options.changeBeforeDelivery) {
          await Promise.resolve();
          writeFileSync(
            join(p.projectPath, filePath),
            Buffer.from('%PDF replacement after actual parser read'),
          );
        }
        return {
          output: result.output,
          metadata: result.metadata,
          isError: Boolean(result.metadata?.error),
        };
      } finally {
        toolReturned.resolve();
      }
    },
  );
  // Consume rejection immediately, including when strict shutdown wins the final tool commit.
  const settled = Promise.allSettled([turn]).then(async (result) => {
    await Promise.allSettled(siblingWrites);
    return result;
  });
  try {
    await Promise.race([
      posted.promise,
      turn.then((result) => {
        throw new Error(
          'native parser never dispatched: ' + JSON.stringify({ result, toolOutput }),
        );
      }),
    ]);
  } catch (error) {
    await closeDialogueHostsForProject(p.projectPath);
    throw error;
  }
  const input = registration.input;
  const sourceId =
    'native-inbox:' +
    createHash('sha256')
      .update(JSON.stringify([p.identity().workId, p.identity().registryId, filePath]))
      .digest('hex');
  const store = createDocumentParseNativeStore<DocumentParseJobOriginal>(
    input.runtime,
    JSON.stringify(input.namespace),
    input.assertCurrent,
  );
  const jobs = await store.list(sourceId);
  expect(jobs).toHaveLength(1);
  expect(jobs[0]).toMatchObject({
    ...(!options.terminal ? { effect: 'create-dispatching' } : {}),
    original: { sourceKind: 'native-inbox', nativeOriginal: captured!.original },
  });
  return {
    ...p,
    host,
    registration,
    store,
    sourceId,
    initial: jobs[0],
    posted,
    stopped,
    toolReturned,
    settled,
    abort,
    posts: () => posts,
    transferCounts: () => ({ posts, upload, poll, download }),
    markdown,
    filePath,
    toolOutput: () => toolOutput,
    siblingQueued: () => siblingQueued,
    afterToolReached: () => afterToolReached,
    capturedContext: () => captured,
    readonlyProbe: () => readonlyProbe,
    readonlyQueued: () => readonlyQueued,
  };
}
async function holdNativeWriter(f: Awaited<ReturnType<typeof acceptedInbox>>) {
  const entered = deferred(),
    release = deferred();
  const writing = f.registration.input.runtime.adapter.transaction(async () => {
    entered.resolve();
    await release.promise;
  });
  await entered.promise;
  return { release: release.resolve, writing };
}
function expectUnknownReceipt(
  job: Awaited<
    ReturnType<ReturnType<typeof createDocumentParseNativeStore<DocumentParseJobOriginal>>['read']>
  >,
  initial: Awaited<ReturnType<typeof acceptedInbox>>['initial'],
) {
  expect(job).toMatchObject({
    jobId: initial.jobId,
    sourceId: initial.sourceId,
    original: initial.original,
    recipeHash: initial.recipeHash,
    effect: 'create-unknown',
    status: 'unknown',
    reason: 'upstream-effect-unknown',
  });
  expect(job!.version).toBeGreaterThan(initial.version);
}
it('accepted Inbox close joins real queued unknown receipt before runtime close and preserves it on reopen', async () => {
  const f = await acceptedInbox('accepted-close'),
    writer = await holdNativeWriter(f);
  const runtimeClose = vi.spyOn(f.registration.input.runtime, 'close');
  const closing = f.host.close();
  let closed = false;
  void closing.then(
    () => {
      closed = true;
    },
    () => {},
  );
  try {
    await f.stopped.promise;
    expect(closed).toBe(false);
    expect(runtimeClose).not.toHaveBeenCalled();
    expect(f.registration.released).not.toHaveBeenCalled();
  } finally {
    writer.release();
  }
  await writer.writing;
  await closing;
  await f.settled;
  expect(f.posts()).toBe(1);
  expect(f.registration.released).toHaveBeenCalledTimes(1);
  await closeDialogueHostsForProject(f.projectPath);
  const reopened = await ensureDialogueHost(f.projectPath);
  registeredProjects.push(f.projectPath);
  await reopened.registerDocumentParser();
  const input = f.registration.input;
  const retained = createDocumentParseNativeStore<DocumentParseJobOriginal>(
    input.runtime,
    JSON.stringify(input.namespace),
    input.assertCurrent,
  );
  expectUnknownReceipt(await retained.read(f.initial.jobId), f.initial);
  expect(await retained.list(f.sourceId)).toHaveLength(1);
});
it('accepted Inbox restore drains its actual unknown receipt before latching and canceling native work', async () => {
  const f = await acceptedInbox('accepted-restore'),
    writer = await holdNativeWriter(f);
  const frame = {},
    sender = { id: 891, mainFrame: frame, isDestroyed: () => false };
  ipc.association = { sender };
  const event = { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent;
  const owner = createNativeRestoreWriteOwner(
    { projectPath: f.projectPath, actionId: randomUUID(), targetOid: 'a'.repeat(40) },
    captureAuthorizedNativeProject(event, f.projectPath),
    f.identity(),
  );
  const attached = vi.spyOn(owner, 'attach');
  sealProjectWritesForRestore(owner);
  const hold = attached.mock.calls.find(([kind]) => kind === 'project')![1];
  const restoring = f.host.drainForRestore(owner);
  let drained = false;
  void restoring.then(
    () => {
      drained = true;
    },
    () => {},
  );
  try {
    await f.stopped.promise;
    expect(drained).toBe(false);
    expect(f.registration.released).not.toHaveBeenCalled();
  } finally {
    writer.release();
  }
  try {
    await writer.writing;
    await restoring;
    await f.settled;
    expectUnknownReceipt(await f.store.read(f.initial.jobId), f.initial);
    expect(
      await f.registration.input.runtime.adapter.get(
        'SELECT latched,reason FROM closure_pi_admission_latch WHERE singleton=1',
      ),
    ).toMatchObject({ latched: 1, reason: owner.latchReason });
    expect(f.posts()).toBe(1);
    expect(f.registration.released).not.toHaveBeenCalled();
    await f.host.close();
    expect(f.registration.released).toHaveBeenCalledTimes(1);
  } finally {
    await hold.release();
    await closeDialogueHostsForProject(f.projectPath);
  }
});
it('failed real accepted receipt drain retains parser registration and native ownership', async () => {
  const f = await acceptedInbox('failed-receipt'),
    writer = await holdNativeWriter(f),
    runtime = f.registration.input.runtime;
  const before = persistedOwner(f.projectPath),
    runtimeClose = vi.spyOn(runtime, 'close');
  // Real owner qualification fails before the attempted receipt write. The accepted
  // upstream create intent must remain unknown; a fake drain rejection proves less.
  const yaml = join(f.projectPath, 'project.yaml'),
    original = readFileSync(yaml);
  const changed = JSON.parse(original.toString()) as { meta: { id: string } };
  changed.meta.id += '-replacement';
  writeFileSync(yaml, JSON.stringify(changed));
  const closing = f.host.close();
  const failed = closing.then(
    () => undefined,
    (error) => error as unknown,
  );
  try {
    await f.stopped.promise;
    expect(runtimeClose).not.toHaveBeenCalled();
  } finally {
    writer.release();
  }
  await writer.writing;
  const failure = await failed;
  expect(failure).toMatchObject({ message: 'native-document-work-changed' });
  await f.settled;
  expect(runtimeClose).not.toHaveBeenCalled();
  expect(f.registration.released).not.toHaveBeenCalled();
  expect(persistedOwner(f.projectPath)).toEqual(before);
  expect(f.posts()).toBe(1);
  await expect(f.host.close()).rejects.toBe(failure);
  // Restore only the synthetic project fixture to observe the unchanged original intent.
  writeFileSync(yaml, original);
  expect(await f.store.read(f.initial.jobId)).toMatchObject({
    effect: 'create-dispatching',
    original: f.initial.original,
    version: f.initial.version,
  });
  // Fixture-only physical cleanup: passing the actual drain failure vetoes lease retirement.
  await runtime.close([failure]);
  expect(persistedOwner(f.projectPath)).toEqual(before);
  f.registration.handle();
});
it('failed actual native runtime close retains parser registration and original owner lease', async () => {
  const registration = observeRegistration(),
    f = await open('failed-runtime-close');
  await f.host.registerDocumentParser();
  hosts.splice(hosts.indexOf(f.host), 1);
  const runtime = registration.input.runtime,
    before = persistedOwner(f.projectPath);
  runtime.adapter.setCommitFaultInjector(() => new Error('synthetic native close uncertainty'));
  await expect(
    runtime.harness.commit(async (tx) => {
      const conversation = await tx.createConversation({ ownership: { kind: 'ownerless' } });
      await tx.appendEntry(conversation.id, {
        kind: 'document-owner-close-fixture',
        data: { retained: true },
      });
    }, BACKGROUND_CONTEXT),
  ).rejects.toThrow();
  await expect(f.host.close()).rejects.toThrow('native runtime strict close failed');
  await expect(f.host.close()).rejects.toThrow('native runtime strict close failed');
  expect(registration.released).not.toHaveBeenCalled();
  expect(persistedOwner(f.projectPath)).toEqual(before);
  await expect(runtime.adapter.all('SELECT 1')).rejects.toThrow('closed');
  // Remove only the settled synthetic registration, after proving production did not release it.
  registration.handle();
});
it.each([false, true])(
  'real native project PDF outside inbox retains one Job and checks final receipt drift=%s',
  async (changeBeforeDelivery) => {
    const f = await acceptedInbox('project-pdf-' + String(changeBeforeDelivery), {
      filePath: 'references/source.pdf',
      terminal: true,
      changeBeforeDelivery,
    });
    try {
      const [turn] = await f.settled;
      expect(turn.status).toBe('fulfilled');
      const job = await f.store.read(f.initial.jobId);
      expect(job).toMatchObject({
        status: 'completed',
        coverage: 'complete',
        stages: {
          execution: 'done',
          fetch: 'done',
          persist: 'done',
          import: 'pending',
          index: 'pending',
          notify: 'pending',
        },
        original: {
          sourceKind: 'native-inbox',
          sourcePath: f.filePath,
          expectedPages: 1,
          nativeOriginal: {
            originalRequestId: 'original-project-pdf-' + String(changeBeforeDelivery),
          },
        },
      });
      expect(await f.store.list(f.sourceId)).toHaveLength(1);
      expect(f.transferCounts()).toEqual({ posts: 1, upload: 1, poll: 1, download: 1 });
      const records = await f.registration.input.runtime.adapter.all<{ record: string }>(
        'SELECT record FROM entries WHERE conversation_id=?',
        Number(
          job!.original.sourceKind === 'native-inbox'
            ? job!.original.nativeOriginal.conversationId
            : '0',
        ),
      );
      const nativeOutput = JSON.stringify(records);
      if (changeBeforeDelivery) {
        expect(nativeOutput).toContain('mineru-source-input-changed');
        expect(nativeOutput).not.toContain('Main native project PDF receipt');
      } else {
        expect(nativeOutput).toContain('Main native project PDF receipt');
        expect(f.toolOutput()).toMatchObject({ metadata: { via: 'endpoint-mineru', pages: 1 } });
      }
      // parse_document is a native read; no implicit Material/import/index/notify or filesystem publication.
      expect(existsSync(join(f.projectPath, 'references/source.md'))).toBe(false);
    } finally {
      await f.host.close();
      await closeDialogueHostsForProject(f.projectPath);
    }
  },
);

it.each(['whitespace', 'queued-session'] as const)(
  'native review repair accepts the actual PDF handler route: %s',
  async (mode) => {
    const f = await acceptedInbox('review-' + mode, {
      filePath: 'references/source.pdf',
      terminal: true,
      ...(mode === 'whitespace'
        ? { rawFilePath: ' \t references/source.pdf \n' }
        : { queueSessionLookup: true }),
    });
    try {
      const [turn] = await f.settled;
      expect(turn).toMatchObject({ status: 'fulfilled', value: { status: 'completed' } });
      expect(f.toolOutput()).toMatchObject({ metadata: { via: 'endpoint-mineru', pages: 1 } });
      const records = await f.registration.input.runtime.adapter.all<{ record: string }>(
        'SELECT record FROM entries',
      );
      expect(JSON.stringify(records)).toContain('Main native project PDF receipt');
      expect(f.transferCounts()).toEqual({ posts: 1, upload: 1, poll: 1, download: 1 });
      if (mode === 'queued-session') expect(f.siblingQueued()).toBe(true);
    } finally {
      await f.host.close();
      await closeDialogueHostsForProject(f.projectPath);
    }
  },
);
it.each(['none', 'source', 'scope-resume'] as const)(
  'native review repair checks the receipt at actual native result publication: %s',
  async (drift) => {
    const f = await acceptedInbox('review-final-' + drift, {
      filePath: 'references/source.pdf',
      terminal: true,
      ...(drift === 'scope-resume' ? { resumeReceiptDrift: true } : { lateReceiptDrift: drift }),
    });
    let closeError: unknown;
    try {
      const [turn] = await f.settled;
      if (drift !== 'scope-resume') expect(f.afterToolReached()).toBe(true);
      const db = new Database(join(f.projectPath, '.closure/runtime/pi-durable.sqlite'), {
        readonly: true,
      });
      let records: unknown;
      try {
        records = db.prepare('SELECT record FROM entries').all();
      } finally {
        db.close();
      }
      if (drift === 'none') {
        expect(turn).toMatchObject({ status: 'fulfilled', value: { status: 'completed' } });
        expect(JSON.stringify(records)).toContain('Main native project PDF receipt');
      } else {
        expect(JSON.stringify(records)).not.toContain('Main native project PDF receipt');
        if (drift === 'source')
          expect(turn).not.toMatchObject({ status: 'fulfilled', value: { status: 'completed' } });
        else expect(JSON.stringify(records)).toContain('mineru-source-input-changed');
      }
      expect(f.transferCounts()).toEqual({ posts: 1, upload: 1, poll: 1, download: 1 });
    } finally {
      try {
        await f.host.close();
      } catch (error) {
        closeError = error;
      }
      if (closeError) {
        expect(closeError).toMatchObject({ message: 'native runtime strict close failed' });
        // Only the settled synthetic parser handle is removed. Production correctly
        // retained its failed close; no native lease/receipt is forged or released.
        expect(f.registration.released).not.toHaveBeenCalled();
        f.registration.handle();
        await closeDialogueHostsForProject(f.projectPath);
      } else await closeDialogueHostsForProject(f.projectPath);
    }
  },
);

it('native review followup02 retires success before an actual readonly transaction at the same durable sequence', async () => {
  const f = await acceptedInbox('followup-same-seq', {
    filePath: 'references/source.pdf',
    terminal: true,
    postResultReadonly: true,
  });
  try {
    expect((await f.settled)[0]).toMatchObject({
      status: 'fulfilled',
      value: { status: 'completed' },
    });
    expect(f.readonlyQueued()).toBe(true);
    const proof = await f.readonlyProbe();
    expect(proof).toBeDefined();
    expect(proof!.after).toBe(proof!.before);
    const runtime = f.registration.input.runtime;
    expect(runtime.services.isLatched()).toBe(false);
    expect(
      await runtime.adapter.transactionSyncQueued((tx) =>
        tx.getSync('SELECT latched FROM closure_pi_admission_latch WHERE singleton=1'),
      ),
    ).toEqual({ latched: 0 });
    expect(() => f.capturedContext()!.assertCurrent()).toThrow('native-inbox-context-expired');
    expect(f.transferCounts()).toEqual({ posts: 1, upload: 1, poll: 1, download: 1 });
  } finally {
    await f.host.close();
    await closeDialogueHostsForProject(f.projectPath);
  }
});

it('native review followup02 retires an actual afterTool terminal fault with no ToolResult while host stays live', async () => {
  const f = await acceptedInbox('followup-tool-fault', {
    filePath: 'references/source.pdf',
    terminal: true,
    afterToolFault: true,
  });
  try {
    await f.settled;
    expect(f.afterToolReached()).toBe(true);
    const runtime = f.registration.input.runtime;
    const tasks = await runtime.adapter.transactionSyncQueued((tx) =>
      tx.allSync<{ record: string }>(
        "SELECT record FROM tasks WHERE json_extract(record,'$.kind')='pi.tool'",
      ),
    );
    expect(tasks).toHaveLength(1);
    const tool = JSON.parse(tasks[0].record);
    expect(tool.state).toMatchObject({
      status: 'terminal',
      outcome: { status: 'faulted', error: { message: 'owned-document-afterTool-fault' } },
    });
    expect(tool.state.outcome.result).toBeUndefined();
    const results = await runtime.adapter.all<{ record: string }>(
      "SELECT record FROM entries WHERE json_extract(record,'$.kind')='pi.tool-result'",
    );
    expect(results).toHaveLength(0);
    expect(() => f.capturedContext()!.assertCurrent()).toThrow('native-inbox-context-expired');
    expect(runtime.services.isLatched()).toBe(false);
    expect(
      await f.host.ports.runNativeTurn(
        {
          projectPath: f.projectPath,
          sessionId: 'unrelated-after-fault',
          requestId: 'next-original',
          modelRef,
          userContent: 'Unrelated later native input',
          tools: [],
          maxRounds: 1,
          permissionMode: 'default',
          abort: new AbortController().signal,
          onEvent: () => {},
        },
        async () => {
          throw new Error('no tool expected');
        },
      ),
    ).toMatchObject({ status: 'completed' });
    expect(f.transferCounts()).toEqual({ posts: 1, upload: 1, poll: 1, download: 1 });
  } finally {
    await f.host.close();
    await closeDialogueHostsForProject(f.projectPath);
  }
});

// Router fixture uses the actual project host, native document family, artifact
// reader, Material SQL and index factory. No parser/model inference is executed.
async function projectIndexFixture(name: string) {
  const p = project(name),
    factory = vi.spyOn(indexConsumer, 'createDocumentParseIndexConsumer');
  const registered = vi.spyOn(parser, 'registerDocumentParseNativeOwner');
  const host = await ensureDialogueHost(p.projectPath);
  registeredProjects.push(p.projectPath);
  await ensureDocumentParserOwnerForProject(p.projectPath);
  const input = registered.mock.calls[0][0],
    result = registered.mock.results[0];
  if (result.type !== 'return') throw new Error('actual parser registration required');
  const registration = result.value;
  if (input.namespace.kind !== 'project') throw new Error('actual project namespace required');
  const namespace = input.namespace;
  const created = factory.mock.results[0];
  if (created.type !== 'return') throw new Error('actual same-owner index factory required');
  const dispatch = vi.spyOn(created.value, 'indexArtifact');
  const configDir = join(root, name + '-config');
  mkdirSync(configDir);
  _setModelConfigDirForTest(configDir);
  ipc.encryption = true;
  const change = prepareDocParserConfigWrite({
    v2: {
      version: 2,
      expectedRevision: readDocParserV2View().revision,
      ...DEFAULT_DOC_PARSER_V2_SETTINGS,
      mode: 'online',
      online: { ...DEFAULT_DOC_PARSER_V2_SETTINGS.online, modelVersion: 'vlm' },
      onlineApiKey: 'synthetic-router-key',
    },
  });
  try {
    change.commit();
  } finally {
    change.release();
  }
  const materials = join(p.projectPath, 'materials');
  mkdirSync(join(materials, '.derived'), { recursive: true });
  const sourcePath = join(materials, 'a.pdf');
  writeFileSync(sourcePath, onePagePdf());
  const source = readDocumentParseSource(sourcePath, materials),
    hash = (value: Uint8Array | string) => createHash('sha256').update(value).digest('hex');
  const material: Material = {
    materialId: materialIdFor('project', 'materials/a.pdf', namespace.registryId),
    kind: 'reference',
    chapters: [],
    chunkSpans: [],
    name: 'Router PDF',
    quality: {
      ok: true,
      scanned: false,
      nonUtf8: false,
      parseNotes: [],
      charCount: 0,
      chapterDetection: { method: 'none', confidence: 'low', matchedFormats: [] },
    },
    scope: 'project',
    projectId: namespace.registryId,
    format: 'pdf',
    status: 'ready',
    contentHash: 'sha256:' + hash('before extraction'),
    sourceByteHash: 'sha256:' + source.source.sha256,
    provenance: {
      sourcePath: 'materials/a.pdf',
      medium: 'pdf',
      tier: 'original',
      via: 'router-fixture',
      extractor: 'mineru',
      ingestedAt: '2026-11-01',
      author: null,
      lang: null,
      originDate: null,
      description: null,
      url: null,
    },
  };
  upsertMaterialRow(material);
  const before = getMaterialRow(material.materialId);
  if (!before) throw new Error('real registered Material required');
  const config = captureDocumentParserConfig();
  const original: DocumentParseOriginal = {
    namespace,
    sourceRef: {
      work: p.identity(),
      domain: 'material',
      sourceId: material.materialId,
      clock: 'material-content-hash',
      revision: before.contentHash,
    },
    sourcePath: 'a.pdf',
    sourceByteHash: material.sourceByteHash!,
    sourceInput: source.source,
    config,
    recipe: documentParseRecipe(config),
    capturedAt: Date.now(),
    registeredMaterialHash: hash(JSON.stringify(before)),
    derivedBeforeHash: null,
    expectedPages: 1,
  };
  const job = newDocumentParseJob(material.materialId, original),
    archive = new JSZip();
  archive.file('full.md', 'Router retained OCR');
  archive.file(
    'layout.json',
    JSON.stringify({
      _backend: 'vlm',
      _version_name: '3.4.5',
      pdf_info: [
        {
          page_idx: 0,
          page_size: [400, 800],
          para_blocks: [
            {
              type: 'text',
              bbox: [0, 0, 400, 800],
              lines: [{ spans: [{ type: 'text', content: 'Router retained OCR' }] }],
            },
          ],
          discarded_blocks: [],
        },
      ],
    }),
  );
  const bytes = await archive.generateAsync({ type: 'uint8array' }),
    decoded = await decodeDocumentParseArchive(bytes, {
      jobId: job.jobId,
      sourceByteHash: original.sourceByteHash,
      recipeHash: job.recipeHash,
    });
  expect(decoded.artifact.pages).toHaveLength(1);
  decoded.artifact.coverage = 'complete';
  job.actualRecipeHash = hash(
    JSON.stringify([
      original.recipe,
      {
        parserVersion: decoded.artifact.parserVersion ?? null,
        actualTier: decoded.artifact.actualTier ?? null,
        actualBackend: decoded.artifact.actualBackend ?? null,
      },
    ]),
  );
  decoded.artifact.recipeHash = job.actualRecipeHash;
  persistDocumentParseArchive(input.artifactRoot, job.jobId, bytes, decoded);
  const derived = derivedRelPathForMaterial(material);
  if (!derived) throw new Error('actual derived path required');
  writeFileSync(join(materials, derived), 'Router retained derived text');
  material.contentHash = 'sha256:' + hash('Router retained derived text');
  upsertMaterialRow(material);
  // Seed synthetic retained producer facts via the real native store. This does
  // not claim physical parser execution or successful embedding/index admission.
  job.status = 'failed';
  job.coverage = 'complete';
  job.archiveHash = decoded.artifact.archiveHash;
  job.manifestHash = documentParseManifestHash(decoded.artifact);
  job.stages = {
    execution: 'done',
    fetch: 'done',
    persist: 'done',
    import: 'done',
    index: 'failed',
    notify: 'pending',
  };
  job.publicationIntent = {
    derivedSha256: hash('Router retained derived text'),
    contentHash: material.contentHash,
  };
  const store = createDocumentParseNativeStore(
    input.runtime,
    JSON.stringify(namespace),
    input.assertCurrent,
  );
  await store.write(job, undefined, () => {
    if (
      JSON.stringify(readDocumentParseSource(sourcePath, materials).source) !==
      JSON.stringify(source.source)
    )
      throw new Error('fixture source changed');
  });
  return {
    ...p,
    host,
    input,
    namespace,
    registration,
    factory,
    dispatch,
    job,
    artifact: decoded.artifact,
    locator: { namespace, sourceId: job.sourceId, jobId: job.jobId },
  };
}

it('project parser index resources lookup is inert and rejects a full wrong namespace', async () => {
  const register = vi.spyOn(parser, 'registerDocumentParseNativeOwner');
  const f = await open('resources-inert'),
    namespace = {
      kind: 'project' as const,
      projectPath: f.projectPath,
      workId: f.identity().workId,
      registryId: f.identity().registryId,
    };
  expect(() => f.host.getDocumentParseIndexResources(namespace)).toThrow(
    'native-document-owner-unavailable',
  );
  await expect(getProjectDocumentParseIndexResources(namespace)).rejects.toThrow(
    'native-document-owner-unavailable',
  );
  expect(register).not.toHaveBeenCalled();
  await f.host.registerDocumentParser();
  const held = f.host.getDocumentParseIndexResources(namespace),
    registration = register.mock.results[0];
  if (registration.type !== 'return') throw new Error('actual registration required');
  expect(held.documentParseIndexRead).toBe(registration.value.documentParseIndexRead);
  expect(held.indexDocumentParseArtifact).toBe(registration.value.indexDocumentParseArtifact);
  for (const foreign of [
    { ...namespace, workId: 'other-work' },
    { ...namespace, registryId: 'other-registry' },
  ])
    expect(() => f.host.getDocumentParseIndexResources(foreign)).toThrow(
      'mineru-index-namespace-mismatch',
    );
  expect(() =>
    f.host.getDocumentParseIndexResources({
      ...namespace,
      projectPath: join(root, 'wrong-project'),
    }),
  ).toThrow();
  expect(() =>
    f.host.getDocumentParseIndexResources({
      kind: 'global-materials',
      storeId: 'other',
      libraryId: 'other',
      libraryGeneration: 1,
      rootBindingRevision: 1,
    }),
  ).toThrow('project-owner-required');
  expect(register).toHaveBeenCalledOnce();
});

it('project parser index resources delegate the actual pair and never redirect a captured old owner', async () => {
  const f = await projectIndexFixture('resources-pair'),
    ports = await getProjectDocumentParseIndexResources(f.namespace);
  expect(ports).toBe(f.host.getDocumentParseIndexResources(f.namespace));
  expect(ports.documentParseIndexRead).toBe(f.registration.documentParseIndexRead);
  expect(ports.indexDocumentParseArtifact).toBe(f.registration.indexDocumentParseArtifact);
  const observation = await ports.documentParseIndexRead(f.locator);
  observation.assertCurrent();
  expect(observation.job.jobId).toBe(f.job.jobId);
  // No numeric owner is installed. Delegation must expose the actual kernel
  // refusal instead of manufacturing successful indexing from source proof.
  const prepare = vi.spyOn(vectorIntegration, 'prepareWriterVectors');
  await expect(
    withMaterialResourceAdmission({ scope: 'project', projectDir: f.projectPath }, () =>
      ports.indexDocumentParseArtifact(observation.job, observation.artifact),
    ),
  ).rejects.toThrow('mineru-index-source-readback-unavailable');
  expect(prepare).toHaveBeenCalledOnce();
  expect(f.dispatch).toHaveBeenCalledExactlyOnceWith(observation.job, observation.artifact);
  expect(f.factory).toHaveBeenCalledOnce();
  await closeDialogueHostsForProject(f.projectPath);
  await expect(getProjectDocumentParseIndexResources(f.namespace)).rejects.toThrow(
    'native-document-owner-unavailable',
  );
  await expect(ports.indexDocumentParseArtifact(f.job, f.artifact)).rejects.toThrow(
    'native-document-owner-unavailable',
  );
  await expect(ports.documentParseIndexRead(f.locator)).rejects.toThrow();
  await ensureDocumentParserOwnerForProject(f.projectPath);
  const replacement = await getProjectDocumentParseIndexResources(f.namespace);
  expect(replacement.documentParseIndexRead).not.toBe(ports.documentParseIndexRead);
  expect(replacement.indexDocumentParseArtifact).not.toBe(ports.indexDocumentParseArtifact);
  await expect(ports.indexDocumentParseArtifact(f.job, f.artifact)).rejects.toThrow(
    'native-document-owner-unavailable',
  );
  expect(f.factory).toHaveBeenCalledTimes(2);
  expect(f.dispatch).toHaveBeenCalledOnce();
});

it('project parser index resources keep the real entered writer in its registration drain', async () => {
  const f = await projectIndexFixture('resources-drain'),
    ports = await getProjectDocumentParseIndexResources(f.namespace);
  const entered = deferred(),
    release = deferred(),
    prepare = vectorIntegration.prepareWriterVectors;
  vi.spyOn(vectorIntegration, 'prepareWriterVectors').mockImplementation(async (...args) => {
    entered.resolve();
    await release.promise;
    return prepare(...args);
  });
  const writing = withMaterialResourceAdmission(
      { scope: 'project', projectDir: f.projectPath },
      () => ports.indexDocumentParseArtifact(f.job, f.artifact),
    ),
    outcome = writing.then(
      () => undefined,
      (error: unknown) => error,
    );
  let drained = false;
  let draining: Promise<unknown> | undefined;
  try {
    await Promise.race([
      entered.promise,
      outcome.then((error) => {
        throw error ?? new Error('writer settled before the actual vector boundary');
      }),
    ]);
    f.registration.stopWaiting();
    draining = f.registration.drain().then(
      () => {
        drained = true;
      },
      (error) => {
        drained = true;
        throw error;
      },
    );
    void draining.catch(() => {});
    await Promise.resolve();
    expect(drained).toBe(false);
    expect(() => f.registration()).toThrow('mineru-native-owner-drain-required');
    expect(() => f.host.getDocumentParseIndexResources(f.namespace)).toThrow('waiting-stopped');
    await expect(getProjectDocumentParseIndexResources(f.namespace)).rejects.toThrow(
      'waiting-stopped',
    );
    release.resolve();
    const error = await outcome;
    expect(error).toBeInstanceOf(Error);
    if (!(error instanceof Error)) throw new Error('actual writer refusal required');
    expect(error.message).toBe('waiting-stopped');
    await expect(draining).rejects.toBe(error);
    expect(drained).toBe(true);
    expect(f.factory).toHaveBeenCalledOnce();
    expect(f.dispatch).toHaveBeenCalledOnce();
  } finally {
    release.resolve();
    await Promise.allSettled([writing, ...(draining ? [draining] : [])]);
  }
});
