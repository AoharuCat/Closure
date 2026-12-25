import { createRequire } from 'node:module';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { resolveTestSharpResources } from './helpers/syntheticSharpResources';
import { inflateSync } from 'node:zlib';
import { afterEach, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import {
  installImageOperationProject,
  type ImageOperationCaller,
  type ImageOperationProjectOptions,
} from '../main/imageStudio/imageOperation';
import {
  applyStudioCommand,
  loadStudioState,
  persistStudioState,
  importStudioMedia,
  type StudioStorePorts,
} from '@closure/media-research/imageStudio/store';
import { imageBytesHash } from '@closure/media-research/imageStudio/imageOperationProjection';
import {
  imageOperationStartSchema,
  type ImageOperationHandle,
  type ImageOperationStart,
  type ImageOperationApi,
  type ImageOperationView,
  type ImageOperationTarget,
} from '../../../../../packages/shared-contracts/src/contracts/image-operation';
import { createNativeAuthorActionWriter } from '../main/runtime/piDurable/nativeAuthorActionWrite';
import { nativeSourceHash, nativeSourceJson } from '../main/runtime/piDurable/nativeOperationTool';
import {
  openClosurePiDurableRuntime,
  type ClosurePiDurableRuntime,
} from '@closure/pi-runtime-host/runtime/piDurable/factory';
import { observeSourceLive } from '../main/fs/sourceObserver';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { closeDb } from '@closure/storage-engine/db';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { makeFauxModels, NO_RETRY_NO_COMPACTION } from './piDurable/piDurableFixture';
import JSZip from 'jszip';
import { readRunBudgetFromBindingJson } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import type { CodexImageDependencies } from '../main/runtime/cliBridge/codex/imageOperation';
import {
  parseRpcMessage,
  type CodexRpcConnection,
  type RpcMessage,
} from '@closure/model-protocols/codex-cli';
import { WORKSPACE_DIRECTORY_NAME } from '../../../../../packages/shared-contracts/src/contracts/workspace-paths';

const testAppData = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const fs = require('node:fs');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const os = require('node:os');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const p = require('node:path');
  return fs.realpathSync.native(fs.mkdtempSync(p.join(os.tmpdir(), 'image-native-appdata-')));
});
vi.mock('electron', () => ({
  app: { getPath: () => testAppData, isPackaged: false },
  ipcMain: { handle: vi.fn() },
}));
const SYNTHETIC_IMAGE_CLI_SCHEMA = JSON.stringify({
  definitions: {
    AbsolutePathBuf: { type: 'string' },
    ThreadItem: {
      oneOf: [
        {
          type: 'object',
          required: ['type', 'id', 'status', 'result'],
          properties: {
            type: { enum: ['imageGeneration'] },
            id: { type: 'string' },
            status: { type: 'string' },
            result: { type: 'string' },
            savedPath: { anyOf: [{ $ref: '#/definitions/AbsolutePathBuf' }, { type: 'null' }] },
          },
        },
      ],
    },
  },
});
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
  'base64',
);
const roots: string[] = [],
  runtimes = new Set<ClosurePiDurableRuntime>();
afterEach(async () => {
  for (const runtime of runtimes) await runtime.close();
  runtimes.clear();
  for (const root of roots.splice(0)) revokePath(root);
  closeDb();
  vi.unstubAllGlobals();
});

async function fixture(
  codexDependencies?: (root: string) => CodexImageDependencies,
  pixelResourcesPath?: string,
) {
  const root = realpathSync.native(
    mkdtempSync(path.join(process.env.IMAGE_HOST_TEST_ROOT || tmpdir(), 'image-native-')),
  );
  roots.push(root);
  allowPath(root);
  const doc = createEmptyProjectDocument('Image native fixture', 'novel');
  saveProject(root, doc);
  const registration = ensureProject({
    name: doc.meta.name,
    type: 'novel',
    localFingerprint: root,
    path: root,
  });
  const stateFile = path.join(root, 'assets/studio/workbench.json');
  let current = true,
    failIndex = false,
    novelAi = false,
    codex = false;
  const indexed = new Set<string>();
  const ports: StudioStorePorts = {
    novelId: doc.meta.id,
    registryId: registration.projectId,
    assertCurrent() {
      if (!current) throw new Error('fixture-project-replaced');
    },
    readState: () => (existsSync(stateFile) ? readFileSync(stateFile, 'utf8') : null),
    writeState(next, expected) {
      expect(ports.readState()).toBe(expected);
      mkdirSync(path.dirname(stateFile), { recursive: true });
      atomicWriteFileSync(stateFile, next, 'utf8');
    },
    decodeImage(bytes) {
      const buffer = Buffer.from(bytes),
        data: Buffer[] = [];
      expect(buffer.subarray(0, 8)).toEqual(png.subarray(0, 8));
      for (let at = 8; at < buffer.length; ) {
        const length = buffer.readUInt32BE(at);
        if (buffer.toString('ascii', at + 4, at + 8) === 'IDAT')
          data.push(buffer.subarray(at + 8, at + 8 + length));
        at += length + 12;
      }
      const width = buffer.readUInt32BE(16),
        height = buffer.readUInt32BE(20),
        channels = buffer[25] === 6 ? 4 : 3;
      expect(buffer[24]).toBe(8);
      expect([2, 6]).toContain(buffer[25]);
      expect(inflateSync(Buffer.concat(data))).toHaveLength(height * (1 + width * channels));
      return { mimeType: 'image/png', width, height };
    },
    saveImage(asset, bytes) {
      const file = path.join(root, asset.relativePath);
      mkdirSync(path.dirname(file), { recursive: true });
      if (!existsSync(file)) writeFileSync(file, bytes, { flag: 'wx' });
      expect(imageBytesHash(readFileSync(file))).toBe(asset.sha256);
    },
    indexImage(asset) {
      if (failIndex) throw new Error('fixture-index-failed');
      indexed.add(asset.assetId);
    },
    assertUseTarget() {
      throw new Error('binding-is-outside-I1');
    },
    notify() {},
  };
  const initial = loadStudioState(ports);
  applyStudioCommand(initial.state, 'workbench.new', {});
  const next = structuredClone(initial.state.workbench);
  next.tabs[0].project!.prompt_structure!.base_prompt_raw = 'A traveller in a blue coat.';
  applyStudioCommand(initial.state, 'workbench.commit', {
    base: structuredClone(initial.state.workbench),
    next,
  });
  applyStudioCommand(initial.state, 'work.save', { tabId: initial.state.workbench.activeTabId });
  initial.state.revision++;
  persistStudioState(ports, initial.state, initial.raw);
  const source = observeSourceLive(root, {
    work: { namespace: 'project', registryId: registration.projectId, workId: doc.meta.id },
    domain: 'project-document',
    sourceId: 'project.yaml',
  });
  if (!source.ok) throw new Error(source.message);
  const target: ImageOperationTarget = {
    carrier: 'http',
    connectionId: `fixture-${path.basename(root)}`,
    configurationRevision: 'config-1',
    modelId: 'fixture-image',
    executionIdentity: 'controlled-http-image/1',
  };
  const input: ImageOperationStart = {
    operationId: randomUUID(),
    workVersionId: initial.state.versions[0].id,
    directionId: 'direction-a',
    target,
    purpose: 'portrait',
    samples: 3,
    maxImages: 6,
    pacing: { enabled: false, minorSeconds: 5, majorSeconds: 30, newCompositionSeconds: 60 },
    source: { ref: source.observation.ref, horizon: null, storyTime: null, viewpoint: null },
  };
  const runtimeOptions = {
    dbPath: path.join(root, WORKSPACE_DIRECTORY_NAME, 'runtime/pi-durable.sqlite'),
    openMode: 'create' as const,
    ownerId: 'image-test-owner',
    actor: 'image-test-actor',
    projectPath: root,
    attemptRunBudget: (
      tx: BetterSqliteTransactionContext,
      carrier: { task: string; conversationId: string },
    ) => {
      const task = JSON.parse(
        tx.getSync<{ record: string }>('SELECT record FROM tasks WHERE id=?', Number(carrier.task))
          ?.record ?? 'null',
      );
      const id = task?.input?.operationId;
      const binding = id
        ? tx.getSync<{ binding_json: string }>(
            'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
            carrier.conversationId,
            `${id}:${id}`,
          )
        : undefined;
      if (!binding) return { kind: 'none' as const };
      const read = readRunBudgetFromBindingJson(binding.binding_json);
      return read.kind === 'block'
        ? { kind: 'budget' as const, binding: read.block }
        : read.kind === 'absent'
          ? { kind: 'none' as const }
          : { kind: 'refused' as const, reason: 'fixture-corrupt-native-binding' };
    },
    models: makeFauxModels().models,
    settings: NO_RETRY_NO_COMPACTION,
  };
  mkdirSync(path.dirname(runtimeOptions.dbPath), { recursive: true });
  let runtime = await openClosurePiDurableRuntime(runtimeOptions);
  runtimes.add(runtime);
  let heldToken = {};
  const projectOptions = (): ImageOperationProjectOptions => {
    const ownedRuntime = runtime,
      token = heldToken;
    return {
      runtime,
      actor: runtimeOptions.actor,
      projectPath: root,
      novelId: doc.meta.id,
      registryId: registration.projectId,
      ...(codexDependencies ? { codexImageDependencies: codexDependencies(root) } : {}),
      ...(pixelResourcesPath ? { managedPixelResourcesPath: pixelResourcesPath } : {}),
      assertCurrent() {
        if (runtime !== ownedRuntime || heldToken !== token)
          throw new Error('fixture-held-owner-replaced');
      },
    };
  };
  let service = installImageOperationProject(projectOptions());
  const documents = new Map<string, object>();
  function register(documentId: string) {
    const token = {};
    documents.set(documentId, token);
    const assertCurrent = () => {
      ports.assertCurrent();
      if (documents.get(documentId) !== token) throw new Error('fixture-document-closed');
    };
    const effects = { save: 0, index: 0, notify: 0 };
    const studio: StudioStorePorts = {
      ...ports,
      assertCurrent,
      saveImage(asset, bytes) {
        assertCurrent();
        effects.save++;
        ports.saveImage(asset, bytes);
      },
      indexImage(asset) {
        assertCurrent();
        effects.index++;
        ports.indexImage(asset);
      },
      notify(asset) {
        assertCurrent();
        effects.notify++;
        ports.notify(asset);
      },
    };
    return {
      effects,
      close() {
        if (documents.get(documentId) === token) documents.delete(documentId);
      },
      issue(): ImageOperationCaller {
        return {
          capture: { projectPath: root, assertCurrent },
          studio,
          resolveTarget: (requested) => ({
            target: requested,
            ...(novelAi ? { imageApi: 'novelai' as const } : {}),
            model: codex
              ? {
                  keyId: target.connectionId,
                  modelId: target.modelId,
                  protocol: 'codex-cli',
                  capability: 'image',
                  baseUrl: '',
                  apiKey: '',
                  cliConfigRef: 'C:/synthetic-owned/image-auth.json',
                }
              : {
                  keyId: target.connectionId,
                  modelId: target.modelId,
                  protocol: 'openai-compatible',
                  capability: 'image',
                  baseUrl: 'https://controlled-image.invalid/v1',
                  apiKey: 'synthetic-no-account',
                },
            capabilities: { generate: true, edit: !codex, maxSamples: codex ? 1 : 3 },
            assertCurrent: ports.assertCurrent,
          }),
        };
      },
    };
  }
  const mainDocument = register('default');
  return {
    root,
    ports,
    input,
    indexed,
    register,
    projectOptions,
    useCodex() {
      codex = true;
      target.carrier = 'codex-cli';
      target.modelId = 'selected-model';
      input.samples = 1;
    },
    useNovelAi(modelId = 'nai-diffusion-4-5-full') {
      novelAi = true;
      target.modelId = modelId;
      const loaded = loadStudioState(ports);
      applyStudioCommand(loaded.state, 'params.set', {
        tabId: loaded.state.workbench.activeTabId,
        patch: {
          model: target.modelId.replace(/-medium$/, ''),
          ...(modelId.endsWith('-medium') ? { effort: 'Medium' } : {}),
        },
      });
      applyStudioCommand(loaded.state, 'work.save', { tabId: loaded.state.workbench.activeTabId });
      loaded.state.revision++;
      persistStudioState(ports, loaded.state, loaded.raw);
      input.workVersionId = loaded.state.versions.at(-1)!.id;
    },
    get runtime() {
      return runtime;
    },
    get service() {
      return service;
    },
    get host() {
      return service.forCaller(mainDocument.issue());
    },
    api(document: ReturnType<typeof register>) {
      return service.forCaller(document.issue());
    },
    indexFailure(value: boolean) {
      failIndex = value;
    },
    invalidate() {
      current = false;
    },
    async cold() {
      heldToken = {};
      await runtime.close();
      runtimes.delete(runtime);
      runtime = await openClosurePiDurableRuntime({ ...runtimeOptions, openMode: 'existing-only' });
      runtimes.add(runtime);
      service = installImageOperationProject(projectOptions());
    },
  };
}

async function completed(
  host: ImageOperationApi,
  started: ImageOperationView,
): Promise<ImageOperationView> {
  await vi.waitFor(
    async () => {
      const view = await host.read(started.handle);
      expect(view.attempts.length).toBeGreaterThan(0);
      expect(
        view.attempts.every((attempt) => !['pending', 'running'].includes(attempt.state)),
      ).toBe(true);
    },
    { timeout: 10000 },
  );
  return host.reconcile(started.handle);
}

function controlledHttp(
  f: Awaited<ReturnType<typeof fixture>>,
  beforeResponse?: () => Promise<void>,
) {
  const calls: { url: string; body: unknown }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, options: RequestInit) => {
      const attempt = await f.runtime.adapter.get<{
        attempt_id: string;
        task_id: string;
        status: string;
      }>(
        "SELECT attempt_id,task_id,status FROM closure_pi_attempts WHERE status='dispatching' ORDER BY admitted_at_ms DESC LIMIT 1",
      );
      expect(attempt).toBeDefined();
      const task = await f.runtime.harness.getTask(
        Number(attempt!.task_id) as never,
        BACKGROUND_CONTEXT,
      );
      expect(task?.kind).toBe('closure.image-operation-http');
      const binding = await f.runtime.adapter.get(
        'SELECT * FROM closure_pi_bindings WHERE conversation_id=(SELECT conversation_id FROM closure_pi_attempts WHERE attempt_id=?)',
        attempt!.attempt_id,
      );
      expect(binding).toBeDefined();
      const body =
        options.body instanceof FormData ? options.body : JSON.parse(String(options.body));
      calls.push({ url, body });
      const samples = body instanceof FormData ? Number(body.get('n')) : body.n;
      if (beforeResponse) await beforeResponse();
      return new Response(
        JSON.stringify({
          data: Array.from({ length: samples }, () => ({ b64_json: png.toString('base64') })),
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }),
  );
  return calls;
}

it('freezes the actual saved NovelAI recipe in a genuine native image action and imports all three ZIP samples from one physical attempt', async () => {
  const f = await fixture();
  f.useNovelAi();
  const recipe = structuredClone(loadStudioState(f.ports).state.versions.at(-1)!.project);
  const archive = new JSZip();
  for (let i = 0; i < 3; i++) archive.file(`image_${i}.png`, png);
  const zip = await archive.generateAsync({ type: 'arraybuffer' });
  let calls = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, options: RequestInit) => {
      calls++;
      expect(String(url)).toBe('https://controlled-image.invalid/v1/ai/generate-image');
      const request = JSON.parse(String(options.body));
      expect(request).toMatchObject({
        action: 'generate',
        model: f.input.target.modelId,
        parameters: { n_samples: 3, width: 1024, height: 1024 },
      });
      expect(request.input).toContain('A traveller in a blue coat.');
      const entry = await f.runtime.adapter.get<{ record: string }>(
        "SELECT record FROM entries WHERE json_extract(record,'$.kind')='closure.image-operation-action' LIMIT 1",
      );
      expect(JSON.parse(entry!.record).data.event.step.novelAi.request).toEqual(request);
      const attempts = await f.runtime.adapter.all<{ status: string }>(
        'SELECT status FROM closure_pi_attempts',
      );
      expect(attempts).toEqual([{ status: 'dispatching' }]);
      return new Response(zip, { headers: { 'content-type': 'application/zip' } });
    }),
  );
  const view = await completed(f.host, await f.host.start(f.input));
  expect(view).toMatchObject({ receivedCount: 3, importedCount: 3 });
  expect(new Set(view.candidates.map((item) => item.sampleId)).size).toBe(3);
  expect(loadStudioState(f.ports).state.versions.at(-1)!.project).toEqual(recipe);
  expect(loadStudioState(f.ports).state.media).toHaveLength(1);
  await f.host.reconcile(view.handle);
  expect(calls).toBe(1);
});

async function codexNativeFixture(terminal: 'completed' | 'interrupted') {
  const listeners = new Set<(message: RpcMessage) => void>(),
    calls: string[] = [];
  let artifact = '',
    cwd = '',
    closed = false;
  const emit = (method: string, params: unknown) => {
    const message = parseRpcMessage(JSON.stringify({ method, params }));
    for (const listener of listeners) listener(message);
  };
  const rpc: CodexRpcConnection & { close(): Promise<void> } = {
    async request(method) {
      calls.push(method);
      if (method === 'account/read') return { account: { type: 'chatgpt' } };
      if (method === 'model/list')
        return {
          data: [
            {
              id: 'selected-model',
              model: 'selected-model',
              displayName: 'Controlled image model',
            },
          ],
          nextCursor: null,
        };
      if (method === 'modelProvider/capabilities/read') return { imageGeneration: true };
      if (method === 'experimentalFeature/list')
        return {
          data: [
            { name: 'image_generation', enabled: true },
            { name: 'shell_tool', enabled: false },
            { name: 'code_mode_host', enabled: true },
          ],
          nextCursor: null,
        };
      if (method === 'thread/start')
        return {
          thread: { id: 'image-thread', ephemeral: true },
          model: 'selected-model',
          modelProvider: 'openai',
          approvalPolicy: 'never',
          sandbox: { type: 'readOnly', networkAccess: false },
          cwd,
        };
      if (method === 'turn/start') {
        const row = await f.runtime.adapter.get<{ outcome_json: string; status: string }>(
          "SELECT outcome_json,status FROM closure_pi_attempts WHERE status='dispatching' LIMIT 1",
        );
        expect(row).toBeDefined();
        expect(JSON.parse(row!.outcome_json).runBudget).toMatchObject({
          ceilingTokens: 8_000_000,
          reservedTokens: 65_536,
          bound: { source: 'cli-observed', maxVisibleRounds: 1 },
        });
        emit('turn/started', { threadId: 'image-thread', turn: { id: 'image-turn' } });
        for (const id of ['first', 'second'])
          emit('item/completed', {
            threadId: 'image-thread',
            turnId: 'image-turn',
            item: {
              type: 'imageGeneration',
              id,
              status: 'completed',
              result: '',
              savedPath: artifact,
            },
          });
        emit('thread/tokenUsage/updated', {
          threadId: 'image-thread',
          turnId: 'image-turn',
          tokenUsage: { total: { inputTokens: 7, outputTokens: 5, totalTokens: 12 } },
        });
        emit('turn/completed', {
          threadId: 'image-thread',
          turn: { id: 'image-turn', status: terminal },
        });
        return { turn: { id: 'image-turn' } };
      }
      if (method === 'turn/interrupt') return {};
      throw new Error(`unexpected controlled image RPC ${method}`);
    },
    async notify() {},
    async reply() {},
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    onClose() {
      return () => undefined;
    },
    async close() {
      closed = true;
    },
  };
  const f = await fixture((root) => {
    const profile = path.join(root, 'controlled-codex-profile');
    cwd = path.join(profile, 'work');
    mkdirSync(cwd, { recursive: true });
    mkdirSync(path.join(profile, 'protocol-schema/v2'), { recursive: true });
    writeFileSync(
      path.join(profile, 'protocol-schema/v2/ItemCompletedNotification.json'),
      process.env.IMAGE_CLI_SCHEMA
        ? readFileSync(process.env.IMAGE_CLI_SCHEMA)
        : SYNTHETIC_IMAGE_CLI_SCHEMA,
    );
    artifact = path.join(cwd, 'received.png');
    writeFileSync(artifact, png);
    return {
      resolveCommand: () => ({
        command: 'controlled-fixture',
        executable: 'controlled-fixture',
        prefix: [],
      }),
      version: async () => 'controlled-carrier',
      createProfile: async () => ({
        root: profile,
        home: profile,
        cwd,
        env: {},
        cleanup: async () => undefined,
      }),
      openProfile: (async () => rpc) as unknown as CodexImageDependencies['openProfile'],
    };
  });
  f.useCodex();
  return { f, calls, artifact, isClosed: () => closed };
}

it('uses a genuine native run-plan allocation for the actual Codex image carrier and retains all task-bound receipts before Studio import', async () => {
  const { f, calls, artifact, isClosed } = await codexNativeFixture('completed');
  const view = await completed(f.host, await f.host.start(f.input));
  expect(view).toMatchObject({ receivedCount: 2, importedCount: 2 });
  expect(isClosed()).toBe(true);
  const original = await f.runtime.adapter.get<{ record: string }>(
    "SELECT record FROM entries WHERE json_extract(record,'$.kind')='closure.image-operation-action' LIMIT 1",
  );
  expect(JSON.parse(original!.record).data.packet.budget).toMatchObject({
    planId: 'ordinary-default-v1',
    ceilingTokens: 8_000_000,
    cli: { mode: 'cli-observed', maxVisibleRounds: 1, reservationTokens: 65_536 },
  });
  const task = await f.runtime.adapter.get<{ record: string }>(
    "SELECT record FROM tasks WHERE json_extract(record,'$.kind')='closure.image-operation-http' LIMIT 1",
  );
  const retained = JSON.parse(task!.record).state.outcome.result;
  expect(retained.response.images).toHaveLength(2);
  expect(retained.cli.receipts.map((image: any) => image.provider.itemId)).toEqual([
    'first',
    'second',
  ]);
  expect(retained.cli.receipts[0]).toMatchObject({
    provider: { savedPath: artifact, threadId: 'image-thread', turnId: 'image-turn' },
    native: {
      operationId: f.input.operationId,
      conversationId: view.handle.conversationId,
      attemptId: view.attempts[0].attemptId,
    },
  });
  await f.host.select({
    handle: view.handle,
    actionId: randomUUID(),
    expectedRevision: view.revision,
    candidateId: view.candidates[1].candidateId,
  });
  await f.host.reconcile(view.handle);
  expect(calls.filter((method) => method === 'turn/start')).toHaveLength(1);
});

it('persists actual Codex partial byte receipts and observed usage as unknown and reconciles locally without another image invocation', async () => {
  const { f, calls } = await codexNativeFixture('interrupted');
  const view = await completed(f.host, await f.host.start(f.input));
  expect(view.attempts[0].state).toBe('unknown');
  expect(view.importedCount).toBe(2);
  const task = await f.runtime.adapter.get<{ record: string }>(
    "SELECT record FROM tasks WHERE json_extract(record,'$.kind')='closure.image-operation-http' LIMIT 1",
  );
  const retained = JSON.parse(task!.record).state.outcome.result;
  expect(retained.cli.state).toBe('unknown');
  expect(retained.cli.usage.totalTokens).toBe(12);
  expect(retained.cli.receipts).toHaveLength(2);
  expect(retained.response.images).toHaveLength(2);
  const before = calls.length;
  await f.host.reconcile(view.handle);
  expect(calls).toHaveLength(before);
});

it('runs genuine native actions/tasks/attempts through HTTP, retains all samples, selects and refines the actual saved base', async () => {
  const f = await fixture(),
    calls = controlledHttp(f);
  const first = await completed(f.host, await f.host.start(f.input));
  expect(first).toMatchObject({
    receivedCount: 3,
    importedCount: 3,
    phase: 'awaiting-selection',
    usage: 'unknown',
  });
  expect(new Set(first.candidates.map((candidate) => candidate.sampleId)).size).toBe(3);
  expect(loadStudioState(f.ports).state.media).toHaveLength(1); // equal bytes are one media, still three samples
  const chosen = first.candidates[1];
  const selected = await f.host.select({
    handle: first.handle,
    actionId: randomUUID(),
    expectedRevision: first.revision,
    candidateId: chosen.candidateId,
  });
  const refined = await completed(
    f.host,
    await f.host.refine({
      handle: first.handle,
      actionId: randomUUID(),
      expectedRevision: selected.revision,
      candidateId: chosen.candidateId,
      workVersionId: f.input.workVersionId,
      instruction: 'Add a lantern.',
      keep: ['blue coat'],
      samples: 1,
    }),
  );
  expect(refined).toMatchObject({ receivedCount: 4, importedCount: 4 });
  expect(refined.candidates.at(-1)?.parentCandidateId).toBe(chosen.candidateId);
  expect(calls).toHaveLength(2);
  expect(calls[0].url).toContain('/images/generations');
  expect(calls[1].url).toContain('/images/edits');
  const form = calls[1].body as FormData;
  expect(Buffer.from(await (form.get('image') as Blob).arrayBuffer())).toEqual(png);
  expect(String(form.get('prompt'))).toContain('blue coat');
  expect(String(form.get('prompt'))).toContain('Add a lantern.');
  const rows = await f.runtime.adapter.all<{ status: string; usage_json: string | null }>(
    'SELECT status,usage_json FROM closure_pi_attempts',
  );
  expect(rows).toHaveLength(2);
  expect(rows.every((row) => row.status === 'settled' && row.usage_json === null)).toBe(true);
  expect(JSON.stringify(refined)).not.toContain('synthetic-no-account');
  await f.cold();
  expect(await f.host.read(first.handle)).toEqual(refined);
  expect(await f.host.start(f.input)).toEqual(refined);
  expect(calls).toHaveLength(2);
});

it('repairs only failed local indexing from the retained native response and preserves the existing manual work', async () => {
  const f = await fixture(),
    calls = controlledHttp(f);
  f.indexFailure(true);
  const first = await completed(f.host, await f.host.start(f.input));
  expect(first.receivedCount).toBe(3);
  expect(first.importedCount).toBe(0);
  expect(calls).toHaveLength(1);
  const savedPrompt = loadStudioState(f.ports).state.versions[0].project.metadata.prompt_raw;
  await f.cold();
  f.indexFailure(false);
  const repaired = await f.host.reconcile(first.handle);
  expect(repaired.importedCount).toBe(3);
  expect(calls).toHaveLength(1);
  expect(loadStudioState(f.ports).state.versions[0].project.metadata.prompt_raw).toBe(savedPrompt);
});

it('keeps an uncertain provider result unknown without an internal retry or a reconcile resend', async () => {
  const f = await fixture();
  const fetch = vi.fn(async () => new Response('temporarily unavailable', { status: 503 }));
  vi.stubGlobal('fetch', fetch);
  const first = await completed(f.host, await f.host.start(f.input));
  expect(fetch).toHaveBeenCalledOnce();
  expect(first.attempts[0].state).toBe('unknown');
  expect(first).toMatchObject({ maxImages: 6, remainingImages: 3 });
  expect((await f.host.reconcile(first.handle)).receivedCount).toBe(0);
  expect(fetch).toHaveBeenCalledOnce();
  const rows = await f.runtime.adapter.all<{ status: string; usage_json: string | null }>(
    'SELECT status,usage_json FROM closure_pi_attempts',
  );
  expect(rows).toEqual([{ status: 'unknown', usage_json: null }]);
});

it('rejects stale selection CAS, foreign handles, changed input reuse and invalid sample counts without another provider dispatch', async () => {
  const f = await fixture(),
    calls = controlledHttp(f),
    first = await completed(f.host, await f.host.start(f.input));
  await expect(
    f.host.select({
      handle: first.handle,
      actionId: randomUUID(),
      expectedRevision: first.revision + 1,
      candidateId: first.candidates[0].candidateId,
    }),
  ).rejects.toThrow('revision-conflict');
  await expect(f.host.start({ ...f.input, samples: 1 })).rejects.toThrow('id-conflict');
  const other = await fixture();
  await expect(other.host.read(first.handle)).rejects.toThrow();
  for (const samples of [0, 4])
    expect(imageOperationStartSchema.safeParse({ ...f.input, samples }).success).toBe(false);
  expect(calls).toHaveLength(1);
});

it('checks the real source revision before a new action and refuses a replaced project before reads or sends', async () => {
  const f = await fixture(),
    calls = controlledHttp(f);
  const changed = createEmptyProjectDocument('Changed source', 'novel');
  changed.meta.id = f.ports.novelId;
  changed.meta.version = Number(f.input.source.ref.revision) + 1;
  saveProject(f.root, changed);
  await expect(f.host.start(f.input)).rejects.toThrow('source-changed');
  expect(calls).toHaveLength(0);
  const queued = await fixture(),
    queuedCalls = controlledHttp(queued);
  let changedAtDispatchCommit = false;
  queued.runtime.adapter.appendBeforeCommitHook((tx) => {
    if (
      !changedAtDispatchCommit &&
      tx.getSync("SELECT 1 FROM closure_pi_attempts WHERE status='dispatching'")
    ) {
      changedAtDispatchCommit = true;
      const next = createEmptyProjectDocument(
        'Changed while awaiting native dispatch commit',
        'novel',
      );
      next.meta.id = queued.ports.novelId;
      next.meta.version = Number(queued.input.source.ref.revision) + 1;
      saveProject(queued.root, next);
    }
  });
  const refused = await completed(queued.host, await queued.host.start(queued.input));
  expect(changedAtDispatchCommit).toBe(true);
  expect(queuedCalls).toHaveLength(0);
  expect(refused.attempts[0].state).toBe('failed');
  expect(await queued.runtime.adapter.all('SELECT status FROM closure_pi_attempts')).toEqual([
    { status: 'aborted' },
  ]);
  const captured = f.host;
  f.invalidate();
  expect(() => f.host).toThrow('project-replaced');
  await expect(
    captured.read({
      operationId: f.input.operationId,
      conversationId: '1',
    } as ImageOperationHandle),
  ).rejects.toThrow('project-replaced');
});

it('requires the image-specific qualifier even with an otherwise valid native image authority', async () => {
  const f = await fixture();
  const conversation = await f.runtime.harness.createConversation(
    { ownership: { kind: 'ownerless' } },
    BACKGROUND_CONTEXT,
  );
  const artifact = {
    version: 1,
    packet: {
      purpose: 'image-operation',
      projectPath: f.root,
      projectId: f.ports.novelId,
      registryId: f.ports.registryId,
      operationId: f.input.operationId,
      actionId: f.input.operationId,
      source: f.input.source,
      budget: null,
    },
    event: { kind: 'stop' },
  };
  const expectedAuthority = await f.runtime.authority.issueTurnAuthorityQueued({
    scope: 'conversation',
    scopeId: String(conversation.id),
    actor: 'image-test-actor',
    projectPath: f.root,
    role: 'image-operation',
    permissions: ['discussion'],
    revisions: { 'closure.image-operation-action': nativeSourceHash(artifact) },
  });
  expect(expectedAuthority).toBeDefined();
  const writer = createNativeAuthorActionWriter({
    adapter: f.runtime.adapter,
    authority: f.runtime.authority,
    gate: f.runtime.gate,
    services: f.runtime.services,
    actor: 'image-test-actor',
    projectPath: f.root,
  });
  await expect(
    writer.write(
      {
        purpose: 'image-operation',
        conversation,
        requestId: f.input.operationId,
        artifact: nativeSourceJson(artifact),
        expectedAuthority: expectedAuthority!,
      },
      BACKGROUND_CONTEXT,
    ),
  ).rejects.toThrow('image-operation-unqualified');
  // A failed decisive native commit closes this runtime. Inspect its rolled-back
  // durable state through a readonly SQLite connection, without opening another runtime.
  runtimes.delete(f.runtime);
  await expect(f.runtime.close()).rejects.toThrow('native-runtime-close-failed');
  const db = new Database(
    path.join(f.root, WORKSPACE_DIRECTORY_NAME, 'runtime/pi-durable.sqlite'),
    { readonly: true },
  );
  try {
    expect(db.prepare('SELECT * FROM closure_pi_attempts').all()).toHaveLength(0);
    expect(
      db
        .prepare(
          "SELECT * FROM entries WHERE json_extract(record,'$.kind')='closure.image-operation-action'",
        )
        .all(),
    ).toHaveLength(0);
    expect(db.prepare('SELECT * FROM closure_pi_bindings').all()).toHaveLength(0);
  } finally {
    db.close();
  }
});

it('installs once and authorizes two registered callers independently across close and reopen', async () => {
  const f = await fixture(),
    calls = controlledHttp(f);
  const a = f.register('document-a'),
    b = f.register('document-b');
  const apiA = f.api(a),
    apiB = f.api(b);
  expect(apiA).not.toBe(apiB);
  expect(f.api(a)).not.toBe(apiA);
  expect(() => installImageOperationProject(f.projectOptions())).toThrow('already-installed');
  const foreign = a.issue();
  expect(() =>
    f.service.forCaller({ ...foreign, studio: { ...foreign.studio, novelId: randomUUID() } }),
  ).toThrow('caller-project-mismatch');
  const first = await completed(apiA, await apiA.start({ ...f.input, samples: 1 }));
  const secondInput = { ...f.input, operationId: randomUUID(), samples: 1 };
  const second = await completed(apiB, await apiB.start(secondInput));
  a.close();
  await expect(apiA.read(first.handle)).rejects.toThrow('document-closed');
  expect(() => f.api(a)).toThrow('document-closed');
  expect((await f.api(b).read(second.handle)).receivedCount).toBe(1);
  const reopened = f.register('document-a');
  expect(await f.api(reopened).reconcile(first.handle)).toEqual(first);
  await expect(apiA.read(first.handle)).rejects.toThrow('document-closed');
  const selected = await f.api(reopened).select({
    handle: first.handle,
    actionId: randomUUID(),
    expectedRevision: first.revision,
    candidateId: first.candidates[0].candidateId,
  });
  const refined = await completed(
    f.api(b),
    await f.api(reopened).refine({
      handle: first.handle,
      actionId: randomUUID(),
      expectedRevision: selected.revision,
      candidateId: first.candidates[0].candidateId,
      workVersionId: f.input.workVersionId,
      instruction: 'Add a lantern.',
      keep: ['blue coat'],
      samples: 1,
    }),
  );
  expect(refined.receivedCount).toBe(2);
  expect(calls).toHaveLength(3);
  expect(await f.runtime.adapter.all('SELECT status FROM closure_pi_attempts')).toEqual([
    { status: 'settled' },
    { status: 'settled' },
    { status: 'settled' },
  ]);
});

it('keeps a queued native action on its original caller when another registered document binds', async () => {
  const f = await fixture(),
    calls = controlledHttp(f);
  const a = f.register('document-a'),
    b = f.register('document-b');
  const apiA = f.api(a);
  let replacement: ImageOperationApi | undefined, handle: ImageOperationHandle | undefined;
  f.runtime.adapter.appendBeforeCommitHook((tx) => {
    const task = tx.getSync<{ conversation_id: number }>(
      "SELECT conversation_id FROM tasks WHERE json_extract(record,'$.kind')='closure.image-operation-http' LIMIT 1",
    );
    if (!replacement && task) {
      a.close();
      replacement = f.api(b);
      handle = { operationId: f.input.operationId, conversationId: String(task.conversation_id) };
    }
  });
  await expect(apiA.start({ ...f.input, samples: 1 })).rejects.toThrow('document-closed');
  expect(replacement).toBeDefined();
  expect(handle).toBeDefined();
  const refused = await completed(replacement!, await replacement!.read(handle!));
  expect(refused.attempts[0].state).toBe('failed');
  expect(calls).toHaveLength(0);
  expect(await f.runtime.adapter.all('SELECT status FROM closure_pi_attempts')).toEqual([]);
  expect(a.effects).toEqual({ save: 0, index: 0, notify: 0 });
  const own = await completed(
    replacement!,
    await replacement!.start({ ...f.input, operationId: randomUUID(), samples: 1 }),
  );
  expect(own.importedCount).toBe(1);
  expect(calls).toHaveLength(1);
});

it('retains an in-flight response after caller close for fresh authorized local reconciliation without redispatch', async () => {
  const f = await fixture(),
    a = f.register('document-a'),
    b = f.register('document-b');
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const response = new Promise<void>((resolve) => {
    release = resolve;
  });
  const calls = controlledHttp(f, async () => {
    enter();
    await response;
  });
  const apiA = f.api(a),
    started = await apiA.start(f.input);
  await entered;
  try {
    a.close();
    await expect(apiA.read(started.handle)).rejects.toThrow('document-closed');
    expect((await f.api(b).read(started.handle)).receivedCount).toBe(0);
    expect(calls).toHaveLength(1);
  } finally {
    release();
  }
  f.indexFailure(true);
  const retained = await completed(f.api(b), started);
  expect(retained.receivedCount).toBe(3);
  expect(retained.importedCount).toBe(0);
  expect(a.effects).toEqual({ save: 0, index: 0, notify: 0 });
  const staleB = f.api(b);
  b.close();
  const reopenedB = f.register('document-b');
  f.indexFailure(false);
  const repaired = await f.api(reopenedB).reconcile(started.handle);
  expect(repaired.receivedCount).toBe(3);
  expect(repaired.importedCount).toBe(3);
  await expect(staleB.reconcile(started.handle)).rejects.toThrow('document-closed');
  expect(calls).toHaveLength(1);
  expect(reopenedB.effects.index).toBe(1);
  expect(await f.runtime.adapter.all('SELECT status,usage_json FROM closure_pi_attempts')).toEqual([
    { status: 'settled', usage_json: null },
  ]);
});

it('shares a genuine same-connection flight across project runtimes and dispatches immediately after release with zero artificial cooldown', async () => {
  const a = await fixture(),
    b = await fixture();
  b.input.target.connectionId = a.input.target.connectionId;
  a.input.samples = b.input.samples = 1;
  // Legacy pacing fields must be accepted for compatibility yet ignored (zero artificial delay).
  b.input.pacing = { enabled: true, minorSeconds: 5, majorSeconds: 30, newCompositionSeconds: 60 };
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let calls = 0,
    firstCompletedAt = 0,
    secondSentAt = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      calls++;
      if (calls === 1) {
        enter();
        await held;
        firstCompletedAt = Date.now();
      } else secondSentAt = Date.now();
      return new Response(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }),
  );
  const first = await a.host.start(a.input);
  await entered;
  const second = await b.host.start(b.input);
  try {
    await vi.waitFor(async () => expect((await b.host.read(second.handle)).phase).toBe('queued'));
    expect(calls).toBe(1);
  } finally {
    release();
  }
  await completed(a.host, first);
  const received = await completed(b.host, second);
  expect(received).toMatchObject({ receivedCount: 1, remainingImages: 5 });
  expect(received.phase).not.toBe('interval');
  const rows = await b.runtime.adapter.all<{ record: string }>('SELECT record FROM tasks');
  expect(rows.some((row) => JSON.parse(row.record).state.status === 'sleeping')).toBe(false);
  expect(calls).toBe(2);
  expect(secondSentAt - firstCompletedAt).toBeLessThan(2000);
});

interface NativePixelPipeline {
  png(): NativePixelPipeline;
  toBuffer(): Promise<Buffer>;
}
type NativePixelEngine = (
  bytes: Buffer,
  options: { raw: { width: number; height: number; channels: 4 } },
) => NativePixelPipeline;
function nativeManagedPixels() {
  const resources = resolveTestSharpResources();
  const runtime = path.join(resources, 'local-embedding', 'runtime');
  const sharp: NativePixelEngine = createRequire(path.join(runtime, 'package.json'))(
    path.join(runtime, 'node_modules', 'sharp'),
  );
  return {
    resources,
    async solid(width: number, height: number, color: readonly number[]) {
      const data = Buffer.alloc(width * height * 4);
      for (let index = 0; index < width * height; index++) data.set(color, index * 4);
      return sharp(data, { raw: { width, height, channels: 4 } })
        .png()
        .toBuffer();
    },
  };
}
function savedManagedRecipe(
  f: Awaited<ReturnType<typeof fixture>>,
  edit: (state: ReturnType<typeof loadStudioState>['state']) => void,
) {
  const loaded = loadStudioState(f.ports);
  edit(loaded.state);
  applyStudioCommand(loaded.state, 'work.save', { tabId: loaded.state.workbench.activeTabId });
  loaded.state.revision++;
  persistStudioState(f.ports, loaded.state, loaded.raw);
  f.input.workVersionId = loaded.state.versions.at(-1)!.id;
}
async function imageZip(bytes: Buffer) {
  return new JSZip().file('image.png', bytes).generateAsync({ type: 'nodebuffer' });
}

it('encodes actual managed raw Vibe bytes in a distinct native attempt before generation and selected-parent refinement', async () => {
  const pixels = nativeManagedPixels(),
    f = await fixture(undefined, pixels.resources);
  f.useNovelAi();
  f.input.samples = 1;
  f.input.maxImages = 3;
  const reference = await pixels.solid(64, 64, [0, 0, 255, 255]),
    generated = await pixels.solid(64, 64, [255, 0, 0, 255]);
  const media = importStudioMedia(f.ports, reference, 'Managed Vibe').media.at(-1)!;
  savedManagedRecipe(f, (state) => {
    applyStudioCommand(state, 'reference.add-vibe', {
      tabId: state.workbench.activeTabId,
      imageId: media.assetId,
    });
  });
  const recipe = structuredClone(loadStudioState(f.ports).state.versions.at(-1)!.project),
    encoded = Buffer.from([1, 7, 11, 19]);
  const zip = await imageZip(generated),
    calls: string[] = [],
    encodes: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, options: RequestInit) => {
      const body = JSON.parse(String(options.body));
      calls.push(String(url));
      const attempt = await f.runtime.adapter.get<{ attempt_id: string; phase: string }>(
        "SELECT attempt_id,phase FROM closure_pi_attempts WHERE status='dispatching' ORDER BY admitted_at_ms DESC LIMIT 1",
      );
      expect(attempt).toBeDefined();
      if (String(url).endsWith('/ai/encode-vibe')) {
        expect(attempt!.phase).toBe('image-vibe-encode:1');
        encodes.push(attempt!.attempt_id);
        expect(body).toMatchObject({ model: f.input.target.modelId, information_extracted: 1 });
        expect(f.ports.decodeImage(Buffer.from(body.image, 'base64'))).toMatchObject({
          width: 64,
          height: 64,
        });
        return new Response(encoded, { headers: { 'content-type': 'application/octet-stream' } });
      }
      expect(String(url)).toBe('https://controlled-image.invalid/v1/ai/generate-image');
      expect(attempt!.phase).toBe('image-operation');
      expect(body.parameters.reference_image_multiple).toEqual([encoded.toString('base64')]);
      expect(body.parameters.reference_strength_multiple).toEqual([1]);
      expect(body.parameters.reference_information_extracted_multiple).toEqual([1]);
      expect(body.action).toBe(calls.length === 2 ? 'generate' : 'img2img');
      if (body.action === 'img2img') {
        expect(body.parameters.image).toBeTruthy();
        expect(body.input).toContain('Keep: blue coat');
        expect(body.input).toContain('Add a lantern.');
      }
      return new Response(Uint8Array.from(zip), { headers: { 'content-type': 'application/zip' } });
    }),
  );
  const first = await completed(f.host, await f.host.start(f.input));
  expect(first).toMatchObject({ receivedCount: 1, remainingImages: 2, importedCount: 1 });
  const selected = await f.host.select({
    handle: first.handle,
    actionId: randomUUID(),
    expectedRevision: first.revision,
    candidateId: first.candidates[0].candidateId,
  });
  const refined = await completed(
    f.host,
    await f.host.refine({
      handle: first.handle,
      actionId: randomUUID(),
      expectedRevision: selected.revision,
      candidateId: selected.selectedCandidateId!,
      workVersionId: f.input.workVersionId,
      instruction: 'Add a lantern.',
      keep: ['blue coat'],
      samples: 1,
    }),
  );
  expect(refined).toMatchObject({ receivedCount: 2, remainingImages: 1, importedCount: 2 });
  expect(refined.candidates[1].parentCandidateId).toBe(first.candidates[0].candidateId);
  expect(encodes).toHaveLength(2);
  expect(new Set(encodes).size).toBe(2);
  const tasks = await f.runtime.adapter.all<{ record: string }>(
    "SELECT record FROM tasks WHERE json_extract(record,'$.kind')='closure.image-operation-http' ORDER BY id",
  );
  for (const [index, task] of tasks.entries()) {
    const result = JSON.parse(task.record).state.outcome.result;
    expect(result.encodings[0]).toMatchObject({
      encoding: encoded.toString('base64'),
      contentHash: imageBytesHash(encoded),
      model: f.input.target.modelId,
      information: 1,
      attemptId: encodes[index],
    });
    expect(result.attemptId).not.toBe(encodes[index]);
  }
  expect(loadStudioState(f.ports).state.versions.at(-1)!.project).toEqual(recipe);
  await f.host.reconcile(refined.handle);
  expect(calls).toHaveLength(4);
});

it('compiles actual managed base and precise references from the saved recipe without another encode or recipe mutation', async () => {
  const pixels = nativeManagedPixels(),
    f = await fixture(undefined, pixels.resources);
  f.useNovelAi();
  f.input.samples = 1;
  const input = await pixels.solid(128, 64, [0, 0, 255, 255]),
    output = await pixels.solid(64, 64, [255, 0, 0, 255]);
  const media = importStudioMedia(f.ports, input, 'Managed source').media.at(-1)!;
  savedManagedRecipe(f, (state) => {
    applyStudioCommand(state, 'reference.add-precise', {
      tabId: state.workbench.activeTabId,
      imageId: media.assetId,
    });
    const base = structuredClone(state.workbench),
      next = structuredClone(base),
      project = next.tabs[0].project!;
    project.references!.base = {
      id: randomUUID(),
      name: 'Managed base',
      path: media.relativePath,
      thumbnail: media.relativePath,
      width: media.width,
      height: media.height,
      strength: 0.7,
      noise: 0,
    };
    const precise = project.references!.precise[0];
    project.references!.precise = (['character', 'style', 'character&style'] as const).map(
      (type) => ({ ...precise, id: randomUUID(), type }),
    );
    applyStudioCommand(state, 'workbench.commit', { base, next });
  });
  const recipe = structuredClone(loadStudioState(f.ports).state.versions.at(-1)!.project),
    zip = await imageZip(output),
    fetch = vi.fn(async (url: string, options: RequestInit) => {
      expect(String(url)).toBe('https://controlled-image.invalid/v1/ai/generate-image');
      const request = JSON.parse(String(options.body));
      expect(request).toMatchObject({
        action: 'img2img',
        parameters: { n_samples: 1, strength: 0.7, noise: 0 },
      });
      expect(request.parameters.director_reference_images).toHaveLength(3);
      expect(
        request.parameters.director_reference_descriptions.map(
          (reference: { caption: { base_caption: string } }) => reference.caption.base_caption,
        ),
      ).toEqual(['character', 'style', 'character&style']);
      expect(request.parameters.director_reference_strength_values).toEqual([1, 1, 1]);
      expect(request.parameters.director_reference_secondary_strength_values).toEqual([0, 0, 0]);
      return new Response(Uint8Array.from(zip), { headers: { 'content-type': 'application/zip' } });
    });
  vi.stubGlobal('fetch', fetch);
  const view = await completed(f.host, await f.host.start(f.input));
  expect(view).toMatchObject({ receivedCount: 1, importedCount: 1 });
  expect(view.candidates[0].references.map((ref) => ref.role)).toEqual([
    'base',
    'identity',
    'style',
    'identity',
    'style',
  ]);
  expect(
    view.candidates[0].references.every(
      (ref) =>
        ref.assetId === media.assetId &&
        ref.version === media.version &&
        ref.contentHash === media.sha256,
    ),
  ).toBe(true);
  expect(loadStudioState(f.ports).state.versions.at(-1)!.project).toEqual(recipe);
  await f.host.reconcile(view.handle);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each(['nai-diffusion-4-full', 'nai-diffusion-5-full-medium'])(
  'qualifies %s inpaint independently and retains its actual raw crop before local composition',
  async (modelId) => {
    const pixels = nativeManagedPixels(),
      f = await fixture(undefined, pixels.resources);
    f.useNovelAi(modelId);
    f.input.samples = 1;
    f.input.maxImages = 2;
    const source = await pixels.solid(128, 128, [0, 0, 255, 255]),
      crop = await pixels.solid(64, 64, [255, 0, 0, 255]),
      maskBytes = await pixels.solid(64, 64, [255, 255, 255, 255]);
    const mask = importStudioMedia(f.ports, maskBytes, 'Managed mask').media.at(-1)!;
    const wrongMask = importStudioMedia(
      f.ports,
      await pixels.solid(128, 128, [255, 255, 255, 255]),
      'Different canvas',
    ).media.at(-1)!;
    const zipSource = await imageZip(source),
      zipCrop = await imageZip(crop);
    let calls = 0,
      retainedCropBeforeComposite = false;
    f.runtime.adapter.appendBeforeCommitHook((tx) => {
      const rows = tx.allSync<{ record: string }>(
        "SELECT record FROM tasks WHERE json_extract(record,'$.kind')='closure.image-operation-http' AND json_extract(record,'$.state.checkpoint.received') IS NOT NULL",
      );
      for (const row of rows) {
        const checkpoint = JSON.parse(row.record).state.checkpoint;
        if (!checkpoint.composites?.length) {
          expect(checkpoint.received.images[0].b64Json).toBe(crop.toString('base64'));
          retainedCropBeforeComposite = true;
        }
      }
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, options: RequestInit) => {
        calls++;
        expect(String(url)).toBe('https://controlled-image.invalid/v1/ai/generate-image');
        const request = JSON.parse(String(options.body));
        if (calls === 1) {
          expect(request).toMatchObject({ action: 'generate', model: modelId });
          if (modelId.endsWith('-medium'))
            expect(request.parameters).toMatchObject({ steps: 14, sampler: 'k_euler_ancestral' });
        } else {
          expect(request).toMatchObject({
            action: 'infill',
            model: `${modelId}-inpainting`,
            parameters: { width: 64, height: 64, n_samples: 1 },
          });
          expect(request.parameters.image).toBeTruthy();
          expect(request.parameters.mask).toBeTruthy();
          const attempt = await f.runtime.adapter.get<{ model_id: string }>(
            "SELECT model_id FROM closure_pi_attempts WHERE status='dispatching'",
          );
          expect(attempt!.model_id).toBe(request.model);
        }
        return new Response(Uint8Array.from(calls === 1 ? zipSource : zipCrop), {
          headers: { 'content-type': 'application/zip' },
        });
      }),
    );
    const first = await completed(f.host, await f.host.start(f.input));
    const selected = await f.host.select({
      handle: first.handle,
      actionId: randomUUID(),
      expectedRevision: first.revision,
      candidateId: first.candidates[0].candidateId,
    });
    const input = {
      handle: first.handle,
      actionId: randomUUID(),
      expectedRevision: selected.revision,
      candidateId: selected.selectedCandidateId!,
      workVersionId: f.input.workVersionId,
      instruction: 'Change only the selected region.',
      keep: ['blue coat'],
      samples: 1,
      inpaint: {
        mask: { assetId: mask.assetId, assetVersion: mask.version, contentHash: mask.sha256 },
        rect: { x: 0, y: 0, width: 64, height: 64 },
        size: { width: 64, height: 64 },
      },
    };
    await expect(
      f.host.refine({
        ...input,
        inpaint: { ...input.inpaint, mask: { ...input.inpaint.mask, contentHash: '0'.repeat(64) } },
      }),
    ).rejects.toThrow('managed image input unavailable');
    await expect(
      f.host.refine({
        ...input,
        inpaint: {
          ...input.inpaint,
          mask: {
            assetId: wrongMask.assetId,
            assetVersion: wrongMask.version,
            contentHash: wrongMask.sha256,
          },
        },
      }),
    ).rejects.toThrow('mask dimensions must match');
    if (modelId === 'nai-diffusion-4-full') {
      await expect(f.host.refine({ ...input, inpaint: undefined })).rejects.toThrow(
        'novelai-model-base-image-unsupported',
      );
    }
    expect((await f.host.read(first.handle)).acceptedActionIds).toEqual(selected.acceptedActionIds);
    expect(selected.acceptedActionIds).not.toContain(input.actionId);
    expect(calls).toBe(1);
    const refined = await completed(f.host, await f.host.refine(input));
    expect(refined.acceptedActionIds).toEqual([...selected.acceptedActionIds!, input.actionId]);
    expect(refined).toMatchObject({ receivedCount: 2, remainingImages: 0, importedCount: 2 });
    expect(retainedCropBeforeComposite).toBe(true);
    const candidate = refined.candidates[1];
    expect(candidate.rawProviderImage!.contentHash).toBe(imageBytesHash(crop));
    expect(candidate.contentHash).not.toBe(candidate.rawProviderImage!.contentHash);
    expect(candidate.references.map((ref) => ref.role)).toEqual(['base', 'mask']);
    expect(candidate.parentCandidateId).toBe(first.candidates[0].candidateId);
    const media = loadStudioState(f.ports).state.media.find(
      (asset) => asset.assetId === candidate.assetId,
    )!;
    expect(media).toMatchObject({ width: 128, height: 128 });
    await f.host.reconcile(refined.handle);
    await f.cold();
    expect((await f.host.reconcile(refined.handle)).receivedCount).toBe(2);
    expect(calls).toBe(2);
  },
);

it('fails an invalid saved Vibe vector locally after real encode receipts without admitting generation or retaining image occupancy', async () => {
  const pixels = nativeManagedPixels(),
    f = await fixture(undefined, pixels.resources);
  f.useNovelAi();
  f.input.samples = 1;
  f.input.maxImages = 1;
  const media = importStudioMedia(
    f.ports,
    await pixels.solid(64, 64, [0, 0, 255, 255]),
    'Managed Vibe',
  ).media.at(-1)!;
  savedManagedRecipe(f, (state) => {
    applyStudioCommand(state, 'reference.add-vibe', {
      tabId: state.workbench.activeTabId,
      imageId: media.assetId,
    });
    const base = structuredClone(state.workbench),
      next = structuredClone(base),
      references = next.tabs[0].project!.references!;
    references.vibes.push({
      ...references.vibes[0],
      id: randomUUID(),
      encoding: 'invalid saved vector!',
      model: 'nai-diffusion-4-5-full',
      encode: null,
    });
    applyStudioCommand(state, 'workbench.commit', { base, next });
  });
  const encoded = Buffer.from([1, 7, 11, 19]);
  const fetch = vi.fn(async (url: string) => {
    expect(String(url)).toBe('https://controlled-image.invalid/v1/ai/encode-vibe');
    const attempt = await f.runtime.adapter.get<{ phase: string; status: string }>(
      'SELECT phase,status FROM closure_pi_attempts ORDER BY admitted_at_ms DESC LIMIT 1',
    );
    expect(attempt).toMatchObject({ phase: 'image-vibe-encode:1', status: 'dispatching' });
    return new Response(encoded, { headers: { 'content-type': 'application/octet-stream' } });
  });
  vi.stubGlobal('fetch', fetch);
  const view = await completed(f.host, await f.host.start(f.input));
  expect(view).toMatchObject({
    remainingImages: 1,
    receivedCount: 0,
    importedCount: 0,
    acceptedActionIds: [f.input.operationId],
  });
  expect(view.attempts[0]).toMatchObject({ state: 'failed', attemptId: null });
  const attempts = await f.runtime.adapter.all<{ phase: string; status: string }>(
    'SELECT phase,status FROM closure_pi_attempts',
  );
  expect(attempts).toEqual([{ phase: 'image-vibe-encode:1', status: 'settled' }]);
  const task = await f.runtime.adapter.get<{ record: string }>(
    "SELECT record FROM tasks WHERE json_extract(record,'$.kind')='closure.image-operation-http'",
  );
  const artifact = JSON.parse(task!.record).state.outcome.result;
  expect(artifact.encodings[0]).toMatchObject({
    encoding: encoded.toString('base64'),
    contentHash: imageBytesHash(encoded),
  });
  await f.cold();
  expect((await f.host.reconcile(view.handle)).remainingImages).toBe(1);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('retains the actual local composition cause and raw crop receipt without claiming a full-source derivative', async () => {
  const pixels = nativeManagedPixels(),
    f = await fixture(undefined, pixels.resources);
  f.useNovelAi();
  f.input.samples = 1;
  f.input.maxImages = 2;
  const source = await pixels.solid(128, 128, [0, 0, 255, 255]),
    invalidCrop = await pixels.solid(32, 32, [255, 0, 0, 255]);
  const mask = importStudioMedia(
    f.ports,
    await pixels.solid(64, 64, [255, 255, 255, 255]),
    'Managed mask',
  ).media.at(-1)!;
  const sourceZip = await imageZip(source),
    cropZip = await imageZip(invalidCrop);
  let calls = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(Uint8Array.from(++calls === 1 ? sourceZip : cropZip), {
          headers: { 'content-type': 'application/zip' },
        }),
    ),
  );
  const first = await completed(f.host, await f.host.start(f.input));
  const selected = await f.host.select({
    handle: first.handle,
    actionId: randomUUID(),
    expectedRevision: first.revision,
    candidateId: first.candidates[0].candidateId,
  });
  const actionId = randomUUID(),
    refined = await completed(
      f.host,
      await f.host.refine({
        handle: first.handle,
        actionId,
        expectedRevision: selected.revision,
        candidateId: selected.selectedCandidateId!,
        workVersionId: f.input.workVersionId,
        instruction: 'Change the selected region.',
        keep: ['blue coat'],
        samples: 1,
        inpaint: {
          mask: { assetId: mask.assetId, assetVersion: mask.version, contentHash: mask.sha256 },
          rect: { x: 0, y: 0, width: 64, height: 64 },
          size: { width: 64, height: 64 },
        },
      }),
    );
  expect(refined).toMatchObject({ receivedCount: 2, importedCount: 1, remainingImages: 0 });
  expect(refined.acceptedActionIds).toContain(actionId);
  expect(refined.attempts[1]).toMatchObject({
    state: 'received',
    error: 'image-local-composite-unavailable: 重绘结果尺寸不匹配',
  });
  const candidate = refined.candidates[1];
  expect(candidate).toMatchObject({
    status: 'received',
    assetId: '',
    contentHash: '',
    parentCandidateId: first.candidates[0].candidateId,
  });
  expect(candidate.rawProviderImage).toMatchObject({ contentHash: imageBytesHash(invalidCrop) });
  expect(candidate.rawProviderImage!.assetId).not.toBe('');
  const task = await f.runtime.adapter.get<{ record: string }>(
    "SELECT record FROM tasks WHERE json_extract(record,'$.input.actionId')=?",
    actionId,
  );
  expect(JSON.parse(task!.record).state.outcome.result.response.images[0].b64Json).toBe(
    invalidCrop.toString('base64'),
  );
  expect(calls).toBe(2);
});

it('keeps an uncertain admitted raw Vibe encode occupied and stops without generation or a reconciliation resend', async () => {
  const pixels = nativeManagedPixels(),
    f = await fixture(undefined, pixels.resources);
  f.useNovelAi();
  f.input.samples = 1;
  f.input.maxImages = 1;
  const reference = await pixels.solid(64, 64, [0, 0, 255, 255]);
  const media = importStudioMedia(f.ports, reference, 'Managed Vibe').media.at(-1)!;
  savedManagedRecipe(f, (state) =>
    applyStudioCommand(state, 'reference.add-vibe', {
      tabId: state.workbench.activeTabId,
      imageId: media.assetId,
    }),
  );
  const fetch = vi.fn(async (url: string) => {
    expect(String(url)).toBe('https://controlled-image.invalid/v1/ai/encode-vibe');
    const attempt = await f.runtime.adapter.get<{ status: string }>(
      "SELECT status FROM closure_pi_attempts WHERE phase='image-vibe-encode:1'",
    );
    expect(attempt!.status).toBe('dispatching');
    throw new Error('controlled response unavailable after dispatch');
  });
  vi.stubGlobal('fetch', fetch);
  const view = await completed(f.host, await f.host.start(f.input));
  expect(view).toMatchObject({ receivedCount: 0, importedCount: 0, remainingImages: 0 });
  expect(view.attempts[0].state).toBe('unknown');
  await f.host.stop(view.handle);
  await f.host.reconcile(view.handle);
  await f.cold();
  await f.host.reconcile(view.handle);
  expect(fetch).toHaveBeenCalledTimes(1);
});
