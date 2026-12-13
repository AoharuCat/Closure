import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';
import Database from 'better-sqlite3';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { ConversationId } from '@earendil-works/pi-durable';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type {
  CliCapabilities,
  CliProtocol,
  CliTurnInput,
  ModelConfig,
  ModelRef,
  PiNativeUserContent,
  ResolvedModel,
} from '@closure/shared-contracts';
import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';

const fixture = vi.hoisted(() => ({
  decode: vi.fn(),
  resize: vi.fn(),
  normalPng: Buffer.alloc(0) as Buffer,
  config: { keys: [] } as ModelConfig,
}));
// Dedicated sign-in registration has its own lifecycle/owner integration tests.
vi.mock('../main/ipc/codexLoginIpc', () => ({ registerCodexLoginIpc: vi.fn() }));
vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
  safeStorage: { isEncryptionAvailable: () => false },
  nativeImage: { createFromBuffer: (bytes: Buffer) => fixture.decode(bytes) },
}));
vi.mock('../main/runtime/cliBridge/antigravityAdapter', () => ({
  installAntigravityCliAdapter: () => {},
}));
vi.mock('../main/runtime/cliBridge/claudeCode/adapter', () => ({
  installClaudeCodeCliAdapter: () => {},
}));
vi.mock('../main/logger', () => ({
  getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../main/ipc/toolExecution', () => ({
  handleToolExecute: () => {
    throw new Error('no image fixture effects');
  },
}));
vi.mock('../main/ipc/configIpc', () => ({
  readModelConfigFromDisk: () => fixture.config,
  encrypt: () => {
    throw new Error('no credentials');
  },
  decrypt: () => {
    throw new Error('no credentials');
  },
}));
vi.mock('../main/ipc/modelGatewayIpc', async (original) => {
  const actual = await original<typeof import('../main/ipc/modelGatewayIpc')>();
  return {
    ...actual,
    resolveModel: (ref: ModelRef, config: ModelConfig = fixture.config) => {
      if (config.keys.length === 0) throw new Error('each fixture declares only its exact target');
      return actual.resolveModel(ref, config);
    },
  };
});

import { registerAgentIpc } from '../main/ipc/agentIpc';
import { __getAgentImagePartsCoreForTest, resolveImageParts } from '../main/ipc/agentImageParts';
import { prepareOriginalVisionImage, prepareVisionImage } from '../main/research/visionAnalysis';
import { NATIVE_ORIGINAL_IMAGE_BYTES } from '../main/research/imagePayloadLimits';
import {
  closureDialogueOwnerId,
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../main/runtime/piDurable/dialogueHost';
import { openClosurePiDurableRuntime } from '../main/runtime/piDurable/factory';
import { makeFauxModels } from './piDurable/piDurableFixture';
import { createGatewayModels } from '../main/runtime/piDurable/modelsGateway';
import { PiGatewayServices } from '../main/runtime/piDurable/gatewayServices';
import { registerCliProviderAdapter } from '../main/runtime/cliBridge/providerRegistry';
import { rmBestEffort } from './rmBestEffort';

const crcTable = Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value >>> 0;
});
function crc(bytes: Buffer): number {
  let value = 0xffffffff;
  for (const byte of bytes) value = crcTable[(value ^ byte) & 255] ^ (value >>> 8);
  return (value ^ 0xffffffff) >>> 0;
}
function chunk(kind: string, bytes: Buffer): Buffer {
  const tag = Buffer.from(kind);
  const size = Buffer.alloc(4);
  const check = Buffer.alloc(4);
  size.writeUInt32BE(bytes.length);
  check.writeUInt32BE(crc(Buffer.concat([tag, bytes])));
  return Buffer.concat([size, tag, bytes, check]);
}
/** Valid pixel PNG, with an ancillary padding chunk to exercise exact encoded-byte bounds. */
function png(width: number, height: number, length?: number): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const raw = Buffer.alloc(height * (width * 3 + 1));
  for (let y = 0; y < height; y++)
    for (let x = 1; x <= width * 3; x++) raw[y * (width * 3 + 1) + x] = (x * 17 + y * 31) & 255;
  const parts = [
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw)),
  ];
  const tail = chunk('IEND', Buffer.alloc(0));
  if (length !== undefined) {
    const missing = length - Buffer.concat([...parts, tail]).length;
    if (missing < 12) throw new Error('fixture PNG target cannot hold padding');
    parts.push(chunk('npAD', Buffer.alloc(missing - 12, 37)));
  }
  return Buffer.concat([...parts, tail]);
}
/** Constrained decoder double: checks actual PNG chunks, CRCs and inflated pixel shape. No preparation is mocked. */
function decodePng(bytes: Buffer) {
  if (!bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])))
    throw new Error('invalid PNG signature');
  let offset = 8;
  let width = 0;
  let height = 0;
  const data: Buffer[] = [];
  let ended = false;
  while (offset < bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const kind = bytes.toString('ascii', offset + 4, offset + 8);
    const end = offset + 8 + length;
    if (end + 4 > bytes.length || crc(bytes.subarray(offset + 4, end)) !== bytes.readUInt32BE(end))
      throw new Error('invalid PNG chunk');
    if (kind === 'IHDR') {
      width = bytes.readUInt32BE(offset + 8);
      height = bytes.readUInt32BE(offset + 12);
    }
    if (kind === 'IDAT') data.push(bytes.subarray(offset + 8, end));
    if (kind === 'IEND') ended = true;
    offset = end + 4;
  }
  if (
    !ended ||
    !width ||
    !height ||
    inflateSync(Buffer.concat(data)).length !== height * (width * 3 + 1)
  )
    throw new Error('invalid PNG pixels');
  return {
    isEmpty: () => false,
    getSize: () => ({ width, height }),
    resize: fixture.resize,
    toPNG: () => bytes,
  };
}
const large = png(2477, 1128, 8_383_999);
const current = png(32, 32, 4609);
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const root = mkdtempSync(join(tmpdir(), 'native-original-pixels-'));
const hosts: ClosureDialogueHost[] = [];
const registrations: Array<() => void> = [];
beforeAll(() => {
  fixture.normalPng = png(1, 1);
  fixture.resize.mockReturnValue({ isEmpty: () => false, toPNG: () => fixture.normalPng });
  fixture.decode.mockImplementation(decodePng);
  registerAgentIpc(() => null);
  expect(__getAgentImagePartsCoreForTest()?.prepareOriginalImage).toBe(prepareOriginalVisionImage);
  expect(__getAgentImagePartsCoreForTest()?.prepareImage).toBe(prepareVisionImage);
});
afterEach(async () => {
  while (hosts.length) await hosts.pop()!.close();
  while (registrations.length) registrations.pop()!();
  fixture.resize.mockClear();
  fixture.config = { keys: [] };
  vi.restoreAllMocks();
});
afterAll(() => rmBestEffort(root));

function reference(projectPath: string, name: string, bytes: Buffer) {
  const relative = `images/${name}.png`;
  mkdirSync(join(projectPath, 'images'), { recursive: true });
  writeFileSync(join(projectPath, relative), bytes);
  return {
    type: 'image-reference' as const,
    path: relative,
    sha256: hash(bytes),
    expectedBytes: bytes.length,
  };
}
async function nativeCase(
  protocol: CliProtocol,
  kind: 'exact' | 'aggregate' | 'stale' | 'mime' | 'cancel' | 'late-source' = 'exact',
) {
  const projectPath = join(root, `${protocol}-${kind}`);
  mkdirSync(projectPath, { recursive: true });
  const historic = reference(projectPath, 'history', large);
  const present = reference(
    projectPath,
    'current',
    kind === 'aggregate' ? png(32, 32, current.length + 1) : current,
  );
  const controller = new AbortController();
  const physical = vi.fn(
    async (
      input: CliTurnInput,
      callbacks: Parameters<import('@closure/shared-contracts').CliProviderAdapter['runTurn']>[1],
    ) => {
      const images = input.messages.flatMap((message) =>
        Array.isArray(message.content)
          ? message.content.filter((part) => part.type === 'image').map((part) => part.image)
          : [],
      );
      expect(images.map((image) => hash(Buffer.from(image.b64Json, 'base64')))).toEqual([
        hash(large),
        hash(current),
      ]);
      expect(images.map((image) => image.mimeType)).toEqual(['image/png', 'image/png']);
      expect(fixture.resize).not.toHaveBeenCalled();
      if (kind === 'late-source' || kind === 'cancel')
        callbacks.onUsage({ totalTokens: 7 }, 'reported-before-media-release');
      if (kind === 'late-source')
        writeFileSync(join(projectPath, historic.path), 'changed after preparation');
      if (kind === 'cancel') controller.abort(new Error('explicit image cancellation'));
      await callbacks.onInputMediaAccess?.();
      callbacks.onVisibleRound('selected-model-response');
      return {
        text: 'received originals',
        usage: { totalTokens: 5 },
        usageComplete: protocol !== 'codex-cli',
      };
    },
  );
  registrations.push(
    registerCliProviderAdapter({
      protocol,
      capabilities: {
        text: true,
        closureTools: false,
        streaming: true,
        structuredOutput: false,
        vision: true,
        toolIsolation: 'verified',
        dynamicTools: 'unverified',
        roundLimit: 'provider',
        usage: 'turn',
        exactResume: false,
      },
      discover: async () => ({ protocol, status: 'catalog', checkedAt: 1, models: [] }),
      runTurn: physical,
    }),
  );
  const modelRef: ModelRef = { keyId: 'owned-native-vision', modelId: protocol };
  const hostOptions: Parameters<typeof openClosureDialogueHost>[0] = {
    projectPath,
    gateway: createGatewayModels({
      gatewayDispatch: async () => {
        throw new Error('no HTTP or relay');
      },
    }),
    resolveExternalModel: (ref) => {
      if (ref.keyId !== modelRef.keyId || ref.modelId !== modelRef.modelId)
        throw new Error('foreign model');
      return {
        ...ref,
        protocol,
        cliExecutable: 'controlled-no-process-carrier',
        vision: true,
      } as ResolvedModel;
    },
    runBudgetPlans: { resolve: (id) => (id === 'original' ? { ceilingTokens: 1000 } : undefined) },
  };
  const host = await openClosureDialogueHost(hostOptions);
  hosts.push(host);
  if (kind === 'stale') writeFileSync(join(projectPath, historic.path), 'stale before preparation');
  const userContent: PiNativeUserContent =
    kind === 'mime'
      ? [{ type: 'image', image: { b64Json: current.toString('base64'), mimeType: 'image/jpeg' } }]
      : [{ type: 'text', text: 'Use both original images.' }, present];
  const input: Parameters<typeof host.ports.runNativeOneShot>[0] = {
    projectPath,
    source: 'original-image-fixture',
    invocationKey: 'author-image-action',
    attempt: 1,
    modelRef,
    userContent,
    history: [{ role: 'user', content: [historic] }],
    abort: controller.signal,
    runPlan: { planId: 'original' },
  };
  const invocation = host.ports.runNativeOneShot(input);
  if (kind === 'exact') {
    const result = await invocation;
    expect(result).toMatchObject({ content: 'received originals', modelRef });
    expect(physical).toHaveBeenCalledOnce();
    if (protocol === 'codex-cli') {
      await host.close();
      writeFileSync(join(projectPath, historic.path), 'changed after the completed original');
      const cold = await openClosureDialogueHost(hostOptions);
      hosts.push(cold);
      expect(await cold.ports.runNativeOneShot(input)).toMatchObject({
        replayed: true,
        content: result.content,
        modelRef,
        nativeEntryId: result.nativeEntryId,
      });
      expect(physical).toHaveBeenCalledOnce();
    }
  } else {
    await expect(invocation).rejects.toThrow(
      kind === 'aggregate'
        ? 'byte-limit'
        : kind === 'mime'
          ? 'invalid-image-bytes'
          : kind === 'cancel'
            ? /aborted|cancel/
            : /source|identity/,
    );
    expect(physical).toHaveBeenCalledTimes(kind === 'cancel' || kind === 'late-source' ? 1 : 0);
  }
  const db = new Database(
    join(projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime/pi-durable.sqlite'),
    { readonly: true },
  );
  try {
    const attempts = db
      .prepare('SELECT status,outcome_json,usage_json FROM closure_pi_attempts')
      .all() as { status: string; outcome_json: string; usage_json: string | null }[];
    expect(attempts).toHaveLength(1);
    expect(JSON.parse(attempts[0].outcome_json).runBudget.ceilingTokens).toBe(1000);
    if (kind === 'exact' && protocol === 'codex-cli') {
      expect(attempts[0].status).toBe('unknown');
      expect(JSON.parse(attempts[0].usage_json ?? 'null')).toEqual({ totalTokens: 5 });
      expect(JSON.parse(attempts[0].outcome_json).runBudget).toMatchObject({ reservedTokens: 125 });
      expect(JSON.parse(attempts[0].outcome_json).runBudget.settledTokens).toBeUndefined();
    }
    if (kind !== 'exact') {
      expect(attempts[0].status).not.toBe('settled');
      const budget = JSON.parse(attempts[0].outcome_json).runBudget;
      expect(budget.reservedTokens).toBe(125);
      expect(budget.settledTokens).toBeUndefined();
      if (kind === 'late-source' || kind === 'cancel')
        expect(JSON.parse(attempts[0].usage_json ?? 'null')).toEqual({ totalTokens: 7 });
      else expect(attempts[0].usage_json).toBeNull();
    }
  } finally {
    db.close();
  }
}

async function committedToolImageCase(
  kind: 'exact' | 'corrupt' | 'mime' | 'aggregate' | 'unverified' | 'text-unverified' | 'unknown',
) {
  const projectPath = join(root, `committed-tool-${kind}`);
  mkdirSync(projectPath, { recursive: true });
  const dbPath = join(projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime/pi-durable.sqlite');
  const modelRef = { keyId: 'owned-tool-image', modelId: 'actual-selected-model' };
  const physical = vi.fn(async (input: CliTurnInput) => {
    if (kind !== 'text-unverified') {
      const historical = input.messages.find(
        (message) => message.role === 'tool' && message.toolCallId === 'committed-image-call',
      );
      expect(historical).toMatchObject({
        role: 'tool',
        content: 'committed tool text',
        isError: true,
        metadata: { witness: 'owned-tool-image' },
        parts: [
          { type: 'text', text: 'committed tool text' },
          { type: 'image', data: current.toString('base64'), mimeType: 'image/png' },
        ],
      });
    }
    return { text: 'qualified answer', usage: { totalTokens: 5 }, usageComplete: true };
  });
  const unverified = kind === 'unverified' || kind === 'text-unverified' || kind === 'unknown';
  registrations.push(
    registerCliProviderAdapter({
      protocol: 'claude-code-cli',
      capabilities: {
        text: true,
        closureTools: false,
        streaming: true,
        structuredOutput: false,
        vision: kind !== 'unknown',
        nativeImageInput: unverified ? 'unverified' : 'supported',
        toolIsolation: 'verified',
        dynamicTools: 'unverified',
        roundLimit: 'provider',
        usage: 'turn',
        exactResume: false,
      },
      discover: async () => ({
        protocol: 'claude-code-cli',
        status: 'catalog',
        checkedAt: 1,
        models: [],
      }),
      runTurn: physical,
    }),
  );
  const options = (): Parameters<typeof openClosureDialogueHost>[0] => ({
    projectPath,
    gateway: createGatewayModels({
      gatewayDispatch: async () => {
        throw new Error('No HTTP or vision relay');
      },
    }),
    resolveExternalModel: (ref) =>
      ({
        ...ref,
        protocol: 'claude-code-cli',
        cliExecutable: 'no-process-tool-history-fixture',
        ...(kind === 'unknown' ? {} : { vision: true }),
      }) as ResolvedModel,
    runBudgetPlans: { resolve: (id) => (id === 'original' ? { ceilingTokens: 100 } : undefined) },
  });
  let originalRecord: string | undefined, toolEntryId: number | undefined;
  if (kind !== 'text-unverified') {
    const seedHost = await openClosureDialogueHost(options());
    hosts.push(seedHost);
    // Factual history only: normal main append and native Session.commit, not
    // SQL authority/attempt insertion or an executable tool replay.
    await seedHost.ports.recordExternalTurn({
      projectPath,
      sessionId: 'tool-history-session',
      role: 'assistant',
      content: '',
      modelRef,
      toolCalls: [{ id: 'committed-image-call', name: 'read_image', arguments: '{}' }],
    });
    await seedHost.close();
    const read = new Database(dbPath, { readonly: true });
    let conversationId: number;
    try {
      const rows = read
        .prepare(
          "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND map_kind='session' AND business_id=?",
        )
        .all(projectPath, 'tool-history-session') as { conversation_id: string }[];
      expect(rows).toHaveLength(1);
      conversationId = Number(rows[0].conversation_id);
      expect(Number.isSafeInteger(conversationId) && conversationId > 0).toBe(true);
    } finally {
      read.close();
    }
    const models = makeFauxModels().models;
    const runtime = await openClosurePiDurableRuntime({
      dbPath,
      projectPath,
      ownerId: closureDialogueOwnerId(projectPath),
      actor: 'desktop-main',
      models,
    });
    try {
      const conversation = await runtime.harness.conversation(
        conversationId as ConversationId,
        BACKGROUND_CONTEXT,
      );
      if (conversation === undefined)
        throw new Error('fixture-committed-tool-image-conversation-missing');
      const pixels = Buffer.from(current);
      if (kind === 'corrupt') pixels[pixels.length - 1] ^= 1;
      const committed = await conversation.commit(
        (tx) =>
          tx.appendEntry(conversation.id, {
            kind: 'pi.tool-result',
            model: [
              {
                role: 'toolResult',
                toolCallId: 'committed-image-call',
                toolName: 'read_image',
                isError: true,
                details: { witness: 'owned-tool-image' },
                timestamp: Date.now(),
                content: [
                  { type: 'text', text: 'committed tool text' },
                  {
                    type: 'image',
                    data: pixels.toString('base64'),
                    mimeType: kind === 'mime' ? 'image/jpeg' : 'image/png',
                  },
                ],
              },
            ],
          }),
        BACKGROUND_CONTEXT,
      );
      toolEntryId = Number(committed.id);
    } finally {
      await runtime.close();
    }
    const before = new Database(dbPath, { readonly: true });
    try {
      originalRecord = (
        before.prepare('SELECT record FROM entries WHERE id=?').get(toolEntryId) as {
          record: string;
        }
      ).record;
    } finally {
      before.close();
    }
  }
  const host = await openClosureDialogueHost(options());
  hosts.push(host);
  const effects = vi.fn(async () => {
    throw new Error('Committed tools must not replay');
  });
  const outcome = await host.ports.runNativeTurn(
    {
      projectPath,
      sessionId: 'tool-history-session',
      requestId: `tool-image-author-${kind}`,
      userContent:
        kind === 'aggregate'
          ? [
              { type: 'text', text: 'inspect committed facts' },
              {
                type: 'image',
                image: {
                  b64Json: png(32, 32, NATIVE_ORIGINAL_IMAGE_BYTES - current.length + 1).toString(
                    'base64',
                  ),
                  mimeType: 'image/png',
                },
              },
            ]
          : 'inspect committed facts',
      modelRef,
      tools: [],
      permissionMode: 'readonly',
      externalMode: 'text-only',
      maxRounds: 2,
      runPlan: { planId: 'original' },
      abort: new AbortController().signal,
      onEvent: () => undefined,
    },
    effects,
  );
  if (kind === 'exact' || kind === 'text-unverified') {
    expect(outcome, JSON.stringify(outcome)).toMatchObject({ status: 'completed' });
    expect(physical).toHaveBeenCalledOnce();
  } else {
    const reason =
      kind === 'unverified' || kind === 'unknown'
        ? 'cli-native-original-image-input-unverified'
        : kind === 'aggregate'
          ? 'native image: original-byte-limit-exceeded'
          : 'native image: invalid-image-bytes';
    expect(outcome, JSON.stringify(outcome)).toEqual({ status: 'error', error: reason });
    expect(physical).not.toHaveBeenCalled();
  }
  expect(effects).not.toHaveBeenCalled();
  expect(fixture.resize).not.toHaveBeenCalled();
  const read = new Database(dbPath, { readonly: true });
  try {
    if (toolEntryId !== undefined)
      expect(
        (
          read.prepare('SELECT record FROM entries WHERE id=?').get(toolEntryId) as {
            record: string;
          }
        ).record,
      ).toBe(originalRecord);
    const rows = read
      .prepare('SELECT status,usage_json,outcome_json FROM closure_pi_attempts')
      .all() as { status: string; usage_json: string | null; outcome_json: string }[];
    expect(rows).toHaveLength(1);
    const budget = JSON.parse(rows[0].outcome_json).runBudget;
    expect(budget).toMatchObject({ ceilingTokens: 100, reservedTokens: 12 });
    if (kind !== 'exact' && kind !== 'text-unverified') {
      expect(rows[0].status).toBe('unknown');
      expect(rows[0].usage_json).toBeNull();
      expect(budget.settledTokens).toBeUndefined();
    } else {
      expect(rows[0].status).toBe('settled');
      expect(JSON.parse(rows[0].usage_json!)).toMatchObject({ totalTokens: 5 });
    }
  } finally {
    read.close();
  }
}

describe('production original-image preparation before the native CLI carrier', () => {
  it.each([
    'declared',
    'declared-unverified',
    'declared-unsupported',
    'unknown-current',
    'unknown-history',
    'frozen-role',
    'false-role',
  ] as const)(
    'uses the main declaration or exact frozen role without granting a transport (%s)',
    async (kind) => {
      const projectPath = join(root, `declared-${kind}`);
      mkdirSync(projectPath, { recursive: true });
      const ref = { keyId: 'declared-cli', modelId: 'unknown-owned-custom-model' };
      fixture.config = {
        keys: [
          {
            id: ref.keyId,
            name: 'Owned',
            protocol: 'claude-code-cli',
            cliExecutable: 'no-process-declaration-fixture',
            models: [
              {
                id: ref.modelId,
                alias: 'Custom',
                capability: 'text',
                enabled: true,
                ...(kind.startsWith('declared')
                  ? { defaults: { vision: true } }
                  : kind === 'false-role'
                    ? { defaults: { vision: false } }
                    : {}),
              },
            ],
          },
        ],
        ...(['frozen-role', 'false-role'].includes(kind) ? { visionModel: ref } : {}),
      };
      const caps: CliCapabilities = {
        text: true,
        closureTools: false,
        streaming: true,
        structuredOutput: true,
        vision: false,
        nativeImageInput: 'unverified',
        toolIsolation: 'verified',
        dynamicTools: 'unverified',
        roundLimit: 'provider',
        usage: 'turn',
        exactResume: false,
      };
      // An independent controlled transport result, not a grant from modelVision.
      const transport: CliCapabilities['nativeImageInput'] =
        kind === 'declared-unverified'
          ? 'unverified'
          : kind === 'declared-unsupported'
            ? 'unsupported'
            : 'supported';
      const qualify = vi.fn<
        NonNullable<import('@closure/shared-contracts').CliProviderAdapter['qualifyTurn']>
      >(async (input) => ({
        ...caps,
        vision: kind === 'declared-unsupported' ? false : input.modelVision === true,
        nativeImageInput:
          input.modelVision === true
            ? transport
            : input.modelVision === false
              ? 'unsupported'
              : 'unverified',
      }));
      const flags = vi.spyOn(PiGatewayServices.prototype, 'nativePreparationFlags');
      const physical = vi.fn(async (input: CliTurnInput) => {
        for (const image of input.messages.flatMap((message) =>
          Array.isArray(message.content)
            ? message.content.filter((part) => part.type === 'image')
            : [],
        )) {
          expect(Buffer.from(image.image.b64Json, 'base64').equals(current)).toBe(true);
          expect(image.image.mimeType).toBe('image/png');
        }
        return { text: 'owned original answer', usage: { totalTokens: 5 }, usageComplete: true };
      });
      registrations.push(
        registerCliProviderAdapter({
          protocol: 'claude-code-cli',
          capabilities: caps,
          qualifyTurn: qualify,
          discover: async () => {
            throw new Error('No discovery');
          },
          runTurn: physical,
        }),
      );
      const host = await openClosureDialogueHost({
        projectPath,
        runBudgetPlans: { resolve: () => ({ ceilingTokens: 1000 }) },
      });
      hosts.push(host);
      const content: PiNativeUserContent = [
        { type: 'image', image: { b64Json: current.toString('base64'), mimeType: 'image/png' } },
      ];
      if (kind === 'frozen-role' || kind === 'false-role') {
        expect(
          await host.ports.runNativeTurn(
            {
              projectPath,
              sessionId: 'role-parent',
              requestId: 'original',
              userContent: 'original text',
              modelRef: ref,
              tools: [],
              permissionMode: 'readonly',
              runPlan: { planId: 'original' },
              abort: new AbortController().signal,
              onEvent: () => undefined,
            },
            async () => {
              throw new Error('No effects');
            },
          ),
        ).toMatchObject({ status: 'completed' });
        const pending = host.ports.runNativeVisionOneShot!({
          projectPath,
          source: 'vision-analysis',
          invocationKey: kind,
          attempt: 1,
          userContent: content,
          origin: { sessionId: 'role-parent', originalRequestId: 'original' },
        });
        if (kind === 'frozen-role') {
          expect(await pending).toMatchObject({ content: 'owned original answer' });
          expect(physical).toHaveBeenCalledTimes(2);
        } else {
          await expect(pending).rejects.toThrow('cli-native-original-image-capability-conflict');
          expect(physical).toHaveBeenCalledOnce();
        }
      } else {
        const pending = host.ports.runNativeOneShot({
          projectPath,
          source: 'declaration-fixture',
          invocationKey: kind,
          attempt: 1,
          modelRef: ref,
          userContent: kind === 'unknown-history' ? 'plain current text' : content,
          ...(kind === 'unknown-history' ? { history: [{ role: 'user' as const, content }] } : {}),
          runPlan: { planId: 'original' },
        });
        if (kind === 'declared') {
          expect(await pending).toMatchObject({ content: 'owned original answer' });
          expect(physical).toHaveBeenCalledOnce();
        } else {
          await expect(pending).rejects.toThrow(
            kind === 'declared-unsupported'
              ? 'cli-native-original-image-capability-conflict'
              : 'cli-native-original-image-input-unverified',
          );
          expect(physical).not.toHaveBeenCalled();
          if (kind.startsWith('declared')) {
            expect(qualify.mock.calls[0][0].modelVision).toBe(true);
            expect(flags).not.toHaveBeenCalled();
          }
        }
      }
      const db = new Database(
        join(projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime/pi-durable.sqlite'),
        { readonly: true },
      );
      try {
        const rows = db
          .prepare('SELECT status,outcome_json,usage_json FROM closure_pi_attempts ORDER BY rowid')
          .all() as { status: string; outcome_json: string; usage_json: string | null }[];
        expect(rows).toHaveLength(kind.endsWith('role') ? 2 : 1);
        const last = rows.at(-1)!;
        const hold = JSON.parse(last.outcome_json).runBudget;
        expect(hold).toMatchObject({ ceilingTokens: 1000, reservedTokens: 125 });
        if (
          kind.startsWith('unknown') ||
          kind === 'false-role' ||
          kind === 'declared-unverified' ||
          kind === 'declared-unsupported'
        ) {
          expect(last.status).toBe('unknown');
          expect(last.usage_json).toBeNull();
          expect(hold).not.toHaveProperty('settledTokens');
        } else expect(last.status).toBe('settled');
      } finally {
        db.close();
      }
      expect(fixture.resize).not.toHaveBeenCalled();
    },
  );
  it('rechecks the same main declaration after awaited external qualification, before admission or original release', async () => {
    const projectPath = join(root, 'declaration-await-revoked');
    mkdirSync(projectPath, { recursive: true });
    const ref = { keyId: 'await-declaration', modelId: 'unknown-owned-await-model' };
    fixture.config = {
      keys: [
        {
          id: ref.keyId,
          name: 'Owned',
          protocol: 'claude-code-cli',
          cliExecutable: 'no-process-await-fixture',
          models: [
            {
              id: ref.modelId,
              alias: 'Owned',
              capability: 'text',
              enabled: true,
              defaults: { vision: true },
            },
          ],
        },
      ],
    };
    const capabilities: CliCapabilities = {
      text: true,
      closureTools: false,
      streaming: true,
      structuredOutput: true,
      vision: true,
      nativeImageInput: 'supported',
      toolIsolation: 'verified',
      dynamicTools: 'unverified',
      roundLimit: 'provider',
      usage: 'turn',
      exactResume: false,
    };
    const qualify = vi.fn<
      NonNullable<import('@closure/shared-contracts').CliProviderAdapter['qualifyTurn']>
    >(async (input) => {
      expect(input.modelVision).toBe(true);
      return capabilities;
    });
    const physical = vi.fn(async () => {
      throw new Error('Revoked image declaration must not release a physical request');
    });
    registrations.push(
      registerCliProviderAdapter({
        protocol: 'claude-code-cli',
        capabilities,
        qualifyTurn: qualify,
        discover: async () => {
          throw new Error('No discovery');
        },
        runTurn: physical,
      }),
    );
    let revoked = false;
    const host = await openClosureDialogueHost({
      projectPath,
      runBudgetPlans: { resolve: () => ({ ceilingTokens: 1000 }) },
      qualifyExternalTurn: async () => {
        if (qualify.mock.calls.length && !revoked) {
          await Promise.resolve();
          fixture.config.keys[0].models[0].defaults = { vision: false };
          revoked = true;
        }
      },
    });
    hosts.push(host);
    await expect(
      host.ports.runNativeOneShot({
        projectPath,
        source: 'await-declaration',
        invocationKey: 'original',
        attempt: 1,
        modelRef: ref,
        userContent: [
          { type: 'image', image: { b64Json: current.toString('base64'), mimeType: 'image/png' } },
        ],
        runPlan: { planId: 'original' },
      }),
    ).rejects.toThrow('cli-native-model-vision-declaration-changed');
    expect(revoked).toBe(true);
    expect(qualify).toHaveBeenCalledOnce();
    expect(physical).not.toHaveBeenCalled();
    const db = new Database(
      join(projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime/pi-durable.sqlite'),
      { readonly: true },
    );
    try {
      expect(db.prepare('SELECT * FROM closure_pi_attempts').all()).toEqual([]);
    } finally {
      db.close();
    }
    expect(fixture.resize).not.toHaveBeenCalled();
  });
  it.each([
    'exact',
    'corrupt',
    'mime',
    'aggregate',
    'unverified',
    'text-unverified',
    'unknown',
  ] as const)(
    'validates committed tool-result originals and selected media readiness (%s)',
    (kind) => committedToolImageCase(kind),
  );
  it.each(['antigravity-cli', 'claude-code-cli'] as const)(
    'keeps distinct current/history %s originals exactly at the aggregate 8MiB bound',
    async (protocol) => {
      expect(large.length + current.length).toBe(NATIVE_ORIGINAL_IMAGE_BYTES);
      await nativeCase(protocol);
    },
  );
  it('keeps the retired Codex registration closed before media or provider access', async () => {
    await expect(nativeCase('codex-cli')).rejects.toThrow('codex-cli-retired-manual-reselect');
  });
  it.each(['aggregate', 'stale', 'mime', 'cancel', 'late-source'] as const)(
    'refuses %s without releasing invalid original bytes or effects',
    (kind) => nativeCase('claude-code-cli', kind),
  );
  it('validates data/base64/format/local decoding without transforming bytes', () => {
    const prepared = prepareOriginalVisionImage(large.toString('base64'), 'image/png');
    expect(prepared.ok).toBe(true);
    if (prepared.ok) {
      expect(prepared.buffer.equals(large)).toBe(true);
      expect(prepared.mimeType).toBe('image/png');
    }
    for (const [base64, mime] of [
      [current.toString('base64') + '!', 'image/png'],
      [Buffer.from('not an image').toString('base64'), 'image/png'],
      [current.toString('base64'), 'image/jpeg'],
      [png(2477, 1128, NATIVE_ORIGINAL_IMAGE_BYTES + 1).toString('base64'), 'image/png'],
    ]) {
      expect(prepareOriginalVisionImage(base64, mime).ok).toBe(false);
    }
    const corrupt = Buffer.from(current);
    corrupt[corrupt.length - 1] ^= 1;
    expect(prepareOriginalVisionImage(corrupt.toString('base64'), 'image/png').ok).toBe(false);
    expect(fixture.resize).not.toHaveBeenCalled();
  });
  it('keeps existing HTTP vision preparation on the old normalizer', async () => {
    const prepared = prepareVisionImage(large.toString('base64'), 'image/png');
    expect(prepared).toMatchObject({ ok: true, buffer: fixture.normalPng, mimeType: 'image/png' });
    expect(fixture.resize).toHaveBeenCalledOnce();
    const image = {
      type: 'image',
      image: { b64Json: large.toString('base64'), mimeType: 'image/png' },
    };
    const http = {
      keyId: 'http',
      modelId: 'vision',
      protocol: 'openai-compatible',
      vision: true,
    } as ResolvedModel;
    const result = await resolveImageParts([{ role: 'user', content: [image] }], http, {
      preparation: {
        projectPath: root,
        directVision: false,
        supportsImagePreparation: true,
        assertCurrent: async () => {},
        witness: {
          kind: 'model-preparation',
          projectPath: root,
          conversationId: 'finite',
          taskId: 'finite',
          phase: 'generation',
          ordinal: 1,
          attemptId: '00000000-0000-4000-8000-000000000001',
        },
      },
    });
    expect(result).toEqual([
      {
        role: 'user',
        content: [
          {
            type: 'image',
            image: { b64Json: fixture.normalPng.toString('base64'), mimeType: 'image/png' },
          },
        ],
      },
    ]);
    expect(fixture.resize).toHaveBeenCalledTimes(2);
  });
});
