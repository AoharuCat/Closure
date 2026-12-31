import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { inflateSync } from 'node:zlib';
import Database from 'better-sqlite3';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { rmBestEffort } from './rmBestEffort';
import type {
  ImageStudioRequest,
  StudioWireResult,
} from '@closure/shared-contracts/contracts/image-studio';
import type {
  ImageOperationApi,
  ImageOperationStart,
  ImageOperationView,
} from '@closure/shared-contracts';
import { WORKSPACE_DIRECTORY_NAME } from '../../../../../packages/shared-contracts/src/contracts/workspace-paths';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { closeDb } from '@closure/storage-engine/db';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { registerImageStudioIpc } from '../main/ipc/imageStudioIpc';
import { closeDialogueHostsForProject } from '../main/runtime/piDurable/dialogueHostRegistry';
import { captureAuthorizedNativeProject } from '../main/core/nativeProjectAuthority';
import {
  reviewImageOperationPixels,
  reviewImageOperationPixelsForOperation,
} from '../main/imageStudio/imageOperationReview';
import { isProjectLockHeld } from '@closure/storage-engine/fs/projectWriteLock';
import type { StudioStorePorts } from '@closure/media-research/imageStudio/store';
import { prepareOriginalVisionImage, prepareVisionImage } from '@closure/media-research/research/visionAnalysis';
import { resolveModel } from '../main/ipc/modelGatewayIpc';
import { readModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import {
  installAgentImagePartsCore,
  __setAgentImagePartsCoreForTest,
  __clearImageRelayCacheForTest,
} from '../main/ipc/agentImageParts';

const h = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const fs = require('node:fs');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const os = require('node:os');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const p = require('node:path');
  const baseRoot = process.env.IMAGE_HOST_TEST_ROOT || os.tmpdir();
  const initialHome = fs.realpathSync.native(
    fs.mkdtempSync(p.join(baseRoot, 'image-review-home-')),
  );
  const appData = p.join(initialHome, 'appdata');
  fs.mkdirSync(appData, { recursive: true });
  return {
    baseRoot,
    initialHome,
    home: initialHome,
    appData,
    handlers: new Map<string, (event: any, input: unknown) => Promise<StudioWireResult>>(),
    association: undefined as any,
    root: '',
    config: { keys: [] } as any,
  };
});
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const redirected = { ...actual, homedir: () => h.home };
  return { ...redirected, default: redirected };
});
vi.mock('electron', () => ({
  app: { getPath: () => h.appData, isPackaged: false },
  ipcMain: { handle: (name: string, fn: any) => h.handlers.set(name, fn) },
  nativeImage: {
    createFromBuffer: (bytes: Buffer) => {
      const chunks: Buffer[] = [];
      for (let offset = 8; offset < bytes.length; ) {
        const length = bytes.readUInt32BE(offset);
        if (bytes.toString('ascii', offset + 4, offset + 8) === 'IDAT')
          chunks.push(bytes.subarray(offset + 8, offset + 8 + length));
        offset += length + 12;
      }
      expect(inflateSync(Buffer.concat(chunks))).toHaveLength(5);
      return { isEmpty: () => false, getSize: () => ({ width: 1, height: 1 }) };
    },
  },
  net: { fetch: (...args: Parameters<typeof globalThis.fetch>) => globalThis.fetch(...args) },
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => structuredClone(h.config),
}));
vi.mock('../main/ipc/projectIpc', () => ({
  getSenderWatchedProjectDir: () => h.root,
  getSenderWatchedProjectAssociation: () => h.association,
}));
vi.mock('@closure/shell-core/core/toolNotify', () => ({
  notifyUI: vi.fn(),
  registerShadowWorkspaceNotifyChecker: vi.fn(),
}));

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
  'base64',
);
let root: string, event: any, doc: ReturnType<typeof createEmptyProjectDocument>;
const model = { keyId: 'fixture-http', modelId: 'fixture-image' };
beforeEach(() => {
  h.home = mkdtempSync(path.join(h.baseRoot, 'image-review-home-'));
  h.appData = path.join(h.home, 'appdata');
  mkdirSync(h.appData, { recursive: true });
  root = mkdtempSync(path.join(h.baseRoot, 'image-ipc-'));
  allowPath(root);
  doc = createEmptyProjectDocument('Image IPC fixture', 'novel');
  saveProject(root, doc);
  const registration = ensureProject({
    name: doc.meta.name,
    type: 'novel',
    localFingerprint: root,
    path: root,
  });
  doc.meta.project_id = registration.projectId;
  saveProject(root, doc);
  h.root = root;
  model.keyId = `fixture-${path.basename(root)}`;
  const sender = {
    id: Math.floor(Math.random() * 1e8),
    isDestroyed: () => false,
    mainFrame: {},
    once: vi.fn(),
  };
  event = { sender, senderFrame: sender.mainFrame };
  h.association = { sender };
  h.config = {
    keys: [
      {
        id: model.keyId,
        name: 'Controlled HTTP',
        protocol: 'openai-compatible',
        baseUrl: 'https://image-fixture.invalid/v1',
        apiKey: 'synthetic-image-account',
        models: [{ id: model.modelId, capability: 'image', enabled: true }],
      },
    ],
  };
  mkdirSync(path.join(root, WORKSPACE_DIRECTORY_NAME), { recursive: true });
  writeFileSync(
    path.join(root, WORKSPACE_DIRECTORY_NAME, 'model-hard-limits.json'),
    JSON.stringify({
      schemaVersion: 1,
      models: {
        [model.keyId]: {
          contextWindow: 32768,
          maxOutputTokens: 512,
          provenance: 'controlled-http-fixture-only',
          version: 1,
        },
      },
    }),
  );
  installAgentImagePartsCore({
    prepareImage: prepareVisionImage,
    prepareOriginalImage: prepareOriginalVisionImage,
    resolveModelRef: resolveModel,
    readModelConfig: readModelConfigFromDisk,
  });
  registerImageStudioIpc();
});
afterEach(async () => {
  const homeToClean = h.home;
  await closeDialogueHostsForProject(root);
  revokePath(root);
  closeDb();
  vi.unstubAllGlobals();
  __setAgentImagePartsCoreForTest(null);
  __clearImageRelayCacheForTest();
  rmBestEffort(homeToClean);
});
afterAll(() => {
  rmBestEffort(h.initialHome);
});

async function request(input: ImageStudioRequest, caller = event) {
  return h.handlers.get('image-studio:request')!(caller, input);
}
async function successful(input: ImageStudioRequest) {
  const result = await request(input);
  if (!result.ok) throw new Error(result.error.message);
  return result;
}
async function open() {
  return (await successful({ action: 'open', projectDir: root, documentId: randomUUID() })).view;
}
async function prepared(binding: any) {
  return (await successful({ action: 'operation-prepare', projectDir: root, binding, model }))
    .data as {
    source: ImageOperationStart['source'];
    target: ImageOperationStart['target'];
    capabilities: Record<string, unknown>;
  };
}
async function operate(
  binding: any,
  operation: Extract<ImageStudioRequest, { action: 'operation' }>['operation'],
) {
  return (await successful({ action: 'operation', projectDir: root, binding, operation }))
    .data as ImageOperationView;
}

async function importedCandidate() {
  const opened = await open();
  await successful({
    action: 'command',
    projectDir: root,
    binding: opened.binding,
    name: 'workbench.new',
    input: {},
  });
  const current = await successful({ action: 'read', projectDir: root, binding: opened.binding });
  const base = structuredClone(current.view.workbench) as any,
    next = structuredClone(base);
  next.tabs[0].project.prompt_structure.base_prompt_raw = 'A traveller in a blue coat.';
  await successful({
    action: 'command',
    projectDir: root,
    binding: opened.binding,
    name: 'workbench.commit',
    input: { base, next },
  });
  await successful({
    action: 'command',
    projectDir: root,
    binding: opened.binding,
    name: 'work.save',
    input: { tabId: next.activeTabId },
  });
  const stored = JSON.parse(readFileSync(path.join(root, 'assets/studio/workbench.json'), 'utf8'));
  const prep = await prepared(opened.binding);
  let view = await operate(opened.binding, {
    method: 'start',
    input: {
      operationId: randomUUID(),
      workVersionId: stored.versions[0].id,
      directionId: 'a',
      target: prep.target,
      source: prep.source,
      samples: 1,
      purpose: 'portrait',
      maxImages: 2,
      pacing: { enabled: false, minorSeconds: 5, majorSeconds: 30, newCompositionSeconds: 60 },
    },
  });
  await vi.waitFor(
    async () => {
      view = await operate(opened.binding, { method: 'read', input: view.handle });
      expect(view.attempts[0]?.state).toBe('received');
    },
    { timeout: 10000 },
  );
  view = await operate(opened.binding, { method: 'reconcile', input: view.handle });
  expect(view.candidates[0].status).toBe('imported');
  const capture = captureAuthorizedNativeProject(event, root);
  const denied = () => {
    throw new Error('review attempted a Studio mutation');
  };
  const studio: StudioStorePorts = {
    novelId: doc.meta.id,
    registryId: doc.meta.project_id!,
    assertCurrent: capture.assertCurrent,
    readState: () => readFileSync(path.join(root, 'assets/studio/workbench.json'), 'utf8'),
    writeState: denied,
    decodeImage: denied,
    saveImage: denied,
    indexImage: denied,
    assertUseTarget: denied,
    notify: denied,
  };
  const api: ImageOperationApi = {
    start: (input) => operate(opened.binding, { method: 'start', input }),
    read: (input) => operate(opened.binding, { method: 'read', input }),
    reconcile: (input) => operate(opened.binding, { method: 'reconcile', input }),
    select: (input) => operate(opened.binding, { method: 'select', input }),
    refine: (input) => operate(opened.binding, { method: 'refine', input }),
    stop: (input) => operate(opened.binding, { method: 'stop', input }),
  };
  return {
    api,
    binding: opened.binding,
    handle: view.handle,
    candidateId: view.candidates[0].candidateId,
    capture,
    studio,
    source: prep.source,
    reviewId: randomUUID(),
    instruction: 'Describe the visible coat and list anything you cannot determine.',
    abort: new AbortController().signal,
  };
}

function controlledProvider() {
  let visionCalls = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, options: RequestInit) => {
      if (String(url).endsWith('/images/generations')) {
        return new Response(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      expect(String(url)).toContain('/chat/completions');
      expect(isProjectLockHeld(root)).toBe(false);
      const payload = JSON.parse(String(options.body));
      expect(payload.max_tokens ?? payload.max_completion_tokens).toBe(512);
      const imageParts = payload.messages
        .flatMap((message: any) => (Array.isArray(message.content) ? message.content : []))
        .filter((part: any) => part.type === 'image_url');
      expect(imageParts).toEqual([
        {
          type: 'image_url',
          image_url: expect.objectContaining({
            url: `data:image/png;base64,${png.toString('base64')}`,
          }),
        },
      ]);
      const db = new Database(
        path.join(root, WORKSPACE_DIRECTORY_NAME, 'runtime/pi-durable.sqlite'),
        { readonly: true },
      );
      try {
        db.pragma('busy_timeout = 5000');
        expect(
          db.prepare("SELECT * FROM closure_pi_attempts WHERE status='dispatching'").all(),
        ).toHaveLength(1);
      } finally {
        db.close();
      }
      visionCalls++;
      if (payload.stream === true) {
        const event = (choices: unknown[]) =>
          `data: ${JSON.stringify({ id: 'controlled-completion', object: 'chat.completion.chunk', created: 1, model: 'gpt-4.1-mini', choices })}\n\n`;
        return new Response(
          event([
            {
              index: 0,
              delta: {
                role: 'assistant',
                content: '{"observed":"A blue coat.","uncertain":["Identity"]}',
              },
              finish_reason: null,
            },
          ]) +
            event([{ index: 0, delta: {}, finish_reason: 'stop' }]) +
            'data: [DONE]\n\n',
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        );
      }
      return new Response(
        JSON.stringify({
          id: 'controlled-completion',
          object: 'chat.completion',
          created: 1,
          model: 'gpt-4.1-mini',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: '{"observed":"A blue coat.","uncertain":["Identity"]}',
              },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 12, total_tokens: 22 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }),
  );
  return () => visionCalls;
}

it('sends actual imported candidate pixels through the existing configured native vision root and retains real native locators on replay', async () => {
  const calls = controlledProvider();
  h.config.keys[0].models.push({
    id: 'gpt-4.1-mini',
    capability: 'text',
    alias: 'Controlled vision',
    enabled: true,
  });
  h.config.visionModel = { keyId: model.keyId, modelId: 'gpt-4.1-mini' };
  const input = await importedCandidate();
  const first = await reviewImageOperationPixels(input);
  expect(first.observed).toContain('A blue coat.');
  expect(first.nativeAnswerEntryId).toBeTruthy();
  expect(first.nativeOriginalRequestId).toBe(first.operation.originalRequestId);
  expect(first.contentHash).toMatch(/^[a-f0-9]{64}$/);
  expect(first.replayed).toBe(false);
  expect(calls()).toBe(1);
  const replay = await reviewImageOperationPixels(input);
  expect(replay.replayed).toBe(true);
  expect(replay.nativeAnswerEntryId).toBe(first.nativeAnswerEntryId);
  expect(calls()).toBe(1);
});

it('refuses unconfigured vision and changed captured source without claiming pixel review or dispatching a vision request', async () => {
  const calls = controlledProvider(),
    input = await importedCandidate();
  await expect(reviewImageOperationPixels(input)).rejects.toThrow('vision-unconfigured');
  expect(calls()).toBe(0);
  h.config.keys[0].models.push({
    id: 'gpt-4.1-mini',
    capability: 'text',
    alias: 'Controlled vision',
    enabled: true,
  });
  h.config.visionModel = { keyId: model.keyId, modelId: 'gpt-4.1-mini' };
  doc.meta.version++;
  doc.meta.name = 'Changed after candidate';
  saveProject(root, doc);
  await expect(reviewImageOperationPixels(input)).rejects.toThrow('source changed');
  expect(calls()).toBe(0);
});

it('mounts explicit author pixel review on the registered sender IPC after releasing the preparation lock', async () => {
  const calls = controlledProvider();
  h.config.keys[0].models.push({ id: 'gpt-4.1-mini', capability: 'text', enabled: true });
  h.config.visionModel = { keyId: model.keyId, modelId: 'gpt-4.1-mini' };
  const input = await importedCandidate();
  const result = await successful({
    action: 'operation-review',
    projectDir: root,
    binding: input.binding,
    review: {
      handle: input.handle,
      candidateId: input.candidateId,
      reviewId: input.reviewId,
      instruction: input.instruction,
    },
  });
  expect(result.data).toMatchObject({
    observed: expect.stringContaining('A blue coat.'),
    nativeAnswerEntryId: expect.any(String),
    nativeOriginalRequestId: expect.any(String),
  });
  expect(calls()).toBe(1);
  await request({ action: 'close', projectDir: root, binding: input.binding });
  expect(
    (
      await request({
        action: 'operation-review',
        projectDir: root,
        binding: input.binding,
        review: {
          handle: input.handle,
          candidateId: input.candidateId,
          reviewId: randomUUID(),
          instruction: input.instruction,
        },
      })
    ).ok,
  ).toBe(false);
  expect(calls()).toBe(1);
});

it('reviews pixels through a genuine configured parent operation and retains its original run domain without creating another author root', async () => {
  const calls = controlledProvider();
  h.config.keys[0].models.push({ id: 'gpt-4.1-mini', capability: 'text', enabled: true });
  h.config.visionModel = { keyId: model.keyId, modelId: 'gpt-4.1-mini' };
  const input = await importedCandidate(),
    parent = await reviewImageOperationPixels(input);
  const childInput = { ...input, reviewId: randomUUID(), operation: parent.operation };
  const child = await reviewImageOperationPixelsForOperation(childInput);
  expect(child.operation.projectPath).toBe(parent.operation.projectPath);
  expect(child.operation).not.toEqual(parent.operation);
  expect(child.nativeOriginalRequestId).toBe(child.operation.originalRequestId);
  expect(child.nativeAnswerEntryId).not.toBe(parent.nativeAnswerEntryId);
  expect(calls()).toBe(2);
  const replay = await reviewImageOperationPixelsForOperation(childInput);
  expect(replay.replayed).toBe(true);
  expect(calls()).toBe(2);
  const db = new Database(path.join(root, WORKSPACE_DIRECTORY_NAME, 'runtime/pi-durable.sqlite'), {
    readonly: true,
  });
  try {
    db.pragma('busy_timeout = 5000');
    const bindings = db
      .prepare(
        "SELECT binding_json FROM closure_pi_bindings WHERE json_extract(binding_json,'$.runBudget') IS NOT NULL",
      )
      .all() as { binding_json: string }[];
    const domains = bindings.map((row) => JSON.parse(row.binding_json).runBudget.budgetRef);
    expect(domains.length).toBeGreaterThanOrEqual(2);
    expect(new Set(domains).size).toBe(1);
  } finally {
    db.close();
  }
});
