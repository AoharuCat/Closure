import { randomUUID } from 'node:crypto';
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
import { inflateSync } from 'node:zlib';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type {
  ImageStudioRequest,
  StudioWireResult,
} from '@closure/shared-contracts/contracts/image-studio';
import type { ImageOperationStart, ImageOperationView } from '@closure/shared-contracts';
import { imageOperationInpaintSizeSchema } from '../../../../../packages/shared-contracts/src/contracts/image-operation';
import {
  parseRpcMessage,
  type CodexRpcConnection,
  type RpcMessage,
} from '@closure/model-protocols/codex-cli';
import type { CodexOwnedProfile } from '@closure/pi-runtime-host/runtime/cliBridge/codex/profile';
import { WORKSPACE_DIRECTORY_NAME } from '../../../../../packages/shared-contracts/src/contracts/workspace-paths';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { closeDb } from '@closure/storage-engine/db';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { isProjectLockHeld } from '@closure/storage-engine/fs/projectWriteLock';
import { observeSourceLive } from '../main/fs/sourceObserver';
import {
  prepareImageOperationTarget,
  resolveImageOperationTarget,
} from '../main/imageStudio/imageOperationTarget';
import { registerImageStudioIpc } from '../main/ipc/imageStudioIpc';
import { closeDialogueHostsForProject } from '../main/runtime/piDurable/dialogueHostRegistry';

const h = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const fs = require('node:fs');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const os = require('node:os');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const p = require('node:path');
  return {
    appData: fs.realpathSync.native(fs.mkdtempSync(p.join(os.tmpdir(), 'image-ipc-appdata-'))),
    handlers: new Map<string, (event: any, input: unknown) => Promise<StudioWireResult>>(),
    association: undefined as any,
    root: '',
    config: { keys: [] } as any,
    codex: undefined as
      | {
          createProfile(): Promise<CodexOwnedProfile>;
          openProfile(
            profile: CodexOwnedProfile,
          ): Promise<CodexRpcConnection & { close(): Promise<void> }>;
        }
      | undefined,
  };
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
// Only external profile/process/RPC ports are controlled. The real Main carrier,
// native planner, immutable author bindings, tasks and admission remain mounted.
vi.mock('@closure/pi-runtime-host/runtime/cliBridge/codex/profile', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@closure/pi-runtime-host/runtime/cliBridge/codex/profile')>();
  return {
    ...actual,
    createCodexProfile: () => {
      if (!h.codex) throw new Error('unexpected image CLI profile');
      return h.codex.createProfile();
    },
    openCodexProfile: (_command: unknown, profile: CodexOwnedProfile) => {
      if (!h.codex) throw new Error('unexpected image CLI transport');
      return h.codex.openProfile(profile);
    },
  };
});
vi.mock('@closure/pi-runtime-host/runtime/cliBridge/codex/process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@closure/pi-runtime-host/runtime/cliBridge/codex/process')>();
  return {
    ...actual,
    resolveCodexCommand: () => {
      if (!h.codex) throw new Error('unexpected image CLI command');
      return { command: 'controlled-fixture', executable: 'controlled-fixture', prefix: [] };
    },
    codexVersion: async () => {
      if (!h.codex) throw new Error('unexpected image CLI version');
      return 'controlled-carrier';
    },
  };
});

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
  'base64',
);
let root: string, event: any, doc: ReturnType<typeof createEmptyProjectDocument>;
const model = { keyId: 'fixture-http', modelId: 'fixture-image' };
beforeEach(() => {
  h.codex = undefined;
  root = realpathSync.native(
    mkdtempSync(path.join(process.env.IMAGE_HOST_TEST_ROOT || tmpdir(), 'image-ipc-')),
  );
  allowPath(root);
  doc = createEmptyProjectDocument('Image IPC fixture', 'novel');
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
  registerImageStudioIpc();
});
afterEach(async () => {
  await closeDialogueHostsForProject(root);
  revokePath(root);
  closeDb();
  vi.unstubAllGlobals();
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

it('resolves the explicit HTTP image from one actual config snapshot and requalifies credential and execution changes', () => {
  const publicTarget = prepareImageOperationTarget(model);
  const privateTarget = resolveImageOperationTarget(publicTarget.target);
  expect(privateTarget.model.apiKey).toBe('synthetic-image-account');
  expect(JSON.stringify(publicTarget)).not.toContain('synthetic-image-account');
  expect(privateTarget.capabilities).toEqual({ generate: true, edit: false, maxSamples: 1 });
  expect(publicTarget.capabilities).toMatchObject({
    referenceEdit: 'unverified',
    batch: 'unverified',
    remoteVerification: 'unverified',
  });
  expect(() => prepareImageOperationTarget({ keyId: 'default', modelId: 'default' })).toThrow(
    'explicit',
  );
  h.config.keys[0].apiKey = 'changed-synthetic-account';
  expect(() => privateTarget.assertCurrent()).toThrow('configuration changed');
  expect(() => resolveImageOperationTarget(publicTarget.target)).toThrow('configuration changed');
  h.config.keys[0].models[0].enabled = false;
  expect(() => prepareImageOperationTarget(model)).toThrow('disabled');
});

it('selects NovelAI only from the explicit saved image format and requalifies changing that format before effects', () => {
  h.config.keys[0].models[0].imageApi = 'novelai';
  const prepared = prepareImageOperationTarget(model),
    target = resolveImageOperationTarget(prepared.target);
  expect(target.imageApi).toBe('novelai');
  expect(prepared.capabilities).toMatchObject({
    admittedSamples: 3,
    batch: 'configured',
    referenceEdit: 'unverified',
    remoteVerification: 'unverified',
  });
  delete h.config.keys[0].models[0].imageApi;
  expect(() => target.assertCurrent()).toThrow('configuration changed');
  expect(
    resolveImageOperationTarget(prepareImageOperationTarget(model).target).imageApi,
  ).toBeUndefined();
});

it('reports managed reference modes only for the exact configured NovelAI model and keeps remote verification unknown', () => {
  const selected = h.config.keys[0].models[0];
  selected.id = 'nai-diffusion-4-5-full';
  selected.imageApi = 'novelai';
  const ref = { keyId: model.keyId, modelId: selected.id };
  expect(prepareImageOperationTarget(ref).capabilities).toMatchObject({
    referenceEdit: 'configured',
    remoteVerification: 'unverified',
    managedReferences: { base: true, precise: true, vibe: true, inpaint: true },
  });
  expect(
    resolveImageOperationTarget(prepareImageOperationTarget(ref).target).capabilities.edit,
  ).toBe(true);
  for (const id of [
    'nai-diffusion-4-full',
    'nai-diffusion-4-curated-preview',
    'nai-diffusion-5-full-medium',
  ]) {
    selected.id = id;
    const preparation = prepareImageOperationTarget({ ...ref, modelId: id });
    const resolved = resolveImageOperationTarget(preparation.target),
      v4 = id.startsWith('nai-diffusion-4-');
    expect(preparation.target.modelId).toBe(id);
    expect(resolved.model.modelId).toBe(id);
    expect(preparation.capabilities).toMatchObject({
      referenceEdit: 'configured',
      remoteVerification: 'unverified',
      managedReferences: { base: !v4, precise: false, vibe: v4, inpaint: true },
    });
    expect(resolved.capabilities.edit).toBe(true);
  }
  selected.id = ref.modelId;
  delete selected.imageApi;
  expect(prepareImageOperationTarget(ref).capabilities).toMatchObject({
    referenceEdit: 'unverified',
    managedReferences: { base: false, precise: false, vibe: false, inpaint: false },
  });
});

it('rejects custom inpaint sizes outside the original 64-pixel grid and area limit at the closed IPC boundary', async () => {
  const opened = await open(),
    fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const input = {
    handle: { operationId: randomUUID(), conversationId: '1' },
    actionId: randomUUID(),
    expectedRevision: 0,
    candidateId: 'unselected',
    workVersionId: 'saved-version',
    instruction: 'Change the selected region.',
    keep: [],
    samples: 1,
    inpaint: {
      mask: { assetId: 'managed-mask', assetVersion: 1, contentHash: '0'.repeat(64) },
      rect: { x: 0, y: 0, width: 64, height: 64 },
      size: { width: 64, height: 64 },
    },
  };
  for (const size of [
    { width: 1, height: 64 },
    { width: 65, height: 64 },
    { width: 64, height: 127 },
    { width: 2112, height: 64 },
    { width: 2048, height: 2048 },
  ]) {
    const result = await request({
      action: 'operation',
      projectDir: root,
      binding: opened.binding,
      operation: { method: 'refine', input: { ...input, inpaint: { ...input.inpaint, size } } },
    });
    // The existing IPC catch exposes schema refusals as response_failed.
    expect(result).toMatchObject({ ok: false, error: { code: 'response_failed' } });
    expect(imageOperationInpaintSizeSchema.safeParse(size).success).toBe(false);
  }
  expect(imageOperationInpaintSizeSchema.parse({ width: 64, height: 64 })).toEqual({
    width: 64,
    height: 64,
  });
  expect(imageOperationInpaintSizeSchema.parse({ width: 2048, height: 1536 })).toEqual({
    width: 2048,
    height: 1536,
  });
  expect(fetch).not.toHaveBeenCalled();
  expect(existsSync(path.join(root, WORKSPACE_DIRECTORY_NAME, 'runtime/pi-durable.sqlite'))).toBe(
    false,
  );
});

it('qualifies the registered captured source with the real document observer and leaves mere reads without a runtime', async () => {
  doc.asset_cards = [
    {
      id: 'same-work-character',
      type: 'character',
      name: 'Mira',
      tags: [],
      relationships: [],
      sourceRefs: [],
      status: 'draft',
    },
  ];
  saveProject(root, doc);
  const view = await open(),
    prep = await prepared(view.binding);
  const observed = observeSourceLive(root, {
    work: prep.source.ref.work,
    domain: 'project-document',
    sourceId: 'project.yaml',
  });
  expect(observed.ok).toBe(true);
  if (!observed.ok) throw new Error(observed.message);
  expect(prep.source.ref).toEqual(observed.observation.ref);
  expect(prep.source.ref.contentHash).toMatch(/^[a-f0-9]{64}$/);
  expect(view.context?.sourceQualification).toBe('not-qualified-for-execution');
  expect(view.operations).toEqual({ entries: [], hasMore: false });
  const entry = view.sourceEntries!.find((value) => value.kind === 'asset-card')!;
  expect(entry).toMatchObject({
    label: 'Mira',
    cardType: 'character',
    context: {
      novelId: doc.meta.id,
      sourceId: 'asset-card:same-work-character',
      expectedSourceRevision: String(doc.meta.version + 1),
      horizon: null,
      storyTime: null,
      viewpoint: null,
      referenceRoles: [],
      returnTarget: { kind: 'asset-card', cardId: 'same-work-character' },
    },
  });
  const entity = await successful({
    action: 'open',
    projectDir: root,
    documentId: randomUUID(),
    context: entry.context,
  });
  expect(JSON.parse(entity.view.context!.snapshot)).toMatchObject(doc.asset_cards![0]);
  const freshPrep = await prepared(entity.view.binding);
  expect(freshPrep.source.ref.work).toMatchObject({ namespace: 'project', workId: doc.meta.id });
  const read = await request({
    action: 'operation',
    projectDir: root,
    binding: view.binding,
    operation: { method: 'read', input: { operationId: randomUUID(), conversationId: '1' } },
  });
  expect(read.ok).toBe(false);
  expect(existsSync(path.join(root, WORKSPACE_DIRECTORY_NAME, 'runtime/pi-durable.sqlite'))).toBe(
    false,
  );
});

it('runs actual sender IPC through native image execution and saved media then selects and explicitly cold-reopens without resend', async () => {
  const calls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, options: RequestInit) => {
      expect(isProjectLockHeld(root)).toBe(false);
      const db = new Database(
        path.join(root, WORKSPACE_DIRECTORY_NAME, 'runtime/pi-durable.sqlite'),
        { readonly: true },
      );
      try {
        expect(
          db.prepare("SELECT status FROM closure_pi_attempts WHERE status='dispatching'").all(),
        ).toHaveLength(1);
        expect(db.prepare('SELECT * FROM closure_pi_bindings').all()).toHaveLength(1);
      } finally {
        db.close();
      }
      expect(JSON.parse(String(options.body)).n).toBe(1);
      calls.push(String(url));
      return new Response(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }),
  );
  const view = await open();
  await successful({
    action: 'command',
    projectDir: root,
    binding: view.binding,
    name: 'workbench.new',
    input: {},
  });
  const read = await successful({ action: 'read', projectDir: root, binding: view.binding });
  const base = structuredClone(read.view.workbench) as any,
    next = structuredClone(base);
  next.tabs[0].project.prompt_structure.base_prompt_raw = 'A traveller in a blue coat.';
  await successful({
    action: 'command',
    projectDir: root,
    binding: view.binding,
    name: 'workbench.commit',
    input: { base, next },
  });
  await successful({
    action: 'command',
    projectDir: root,
    binding: view.binding,
    name: 'work.save',
    input: { tabId: next.activeTabId },
  });
  const studio = JSON.parse(readFileSync(path.join(root, 'assets/studio/workbench.json'), 'utf8'));
  const prep = await prepared(view.binding);
  const input: ImageOperationStart = {
    operationId: randomUUID(),
    workVersionId: studio.versions[0].id,
    directionId: 'direction-a',
    target: prep.target,
    source: prep.source,
    samples: 1,
    purpose: 'portrait',
    maxImages: 2,
    pacing: { enabled: false, minorSeconds: 5, majorSeconds: 30, newCompositionSeconds: 60 },
  };
  let result = await operate(view.binding, { method: 'start', input });
  await vi.waitFor(
    async () => {
      result = await operate(view.binding, { method: 'read', input: result.handle });
      expect(result.attempts.length).toBe(1);
      expect(result.attempts[0].state).toBe('received');
    },
    { timeout: 10000 },
  );
  result = await operate(view.binding, { method: 'reconcile', input: result.handle });
  expect(result.receivedCount).toBe(1);
  expect(result.importedCount).toBe(1);
  const selected = await operate(view.binding, {
    method: 'select',
    input: {
      handle: result.handle,
      actionId: randomUUID(),
      expectedRevision: result.revision,
      candidateId: result.candidates[0].candidateId,
    },
  });
  expect(selected.phase).toBe('selected');
  const beforeBind = (await successful({ action: 'read', projectDir: root, binding: view.binding }))
    .view;
  await successful({
    action: 'bind',
    projectDir: root,
    binding: view.binding,
    assetId: beforeBind.media[0].assetId,
    target: { kind: 'project-cover', subjectId: doc.meta.id, slot: 'cover' },
    expectedRevision: beforeBind.revision,
    expectedProjectRevision: beforeBind.projectRevision!,
  });
  const refine = await request({
    action: 'operation',
    projectDir: root,
    binding: view.binding,
    operation: {
      method: 'refine',
      input: {
        handle: result.handle,
        actionId: randomUUID(),
        expectedRevision: selected.revision,
        candidateId: selected.selectedCandidateId!,
        workVersionId: input.workVersionId,
        instruction: 'Add a lantern.',
        keep: ['blue coat'],
        samples: 1,
      },
    },
  });
  expect(refine.ok).toBe(false);
  expect(calls).toHaveLength(1);
  await successful({
    action: 'operation',
    projectDir: root,
    binding: view.binding,
    operation: { method: 'stop', input: result.handle },
  });
  await request({ action: 'close', projectDir: root, binding: view.binding });
  await closeDialogueHostsForProject(root);
  const reopened = await open();
  expect(reopened.operations).toEqual({
    entries: [{ handle: result.handle, start: input, contextSourceId: 'project.yaml:meta' }],
    hasMore: false,
  });
  expect(
    (
      await request({
        action: 'operation',
        projectDir: root,
        binding: reopened.binding,
        operation: { method: 'read', input: result.handle },
      })
    ).ok,
  ).toBe(false);
  const restored = await operate(reopened.binding, { method: 'start', input });
  const reconciled = await operate(reopened.binding, {
    method: 'reconcile',
    input: restored.handle,
  });
  expect(reconciled.importedCount).toBe(1);
  expect(calls).toHaveLength(1);
  const media = (await successful({ action: 'read', projectDir: root, binding: reopened.binding }))
    .view.media;
  expect(readFileSync(path.join(root, media[0].relativePath))).toEqual(png);
  expect(
    JSON.parse(readFileSync(path.join(root, 'assets/studio/workbench.json'), 'utf8')).versions[0]
      .project.metadata.prompt_raw,
  ).toBe('A traveller in a blue coat.');
});

it('rejects subframes replaced associations and closed registered documents before native image effects', async () => {
  const view = await open();
  const input = {
    action: 'operation-prepare',
    projectDir: root,
    binding: view.binding,
    model,
  } as const;
  expect((await request(input, { ...event, senderFrame: {} })).ok).toBe(false);
  h.association = { sender: event.sender };
  expect((await request(input)).ok).toBe(false);
  const fresh = await open();
  await request({ action: 'close', projectDir: root, binding: fresh.binding });
  expect((await request({ ...input, binding: fresh.binding })).ok).toBe(false);
  expect(existsSync(path.join(root, WORKSPACE_DIRECTORY_NAME, 'runtime/pi-durable.sqlite'))).toBe(
    false,
  );
});

it('rejects stale captured source and renderer source substitutions before native submission', async () => {
  const view = await open(),
    prep = await prepared(view.binding);
  const start: ImageOperationStart = {
    operationId: randomUUID(),
    workVersionId: 'not-saved',
    directionId: 'a',
    target: prep.target,
    source: { ...prep.source, viewpoint: 'renderer-substitution' },
    samples: 1,
    purpose: 'portrait',
    maxImages: 2,
    pacing: { enabled: false, minorSeconds: 5, majorSeconds: 30, newCompositionSeconds: 60 },
  };
  const forged = await request({
    action: 'operation',
    projectDir: root,
    binding: view.binding,
    operation: { method: 'start', input: start },
  });
  expect(forged.ok).toBe(false);
  expect(existsSync(path.join(root, WORKSPACE_DIRECTORY_NAME, 'runtime/pi-durable.sqlite'))).toBe(
    false,
  );
  doc.meta.name = 'Changed source';
  doc.meta.version++;
  saveProject(root, doc);
  expect(
    (await request({ action: 'operation-prepare', projectDir: root, binding: view.binding, model }))
      .ok,
  ).toBe(false);
  expect(existsSync(path.join(root, WORKSPACE_DIRECTORY_NAME, 'runtime/pi-durable.sqlite'))).toBe(
    false,
  );
});

it('uses genuine native author planning to save same-work agent directions under the accepted finite image control before image dispatch', async () => {
  mkdirSync(path.join(root, WORKSPACE_DIRECTORY_NAME), { recursive: true });
  writeFileSync(
    path.join(root, WORKSPACE_DIRECTORY_NAME, 'model-hard-limits.json'),
    JSON.stringify({
      schemaVersion: 1,
      models: {
        [model.keyId]: {
          contextWindow: 128000,
          maxOutputTokens: 32768,
          provenance: 'controlled-http-planning-fixture-only',
          version: 1,
        },
      },
    }),
  );
  h.config.keys[0].models.unshift({
    id: 'gpt-4.1-mini',
    capability: 'text',
    alias: 'Controlled planning',
    enabled: true,
  });
  const calls: string[] = [];
  const draft = {
    brief: {
      summary: 'Two reversible visual proposals.',
      claims: [{ kind: 'proposal', text: 'A blue traveller coat.', sourceIds: [] }],
      identity: 'A traveller',
      outfit: 'Blue coat',
      style: 'Illustrated',
      era: 'Proposed era',
      sceneState: 'At rest',
      keep: ['traveller'],
      avoid: [],
      checks: ['coat'],
    },
    directions: ['portrait', 'wide landscape'].map((composition) => ({
      title: composition,
      description: `Proposed ${composition}`,
      prompt: `A blue-coated traveller, ${composition}`,
      negativePrompt: '',
      keep: ['blue coat'],
      change: [composition],
      effectivePlan: {
        subject: 'traveller',
        scene: 'resting',
        purpose: 'portrait',
        composition,
        outfit: 'blue coat',
        lighting: 'daylight',
        style: 'illustration',
        references: 'none',
        operation: 'generate',
        detailChange: 'uncertain',
      },
    })),
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, options: RequestInit) => {
      expect(isProjectLockHeld(root)).toBe(false);
      calls.push(String(url));
      if (String(url).endsWith('/images/generations')) {
        const body = JSON.parse(String(options.body));
        expect(body.n).toBe(1);
        expect(body.prompt).toContain('traveller');
        return new Response(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      expect(String(url)).toContain('/chat/completions');
      const payload = JSON.parse(String(options.body)),
        content = JSON.stringify(draft);
      expect(JSON.stringify(payload.messages)).toContain('Design two traveller portraits');
      const db = new Database(
        path.join(root, WORKSPACE_DIRECTORY_NAME, 'runtime/pi-durable.sqlite'),
        { readonly: true },
      );
      try {
        expect(
          db.prepare("SELECT * FROM closure_pi_attempts WHERE status='dispatching'").all(),
        ).toHaveLength(1);
        const original = db
          .prepare(
            "SELECT record FROM entries WHERE json_extract(record,'$.kind')='closure.image-operation-action' ORDER BY id LIMIT 1",
          )
          .get() as { record: string };
        expect(JSON.parse(original.record).data.event.input).toMatchObject({
          maxImages: 3,
          planning: { directionCount: 2 },
        });
      } finally {
        db.close();
      }
      if (payload.stream) {
        const event = (choices: unknown[]) =>
          `data: ${JSON.stringify({ id: 'planning-fixture', object: 'chat.completion.chunk', created: 1, model: 'gpt-4.1-mini', choices })}\n\n`;
        return new Response(
          event([{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }]) +
            event([{ index: 0, delta: {}, finish_reason: 'stop' }]) +
            'data: [DONE]\n\n',
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        );
      }
      return new Response(
        JSON.stringify({
          id: 'planning-fixture',
          object: 'chat.completion',
          created: 1,
          model: 'gpt-4.1-mini',
          choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 12, total_tokens: 22 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }),
  );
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
  next.tabs[0].project.prompt_structure.base_prompt_raw = 'Manual traveller base';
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
  const saved = await successful({
    action: 'command',
    projectDir: root,
    binding: opened.binding,
    name: 'version.list',
    input: { tabId: next.activeTabId },
  });
  const baseVersion = (saved.data as any).versions[0];
  const planningId = randomUUID();
  const started = await successful({
    action: 'operation-plan',
    projectDir: root,
    binding: opened.binding,
    plan: {
      planningId,
      baseWorkVersionId: baseVersion.id,
      model,
      purpose: 'portrait',
      intent: 'Design two traveller portraits',
      directionCount: 2,
      variantsPerDirection: 1,
      maxImages: 3,
      expectedRevision: saved.view.revision,
      pacing: { enabled: false, minorSeconds: 5, majorSeconds: 30, newCompositionSeconds: 60 },
    },
  });
  let view = started.data as ImageOperationView;
  expect(view.handle.operationId).toBe(planningId);
  expect(view.acceptedActionIds).toContain(planningId);
  await vi.waitFor(
    async () => {
      view = await operate(opened.binding, { method: 'read', input: view.handle });
      expect(view.planningStatus?.state).toBe('ready');
      expect(view.attempts).toHaveLength(2);
      expect(view.attempts.every((attempt) => attempt.state === 'received')).toBe(true);
    },
    { timeout: 15000 },
  );
  view = await operate(opened.binding, { method: 'reconcile', input: view.handle });
  expect(view).toMatchObject({
    maxImages: 3,
    remainingImages: 1,
    receivedCount: 2,
    importedCount: 2,
    phase: 'awaiting-selection',
  });
  expect(view.plan!.directions).toHaveLength(2);
  expect(view.plan!.native.nativeEntryId).toBeTruthy();
  expect(view.plan!.planningId).toBe(planningId);
  const versions = (
    await successful({
      action: 'command',
      projectDir: root,
      binding: opened.binding,
      name: 'version.list',
      input: { tabId: next.activeTabId },
    })
  ).data as any;
  expect(versions.versions).toHaveLength(3);
  for (const direction of view.plan!.directions) {
    const actual = versions.versions.find((version: any) => version.id === direction.workVersionId);
    expect(actual).toMatchObject({
      source: 'agent',
      parentId: baseVersion.id,
      workId: baseVersion.workId,
    });
    expect(
      JSON.parse(actual.project.metadata.extra_json).closure_image_operation.native.nativeEntryId,
    ).toBe(view.plan!.native.nativeEntryId);
  }
  expect(versions.versions[0]).toEqual(baseVersion);
  expect(calls.filter((url) => url.endsWith('/images/generations'))).toHaveLength(2);
  expect(calls.filter((url) => url.includes('/chat/completions'))).toHaveLength(1);
});

it('refuses an author exploration above its explicit finite image limit before any model dispatch', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const opened = await open();
  const result = await request({
    action: 'operation-plan',
    projectDir: root,
    binding: opened.binding,
    plan: {
      planningId: randomUUID(),
      baseWorkVersionId: 'not-saved',
      model,
      purpose: 'portrait',
      intent: 'Two designs',
      directionCount: 2,
      variantsPerDirection: 1,
      maxImages: 1,
      expectedRevision: opened.revision,
    },
  });
  expect(result.ok).toBe(false);
  expect(fetch).not.toHaveBeenCalled();
});

it('derives real character and scene usage targets and persists same-work adoption with target and Studio CAS requalified on bind', async () => {
  doc.asset_cards = [
    {
      id: 'mira',
      type: 'character',
      name: 'Mira',
      tags: [],
      relationships: [],
      sourceRefs: [],
      status: 'draft',
    },
    {
      id: 'lantern',
      type: 'prop',
      name: 'Lantern',
      tags: [],
      relationships: [],
      sourceRefs: [],
      status: 'draft',
    },
  ];
  doc.scene_graph = {
    nodes: [
      {
        id: 'arrival',
        title: 'Arrival',
        storyTime: 0,
        presentationOrder: { chapter: 0, pos: 0 },
        role: 'normal',
        lineTags: [],
      },
    ],
    edges: [],
    lines: [],
    art_overrides: [],
    version: 0,
    updatedBy: 'user',
  };
  saveProject(root, doc);
  const opened = await open();
  const avatar = opened.usageTargets!.find((entry) => entry.target.kind === 'character-avatar')!;
  const scene = opened.usageTargets!.find((entry) => entry.target.kind === 'scene-illustration')!;
  expect(avatar).toMatchObject({
    label: 'Mira',
    sourceId: 'asset-card:mira',
    target: { kind: 'character-avatar', subjectId: 'mira', slot: 'avatar' },
  });
  expect(scene).toMatchObject({
    label: 'Arrival',
    sourceId: 'scene-graph:arrival',
    target: { kind: 'scene-illustration', subjectId: 'arrival', slot: 'illustration' },
  });
  expect(opened.usageTargets!.some((entry) => entry.target.subjectId === 'lantern')).toBe(false);
  const entry = opened.sourceEntries!.find((entry) => entry.kind === 'scene')!;
  const actualScene = await successful({
    action: 'open',
    projectDir: root,
    documentId: randomUUID(),
    context: entry.context,
  });
  expect(JSON.parse(actualScene.view.context!.snapshot)).toEqual(doc.scene_graph.nodes[0]);
  await prepared(actualScene.view.binding);
  const imported = await successful({
    action: 'import',
    projectDir: root,
    binding: actualScene.view.binding,
    bytes: png,
    sourceName: 'adoption.png',
  });
  const assetId = imported.view.media[0].assetId;
  const first = await successful({
    action: 'bind',
    projectDir: root,
    binding: actualScene.view.binding,
    assetId,
    target: avatar.target,
    expectedRevision: imported.view.revision,
    expectedProjectRevision: imported.view.projectRevision!,
  });
  expect(first.view.uses).toEqual([{ target: avatar.target, assetId, revision: 1 }]);
  const stale = await request({
    action: 'bind',
    projectDir: root,
    binding: actualScene.view.binding,
    assetId,
    target: scene.target,
    expectedRevision: imported.view.revision,
    expectedProjectRevision: first.view.projectRevision!,
  });
  expect(stale.ok).toBe(false);
  const second = await successful({
    action: 'bind',
    projectDir: root,
    binding: actualScene.view.binding,
    assetId,
    target: scene.target,
    expectedRevision: first.view.revision,
    expectedProjectRevision: first.view.projectRevision!,
  });
  expect(second.view.uses).toHaveLength(2);
  expect(second.view.projectRevision).toBe(opened.projectRevision);
  expect(second.view.projectCover).toBeNull();
  const forged = await request({
    action: 'bind',
    projectDir: root,
    binding: actualScene.view.binding,
    assetId,
    target: { kind: 'character-avatar', subjectId: 'lantern', slot: 'avatar' },
    expectedRevision: second.view.revision,
    expectedProjectRevision: second.view.projectRevision!,
  });
  expect(forged.ok).toBe(false);
  const staleTarget = await request({
    action: 'bind',
    projectDir: root,
    binding: actualScene.view.binding,
    assetId,
    target: avatar.target,
    expectedRevision: second.view.revision,
    expectedProjectRevision: second.view.projectRevision! + 1,
  });
  expect(staleTarget.ok).toBe(false);
  await request({ action: 'close', projectDir: root, binding: actualScene.view.binding });
  const restored = await open();
  expect(restored.uses).toEqual(second.view.uses);
  expect(restored.media[0].assetId).toBe(assetId);
  expect(existsSync(path.join(root, WORKSPACE_DIRECTORY_NAME, 'runtime/pi-durable.sqlite'))).toBe(
    false,
  );
});

it('admits both genuine planned CLI siblings from their immutable action bindings after an occupied connection releases', async () => {
  mkdirSync(path.join(root, WORKSPACE_DIRECTORY_NAME), { recursive: true });
  writeFileSync(
    path.join(root, WORKSPACE_DIRECTORY_NAME, 'model-hard-limits.json'),
    JSON.stringify({
      schemaVersion: 1,
      models: {
        [model.keyId]: {
          contextWindow: 128000,
          maxOutputTokens: 32768,
          provenance: 'controlled-planning-fixture-only',
          version: 1,
        },
      },
    }),
  );
  h.config.keys[0].models.unshift({ id: 'gpt-4.1-mini', capability: 'text', enabled: true });
  const cliModel = { keyId: `cli-${path.basename(root)}`, modelId: 'selected-model' };
  h.config.keys.push({
    id: cliModel.keyId,
    name: 'Controlled CLI',
    protocol: 'codex-cli',
    baseUrl: '',
    apiKey: '',
    cliConfigRef: 'C:/synthetic-owned/image-auth.json',
    models: [{ id: cliModel.modelId, capability: 'image', enabled: true }],
  });
  let releaseFirst!: () => void;
  const firstMayFinish = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const profiles: string[] = [],
    turns: string[] = [],
    closed = new Set<string>();
  const native = () =>
    new Database(path.join(root, WORKSPACE_DIRECTORY_NAME, 'runtime/pi-durable.sqlite'), {
      readonly: true,
    });
  h.codex = {
    async createProfile() {
      const profile = path.join(root, `controlled-image-profile-${profiles.length}`),
        cwd = path.join(profile, 'work');
      profiles.push(profile);
      mkdirSync(cwd, { recursive: true });
      mkdirSync(path.join(profile, 'protocol-schema/v2'), { recursive: true });
      const fallbackSchema = JSON.stringify({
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
                  savedPath: {
                    anyOf: [{ $ref: '#/definitions/AbsolutePathBuf' }, { type: 'null' }],
                  },
                },
              },
            ],
          },
        },
      });
      writeFileSync(
        path.join(profile, 'protocol-schema/v2/ItemCompletedNotification.json'),
        process.env.IMAGE_CLI_SCHEMA ? readFileSync(process.env.IMAGE_CLI_SCHEMA) : fallbackSchema,
      );
      writeFileSync(path.join(cwd, 'received.png'), png);
      return { root: profile, home: profile, cwd, env: {}, cleanup: async () => undefined };
    },
    async openProfile(profile) {
      const listeners = new Set<(message: RpcMessage) => void>(),
        id = path.basename(profile.root);
      const threadId = `thread-${id}`,
        turnId = `turn-${id}`,
        savedPath = path.join(profile.cwd, 'received.png');
      const emit = (method: string, params: unknown) => {
        const message = parseRpcMessage(JSON.stringify({ method, params }));
        for (const listener of listeners) listener(message);
      };
      return {
        async request(method) {
          if (method === 'account/read') return { account: { type: 'chatgpt' } };
          if (method === 'model/list')
            return {
              data: [
                { id: cliModel.modelId, model: cliModel.modelId, displayName: 'Controlled image' },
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
              thread: { id: threadId, ephemeral: true },
              model: cliModel.modelId,
              modelProvider: 'openai',
              approvalPolicy: 'never',
              sandbox: { type: 'readOnly', networkAccess: false },
              cwd: profile.cwd,
            };
          if (method === 'turn/start') {
            expect(isProjectLockHeld(root)).toBe(false);
            const db = native();
            try {
              const attempts = db
                .prepare<[], { outcome_json: string }>(
                  "SELECT outcome_json FROM closure_pi_attempts WHERE phase='image-operation' AND status='dispatching'",
                )
                .all();
              expect(attempts).toHaveLength(1);
              expect(JSON.parse(attempts[0].outcome_json).runBudget).toMatchObject({
                ceilingTokens: 8_000_000,
                reservedTokens: 65_536,
                bound: { source: 'cli-observed', maxVisibleRounds: 1 },
              });
            } finally {
              db.close();
            }
            turns.push(id);
            if (turns.length === 1) await firstMayFinish;
            emit('turn/started', { threadId, turn: { id: turnId } });
            emit('item/completed', {
              threadId,
              turnId,
              item: {
                type: 'imageGeneration',
                id: `image-${id}`,
                status: 'completed',
                result: '',
                savedPath,
              },
            });
            emit('thread/tokenUsage/updated', {
              threadId,
              turnId,
              tokenUsage: { total: { inputTokens: 7, outputTokens: 5, totalTokens: 12 } },
            });
            emit('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } });
            return { turn: { id: turnId } };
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
          closed.add(id);
        },
      };
    },
  };
  const draft = {
    brief: {
      summary: 'Two visual proposals.',
      claims: [{ kind: 'proposal', text: 'A blue traveller coat.', sourceIds: [] }],
      identity: 'A traveller',
      outfit: 'Blue coat',
      style: 'Illustrated',
      era: 'Proposed era',
      sceneState: 'At rest',
      keep: ['traveller'],
      avoid: [],
      checks: ['coat'],
    },
    directions: ['portrait', 'wide landscape'].map((composition) => ({
      title: composition,
      description: `Proposed ${composition}`,
      prompt: `A blue-coated traveller, ${composition}`,
      negativePrompt: '',
      keep: ['blue coat'],
      change: [composition],
      effectivePlan: {
        subject: 'traveller',
        scene: 'resting',
        purpose: 'portrait',
        composition,
        outfit: 'blue coat',
        lighting: 'daylight',
        style: 'illustration',
        references: 'none',
        operation: 'generate',
        detailChange: 'uncertain',
      },
    })),
  };
  const fetch = vi.fn(async (url: string, options: RequestInit) => {
    expect(String(url)).toContain('/chat/completions');
    expect(isProjectLockHeld(root)).toBe(false);
    const payload = JSON.parse(String(options.body)),
      content = JSON.stringify(draft);
    if (payload.stream) {
      const event = (choices: unknown[]) =>
        `data: ${JSON.stringify({ id: 'planning-fixture', object: 'chat.completion.chunk', created: 1, model: 'gpt-4.1-mini', choices })}\n\n`;
      return new Response(
        event([{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }]) +
          event([{ index: 0, delta: {}, finish_reason: 'stop' }]) +
          'data: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } },
      );
    }
    return new Response(
      JSON.stringify({
        id: 'planning-fixture',
        object: 'chat.completion',
        created: 1,
        model: 'gpt-4.1-mini',
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 12, total_tokens: 22 },
      }),
      { headers: { 'content-type': 'application/json' } },
    );
  });
  vi.stubGlobal('fetch', fetch);
  const opened = await open();
  await successful({
    action: 'command',
    projectDir: root,
    binding: opened.binding,
    name: 'workbench.new',
    input: {},
  });
  const base = JSON.parse(
    readFileSync(path.join(root, 'assets/studio/workbench.json'), 'utf8'),
  ).workbench;
  const next = structuredClone(base);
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
  const studio = JSON.parse(readFileSync(path.join(root, 'assets/studio/workbench.json'), 'utf8'));
  const prep = (
    await successful({
      action: 'operation-prepare',
      projectDir: root,
      binding: opened.binding,
      model: cliModel,
    })
  ).data as {
    source: ImageOperationStart['source'];
    target: ImageOperationStart['target'];
  };
  const firstInput: ImageOperationStart = {
    operationId: randomUUID(),
    workVersionId: studio.versions[0].id,
    directionId: 'occupying-cli',
    target: prep.target,
    source: prep.source,
    samples: 1,
    purpose: 'portrait',
    maxImages: 1,
    pacing: { enabled: false, minorSeconds: 5, majorSeconds: 30, newCompositionSeconds: 60 },
  };
  try {
    const first = await operate(opened.binding, { method: 'start', input: firstInput });
    await vi.waitFor(() => expect(turns).toHaveLength(1), { timeout: 10000 });
    const current = await successful({ action: 'read', projectDir: root, binding: opened.binding });
    const started = await successful({
      action: 'operation-plan',
      projectDir: root,
      binding: opened.binding,
      plan: {
        planningId: randomUUID(),
        baseWorkVersionId: firstInput.workVersionId,
        model: cliModel,
        purpose: 'portrait',
        intent: 'Design two traveller portraits',
        directionCount: 2,
        variantsPerDirection: 1,
        maxImages: 3,
        expectedRevision: current.view.revision,
        pacing: firstInput.pacing,
      },
    });
    let view = started.data as ImageOperationView;
    await vi.waitFor(
      async () => {
        view = await operate(opened.binding, { method: 'read', input: view.handle });
        expect(view.planningStatus?.state).toBe('ready');
        expect(view.attempts).toHaveLength(2);
        expect(turns).toHaveLength(1);
        const db = native();
        try {
          const tasks = db
            .prepare<[number], { record: string }>(
              "SELECT record FROM tasks WHERE conversation_id=? AND json_extract(record,'$.kind')='closure.image-operation-http'",
            )
            .all(Number(view.handle.conversationId));
          expect(tasks).toHaveLength(2);
          expect(tasks.map((row) => JSON.parse(row.record).state.checkpoint.pacing.phase)).toEqual([
            'queued',
            'queued',
          ]);
        } finally {
          db.close();
        }
      },
      { timeout: 15000 },
    );
    releaseFirst();
    await vi.waitFor(
      async () => {
        view = await operate(opened.binding, { method: 'read', input: view.handle });
        expect(view.attempts.map((attempt) => attempt.state)).toEqual(['received', 'received']);
      },
      { timeout: 40000 },
    );
    view = await operate(opened.binding, { method: 'reconcile', input: view.handle });
    const occupied = await operate(opened.binding, { method: 'reconcile', input: first.handle });
    expect(view).toMatchObject({
      maxImages: 3,
      remainingImages: 1,
      receivedCount: 2,
      importedCount: 2,
    });
    expect(occupied).toMatchObject({
      maxImages: 1,
      remainingImages: 0,
      receivedCount: 1,
      importedCount: 1,
    });
    expect(turns).toHaveLength(3);
    expect(closed.size).toBe(3);
    expect(fetch).toHaveBeenCalledTimes(1);
    const db = native();
    try {
      const tasks = db
        .prepare<[number], { record: string }>(
          "SELECT record FROM tasks WHERE conversation_id=? AND json_extract(record,'$.kind')='closure.image-operation-http'",
        )
        .all(Number(view.handle.conversationId));
      const records = tasks.map((row) => JSON.parse(row.record));
      expect(new Set(records.map((task) => task.input.actionHash)).size).toBe(2);
      for (const task of records) {
        const binding = db
          .prepare<[string, string], { binding_json: string }>(
            'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
          )
          .get(view.handle.conversationId, `${view.handle.operationId}:${task.input.actionId}`)!;
        expect(
          JSON.parse(binding.binding_json).authority.revisions['closure.image-operation-action'],
        ).toBe(task.input.actionHash);
        const result = task.state.outcome.result,
          receipt = result.cli.receipts[0];
        expect(result.cli.usage.totalTokens).toBe(12);
        expect(receipt.native).toMatchObject({
          operationId: view.handle.operationId,
          conversationId: view.handle.conversationId,
          actionId: task.input.actionId,
          actionHash: task.input.actionHash,
          taskId: String(task.id),
          attemptId: result.attemptId,
        });
        expect(receipt.provider).toMatchObject({
          protocol: 'codex-cli',
          savedPath: expect.stringContaining('received.png'),
        });
      }
      expect(
        db
          .prepare<[], { count: number }>(
            "SELECT count(*) AS count FROM closure_pi_attempts WHERE status='denied'",
          )
          .get()!.count,
      ).toBe(0);
    } finally {
      db.close();
    }
  } finally {
    releaseFirst();
  }
}, 60000);
