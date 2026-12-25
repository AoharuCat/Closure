import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { inflateSync } from 'node:zlib';
import {
  cliObservedBudgetSchema,
  type CliObservedBudget,
  type ResolvedModel,
} from '@closure/shared-contracts';
import {
  parseRpcMessage,
  type CodexRpcConnection,
  type RpcId,
  type RpcMessage,
} from '@closure/model-protocols/codex-cli';
import {
  qualifyCodexImageProtocol,
  runCodexImageOperation,
  type CodexImageOperationRequest,
  type NativeCliImageIdentity,
} from '../../../../../packages/model-protocols/src/codexCli/imageOperation';
import {
  executeCodexImageOperation,
  readCodexImageArtifact,
  type CodexImageActionInput,
  type CodexImageDependencies,
} from '../main/runtime/cliBridge/codex/imageOperation';

import {
  getDesktopCodexDedicatedLogin,
  getDesktopCodexManagedAuth,
} from '../main/runtime/cliBridge/codexManagedAuthDesktop';
vi.mock('@closure/storage-engine/db', () => ({ closeDb: () => undefined }));

let root = process.env.IMAGE_CLI_TEST_ROOT ?? '';
const SYNTHETIC_IMAGE_CLI_SCHEMA = {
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
};
const identity: NativeCliImageIdentity = {
  operationId: 'image-operation',
  actionId: 'native-action',
  actionHash: 'a'.repeat(64),
  conversationId: '12',
  taskId: '34',
  attemptId: 'native-attempt',
};
const model = { id: 'selected-model', model: 'selected-model' };
const target = {
  keyId: 'selected-connection',
  modelId: model.id,
  protocol: 'codex-cli',
  cliConfigRef: 'C:/synthetic-owned/image-auth.json',
} as ResolvedModel;
const budget = (): CliObservedBudget => ({
  mode: 'cli-observed',
  deadlineMs: Date.now() + 10_000,
  maxVisibleRounds: 3,
  reservationTokens: 100,
  softTokenLimit: 100,
});
let png: Buffer, schema: unknown;

/** Controlled decoder boundary: fully inflate the original retained 1x1 PNG fixture. */
function decode(bytes: Uint8Array) {
  const buffer = Buffer.from(bytes);
  if (buffer.toString('ascii', 12, 16) !== 'IHDR') throw new Error('fixture decoder rejected PNG');
  const width = buffer.readUInt32BE(16),
    height = buffer.readUInt32BE(20);
  const channels = new Map([
    [0, 1],
    [2, 3],
    [4, 2],
    [6, 4],
  ]).get(buffer[25]);
  const parts: Buffer[] = [];
  let ended = false;
  for (let offset = 8; offset + 12 <= buffer.length; ) {
    const length = buffer.readUInt32BE(offset),
      kind = buffer.toString('ascii', offset + 4, offset + 8);
    if (offset + 12 + length > buffer.length) throw new Error('truncated PNG');
    if (kind === 'IDAT') parts.push(buffer.subarray(offset + 8, offset + 8 + length));
    if (kind === 'IEND') ended = true;
    offset += 12 + length;
  }
  if (
    !ended ||
    !channels ||
    buffer[24] !== 8 ||
    inflateSync(Buffer.concat(parts)).length !== (width * channels + 1) * height
  )
    throw new Error('invalid decoded PNG');
  return { mimeType: 'image/png' as const, width, height };
}

class FixtureRpc implements CodexRpcConnection {
  readonly calls: { method: string; params: Record<string, unknown> }[] = [];
  readonly replies: RpcId[] = [];
  readonly listeners = new Set<(frame: RpcMessage) => void>();
  readonly closes = new Set<(error: Error) => void>();
  onTurn: (rpc: FixtureRpc) => void = (rpc) => rpc.finish();
  featureEnabled = true;
  beforeFeatures?: () => void;
  cwd = root;
  closeError = false;
  onClosing?: () => void;
  closed = false;
  emit(method: string, params: unknown) {
    // The production NDJSON frame parser executes at the external CLI boundary.
    const frame = parseRpcMessage(JSON.stringify({ method, params }));
    for (const listener of this.listeners) listener(frame);
  }
  item(itemId: string, savedPath: string | null, extra: Record<string, unknown> = {}) {
    this.emit('item/completed', {
      threadId: 'thread',
      turnId: 'turn',
      item: {
        type: 'imageGeneration',
        id: itemId,
        status: 'completed',
        result: '',
        savedPath,
        ...extra,
      },
    });
  }
  usage(totalTokens = 12) {
    this.emit('thread/tokenUsage/updated', {
      threadId: 'thread',
      turnId: 'turn',
      tokenUsage: {
        total: { inputTokens: 7, outputTokens: 5, totalTokens },
      },
    });
  }
  finish(status = 'completed') {
    this.emit('turn/completed', { threadId: 'thread', turn: { id: 'turn', status } });
  }
  async request(method: string, params: Record<string, unknown>): Promise<unknown> {
    this.calls.push({ method, params });
    if (method === 'account/read') return { account: { type: 'chatgpt' } };
    if (method === 'model/list')
      return { data: [{ ...model, displayName: model.id }], nextCursor: null };
    if (method === 'modelProvider/capabilities/read') return { imageGeneration: true };
    if (method === 'experimentalFeature/list') {
      this.beforeFeatures?.();
      return {
        data: [
          { name: 'image_generation', enabled: this.featureEnabled },
          { name: 'shell_tool', enabled: false },
          { name: 'code_mode_host', enabled: true },
        ],
        nextCursor: null,
      };
    }
    if (method === 'thread/start')
      return {
        thread: { id: 'thread', ephemeral: true },
        model: model.model,
        modelProvider: 'openai',
        approvalPolicy: 'never',
        sandbox: { type: 'readOnly', networkAccess: false },
        cwd: this.cwd,
      };
    if (method === 'turn/start') {
      this.emit('turn/started', { threadId: 'thread', turn: { id: 'turn' } });
      this.onTurn(this);
      return { turn: { id: 'turn' } };
    }
    if (method === 'turn/interrupt') return {};
    throw new Error('unexpected fixture RPC: ' + method);
  }
  async notify() {
    /* No notification is needed by an already qualified connection. */
  }
  async reply(id: RpcId) {
    this.replies.push(id);
  }
  subscribe(listener: (frame: RpcMessage) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  onClose(listener: (error: Error) => void) {
    this.closes.add(listener);
    return () => this.closes.delete(listener);
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    this.onClosing?.();
    if (this.closeError) throw new Error('owned close failed');
  }
}

async function setup(name: string) {
  const directory = path.join(root, name),
    cwd = path.join(directory, 'work');
  await mkdir(path.join(directory, 'protocol-schema', 'v2'), { recursive: true });
  await mkdir(cwd);
  await writeFile(
    path.join(directory, 'protocol-schema', 'v2', 'ItemCompletedNotification.json'),
    JSON.stringify(schema),
  );
  const artifact = path.join(cwd, 'actual-artifact.png');
  await writeFile(artifact, png);
  const rpc = new FixtureRpc();
  rpc.cwd = cwd;
  const assertCurrent = vi.fn(async () => undefined);
  const input: CodexImageActionInput = {
    target,
    identity,
    prompt: 'a fixture image',
    requestedCount: 1,
    budget: budget(),
    signal: new AbortController().signal,
    assertCurrent,
    decodeImage: decode,
  };
  const deps: CodexImageDependencies = {
    resolveCommand: () => ({ command: 'fixture', executable: 'fixture', prefix: [] }),
    version: async () => 'fixture-boundary',
    createProfile: async () => ({
      root: directory,
      home: directory,
      cwd,
      env: {},
      cleanup: async () => undefined,
    }),
    openProfile: (async () => rpc) as unknown as CodexImageDependencies['openProfile'],
  };
  return { directory, artifact, rpc, input, deps, assertCurrent };
}

beforeAll(async () => {
  if (!root || !path.isAbsolute(root)) {
    root = await mkdtemp(path.join(os.tmpdir(), 'closure-cli-image-op-'));
  } else {
    await mkdir(root, { recursive: true });
  }
  png = await readFile(new URL('./fixtures/image-studio-import.png', import.meta.url));
  schema = process.env.IMAGE_CLI_SCHEMA
    ? JSON.parse(await readFile(process.env.IMAGE_CLI_SCHEMA, 'utf8'))
    : structuredClone(SYNTHETIC_IMAGE_CLI_SCHEMA);
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('native CLI image-only receipt', () => {
  it('requires an explicit image authentication source before any command or profile lookup', async () => {
    const f = await setup('no-selected-auth');
    const resolveCommand = vi.fn<NonNullable<CodexImageDependencies['resolveCommand']>>(
      f.deps.resolveCommand,
    );
    await expect(
      executeCodexImageOperation(
        { ...f.input, target: { ...target, cliConfigRef: undefined } },
        { ...f.deps, resolveCommand },
      ),
    ).rejects.toThrow('codex-image-auth-reference-required');
    expect(resolveCommand).not.toHaveBeenCalled();
  });
  it('retains all actual files and equal-byte sample identities through the real Main carrier', async () => {
    const f = await setup('success');
    const createProfile = vi.fn<NonNullable<CodexImageDependencies['createProfile']>>(
      f.deps.createProfile,
    );
    f.rpc.onTurn = (rpc) => {
      rpc.item('first', f.artifact);
      rpc.item('second', f.artifact);
      rpc.usage();
      rpc.usage();
      rpc.finish();
    };
    const result = await executeCodexImageOperation(f.input, { ...f.deps, createProfile });
    expect(createProfile.mock.calls[0]?.[3]).toEqual({
      managedAuth: getDesktopCodexManagedAuth,
      dedicatedAuth: getDesktopCodexDedicatedLogin,
    });
    expect(createProfile.mock.calls[0]?.[1]).toBe(target.cliConfigRef);
    expect(result.state).toBe('completed');
    expect(result.images).toHaveLength(2);
    expect(result.images.map((image) => image.provider.itemId)).toEqual(['first', 'second']);
    expect(result.images[0].native).toEqual(identity);
    expect(result.images[1].bytes).toEqual(new Uint8Array(png));
    expect(result.images[0].sha256).toBe(result.images[1].sha256);
    expect(result.usage?.totalTokens).toBe(12);
    expect(result.usageComplete).toBe(true);
    expect(f.rpc.closed).toBe(true);
    expect(f.rpc.calls.filter((call) => call.method === 'turn/start')).toHaveLength(1);
    expect(f.rpc.calls.find((call) => call.method === 'thread/start')!.params).toMatchObject({
      dynamicTools: [],
      sandbox: 'read-only',
      config: { 'features.image_generation': true },
    });
  });
  it('does not turn a text-only terminal into image success', async () => {
    const f = await setup('empty');
    expect(await executeCodexImageOperation(f.input, f.deps)).toMatchObject({
      state: 'unknown',
      images: [],
      error: 'codex-image-no-artifact',
    });
  });
  it('requires a fetched artifact rather than interpreting the result string as pixels', async () => {
    const f = await setup('no-path');
    f.rpc.onTurn = (rpc) => {
      rpc.item('inline-unqualified', null, { result: png.toString('base64') });
      rpc.finish();
    };
    expect(await executeCodexImageOperation(f.input, f.deps)).toMatchObject({
      state: 'unknown',
      images: [],
      error: 'codex-image-artifact-unavailable',
    });
  });
  it('preserves received bytes and partial actual usage on cancellation without a resend', async () => {
    const f = await setup('cancel'),
      controller = new AbortController();
    f.rpc.onTurn = (rpc) => {
      rpc.item('received', f.artifact);
      rpc.usage();
      controller.abort();
    };
    const result = await executeCodexImageOperation(
      { ...f.input, signal: controller.signal },
      f.deps,
    );
    expect(result).toMatchObject({
      state: 'unknown',
      usageComplete: false,
      usage: { totalTokens: 12 },
    });
    expect(result.images[0].bytes).toEqual(new Uint8Array(png));
    expect(f.rpc.calls.filter((call) => call.method === 'turn/start')).toHaveLength(1);
  });
  it('refuses a foreign provider task before reading its artifact', async () => {
    const f = await setup('foreign'),
      decoder = vi.fn(decode);
    f.rpc.onTurn = (rpc) =>
      rpc.emit('item/completed', {
        threadId: 'foreign',
        turnId: 'turn',
        item: {
          type: 'imageGeneration',
          id: 'foreign-item',
          status: 'completed',
          result: '',
          savedPath: f.artifact,
        },
      });
    expect(
      await executeCodexImageOperation({ ...f.input, decodeImage: decoder }, f.deps),
    ).toMatchObject({
      state: 'unknown',
      images: [],
      error: 'codex-image-event-identity-mismatch',
    });
    expect(decoder).not.toHaveBeenCalled();
  });
  it('refuses an artifact outside this invocation even if it contains a valid image', async () => {
    const f = await setup('outside'),
      outside = path.join(root, 'foreign.png');
    await writeFile(outside, png);
    f.rpc.onTurn = (rpc) => {
      rpc.item('bad-path', outside);
      rpc.finish();
    };
    expect(await executeCodexImageOperation(f.input, f.deps)).toMatchObject({
      state: 'unknown',
      images: [],
      error: 'codex-image-artifact-outside-root',
    });
  });
  it('refuses a linked artifact directory without reading its foreign pixels', async () => {
    const f = await setup('link'),
      foreign = path.join(root, 'foreign-directory');
    await mkdir(foreign);
    await writeFile(path.join(foreign, 'image.png'), png);
    const linked = path.join(f.directory, 'linked');
    await symlink(foreign, linked, 'junction');
    await expect(
      readCodexImageArtifact(f.directory, path.join(linked, 'image.png'), decode),
    ).rejects.toThrow('codex-image-artifact-outside-root');
  });
  it('rejects corrupted pixels and mismatched decoded content', async () => {
    const f = await setup('corrupt');
    await writeFile(f.artifact, png.subarray(0, 24));
    await expect(readCodexImageArtifact(f.directory, f.artifact, decode)).rejects.toThrow();
    await writeFile(f.artifact, png);
    await expect(
      readCodexImageArtifact(f.directory, f.artifact, () => ({
        mimeType: 'image/jpeg',
        width: 1,
        height: 1,
      })),
    ).rejects.toThrow('codex-image-content-invalid');
  });
  it('rechecks the original action after thread preparation immediately before model I/O', async () => {
    const f = await setup('stale');
    let revoked = false;
    f.rpc.beforeFeatures = () => {
      revoked = true;
    };
    await expect(
      executeCodexImageOperation(
        {
          ...f.input,
          assertCurrent: async () => {
            if (revoked) throw new Error('original image action hash changed');
          },
        },
        f.deps,
      ),
    ).rejects.toThrow('original image action hash changed');
    expect(f.rpc.calls.some((call) => call.method === 'turn/start')).toBe(false);
  });
  it('does not admit an HTTP null budget as a CLI allowance', async () => {
    const f = await setup('budget-null'),
      create = vi.fn(f.deps.createProfile!);
    await expect(
      executeCodexImageOperation(
        { ...f.input, budget: null as unknown as CliObservedBudget },
        { ...f.deps, createProfile: create },
      ),
    ).rejects.toThrow();
    expect(create).not.toHaveBeenCalled();
  });
  it('retains observed overrun instead of clipping it to the reservation', async () => {
    const f = await setup('overrun');
    f.rpc.onTurn = (rpc) => {
      rpc.usage(120);
      rpc.item('image', f.artifact);
      rpc.finish();
    };
    expect(await executeCodexImageOperation(f.input, f.deps)).toMatchObject({
      state: 'completed',
      usageComplete: true,
      usage: { totalTokens: 120 },
    });
  });
  it('delivers an actual image after an expired observed deadline', async () => {
    const f = await setup('expired'),
      create = vi.fn(f.deps.createProfile!);
    f.rpc.onTurn = (rpc) => {
      rpc.item('image', f.artifact);
      rpc.finish();
    };
    expect(
      await executeCodexImageOperation(
        { ...f.input, budget: { ...budget(), deadlineMs: Date.now() - 1, maxVisibleRounds: 1 } },
        { ...f.deps, createProfile: create },
      ),
    ).toMatchObject({ state: 'completed' });
    expect(create).toHaveBeenCalledOnce();
  });
  it('keeps partial receipts when a sibling artifact fails', async () => {
    const f = await setup('partial');
    f.rpc.onTurn = (rpc) => {
      rpc.item('missing', null);
      rpc.item('good', f.artifact);
      rpc.finish();
    };
    const result = await executeCodexImageOperation(f.input, f.deps);
    expect(result.state).toBe('unknown');
    expect(result.images.map((image) => image.provider.itemId)).toEqual(['good']);
  });
  it('refuses other native effects while retaining images already received', async () => {
    for (const type of ['commandExecution', 'unknownFutureNativeEffect']) {
      const f = await setup(type);
      f.rpc.onTurn = (rpc) => {
        rpc.item('good', f.artifact);
        rpc.emit('item/started', {
          threadId: 'thread',
          turnId: 'turn',
          item: { type, id: 'effect' },
        });
      };
      const result = await executeCodexImageOperation(f.input, f.deps);
      expect(result).toMatchObject({ state: 'unknown', error: 'codex-image-effect-outside-face' });
      expect(result.images).toHaveLength(1);
    }
  });
  it('refuses an unqualified image feature face before sending the prompt', async () => {
    const f = await setup('feature');
    f.rpc.featureEnabled = false;
    await expect(executeCodexImageOperation(f.input, f.deps)).rejects.toThrow(
      'codex-image-feature-face-unqualified',
    );
    expect(f.rpc.calls.some((call) => call.method === 'turn/start')).toBe(false);
  });
  it('retains physical receipts when owned process cleanup fails', async () => {
    const f = await setup('cleanup');
    f.rpc.closeError = true;
    f.rpc.onTurn = (rpc) => {
      rpc.item('good', f.artifact);
      rpc.finish();
    };
    const result = await executeCodexImageOperation(f.input, f.deps);
    expect(result).toMatchObject({
      state: 'unknown',
      usageComplete: false,
      error: 'codex-image-owned-close-failed',
    });
    expect(result.images).toHaveLength(1);
  });
  it('keeps final actual usage delivered while the owned transport drains', async () => {
    const f = await setup('drain-usage');
    f.rpc.onTurn = (rpc) => {
      rpc.item('good', f.artifact);
      rpc.finish();
    };
    f.rpc.onClosing = () => f.rpc.usage(17);
    const result = await executeCodexImageOperation(f.input, f.deps);
    expect(result).toMatchObject({
      state: 'completed',
      usageComplete: true,
      usage: { totalTokens: 17 },
    });
    expect(result.images[0].provider.savedPath).toBe(f.artifact);
  });
  it('keeps a late bound artifact in the original unknown result during close', async () => {
    const f = await setup('drain-image');
    f.rpc.onTurn = (rpc) => {
      rpc.item('good', f.artifact);
      rpc.finish();
    };
    f.rpc.onClosing = () => f.rpc.item('late', f.artifact);
    const result = await executeCodexImageOperation(f.input, f.deps);
    expect(result).toMatchObject({ state: 'unknown', error: 'codex-image-item-after-terminal' });
    expect(result.images.map((image) => image.provider.itemId)).toEqual(['good', 'late']);
  });
  it('rejects unsupported requested batches before any protocol call', async () => {
    const rpc = new FixtureRpc();
    const request = {
      identity,
      prompt: 'fixture',
      requestedCount: 2,
      model,
      modelProvider: 'openai',
      cwd: root,
      budget: budget(),
      signal: new AbortController().signal,
    } as unknown as CodexImageOperationRequest;
    await expect(
      runCodexImageOperation(rpc, request, {
        assertCurrent: async () => undefined,
        qualifyThread: async () => undefined,
        samePath: () => true,
        readArtifact: async () => ({ bytes: png, ...decode(png) }),
      }),
    ).rejects.toThrow('codex-image-request-unsupported');
    expect(rpc.calls).toHaveLength(0);
  });
  it('uses the actual installed schema and rejects a missing artifact field', () => {
    expect(() => qualifyCodexImageProtocol(schema)).not.toThrow();
    const changed = structuredClone(schema) as {
      definitions: { ThreadItem: { oneOf: { properties: Record<string, unknown> }[] } };
    };
    const branch = changed.definitions.ThreadItem.oneOf.find(
      (item) => 'savedPath' in item.properties,
    )!;
    delete branch.properties.savedPath;
    expect(() => qualifyCodexImageProtocol(changed)).toThrow();
    expect(() => cliObservedBudgetSchema.parse(budget())).not.toThrow();
  });
});
