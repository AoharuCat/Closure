import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ModelConfig,
  ModelRef,
  PiNativeToolImageSet,
  ResolvedModel,
} from '@closure/shared-contracts';
import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import { setGenerationUsageSink } from '@closure/model-protocols';

const settings = vi.hoisted(() => ({ config: { keys: [] } as ModelConfig }));
vi.mock('electron', () => ({
  nativeImage: {
    createFromBuffer: () => ({ isEmpty: () => false, getSize: () => ({ width: 1, height: 1 }) }),
  },
  ipcMain: { handle: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => false },
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@closure/shell-core/config/modelConfigReaders')>()),
  readModelConfigFromDisk: () => settings.config,
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveModel: (ref: ModelRef): ResolvedModel => ({
    ...ref,
    protocol: 'openai-compatible',
    baseUrl: 'https://offline.invalid/v1',
    apiKey: 'synthetic-never-sent',
    capability: 'text',
    vision: ref.modelId !== 'text-only',
  }),
  handleGenerateText: () => {
    throw new Error('uninjected model request');
  },
  handleGenerateTextStream: () => {
    throw new Error('uninjected model request');
  },
}));
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import { captureToolImages, qualifyToolImageReferences } from '../main/ipc/toolImageReferences';
import { allowPath } from '@closure/shell-core/core/pathGuard';
import {
  installAgentImagePartsCore,
  __setAgentImagePartsCoreForTest,
  __getAgentImagePartsCoreForTest,
} from '../main/ipc/agentImageParts';
import { prepareVisionImage, prepareOriginalVisionImage } from '@closure/media-research/research/visionAnalysis';
import { pruneMediaDirBestEffort } from '@closure/media-research/research/renderCapture';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../main/runtime/piDurable/dialogueHost';
import {
  createGatewayModels,
  type GatewayDispatchCall,
} from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { generatePiTextAttempt } from '@closure/pi-runtime-host/runtime/piDurable/piTextCarrier';
import { readNativeToolImageDeliveryForProject } from '../main/runtime/piDurable/dialogueHostRegistry';
import { oneShotResultToTextResponse } from '@closure/pi-runtime-host/runtime/piDurable/nativeOneShotRouting';
import { rmBestEffort } from './rmBestEffort';

const root = mkdtempSync(join(tmpdir(), 'first-party-tool-images-'));
const hosts: ClosureDialogueHost[] = [];
const originalCore = __getAgentImagePartsCoreForTest();
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=',
  'base64',
);
const frames = [png, Buffer.concat([png, Buffer.from('second-frame')])];
const tool = {
  id: 'observe_pixels',
  description: 'Capture offline synthetic page/video pixels',
  parametersJson: { type: 'object', properties: {} },
};
const ref = (modelId: string) => ({ keyId: 'offline', modelId });
const resolved = (modelId: string): ResolvedModel => ({
  ...ref(modelId),
  protocol: 'openai-compatible',
  baseUrl: 'https://offline.invalid/v1',
  apiKey: 'synthetic-never-sent',
  capability: 'text',
  vision: modelId !== 'text-only',
});
beforeEach(() => {
  setGenerationUsageSink(undefined);
  settings.config = {
    keys: [
      {
        id: 'offline',
        name: 'Synthetic',
        protocol: 'openai-compatible',
        baseUrl: 'https://offline.invalid/v1',
        apiKey: 'synthetic-never-sent',
        models: ['capable', 'text-only', 'vision'].map((id) => ({
          id,
          alias: id,
          capability: 'text' as const,
          enabled: true,
          defaults: { vision: id !== 'text-only' },
        })),
      },
    ],
    visionModel: ref('vision'),
  };
});
afterEach(async () => {
  while (hosts.length) await hosts.pop()!.close();
  __setAgentImagePartsCoreForTest(originalCore);
  setGenerationUsageSink(undefined);
});
afterAll(() => rmBestEffort(root));

async function fixture(
  name: string,
  modelId = 'capable',
  beforeConsume?: (images: PiNativeToolImageSet) => void,
) {
  const projectPath = join(root, name);
  allowPath(projectPath);
  const wires: Record<string, unknown>[] = [],
    native: GatewayDispatchCall[] = [];
  const controller = new AbortController();
  let images: PiNativeToolImageSet | undefined;
  let captureOnly: Awaited<ReturnType<typeof readNativeToolImageDeliveryForProject>>;
  const fetch: typeof globalThis.fetch = async (_url, init) => {
    controller.signal.throwIfAborted();
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    wires.push(body);
    const isRelay = body.model === 'vision';
    const hasTool = (body.messages as { role: string }[]).some(
      (message) => message.role === 'tool',
    );
    const calls =
      !isRelay && !hasTool
        ? [{ id: 'observe-call', type: 'function', function: { name: tool.id, arguments: '{}' } }]
        : undefined;
    return new Response(
      JSON.stringify({
        id: `response-${wires.length}`,
        model: body.model,
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: calls ? '' : isRelay ? 'Two observed frames' : 'Grounded answer',
              ...(calls ? { tool_calls: calls } : {}),
            },
            finish_reason: calls ? 'tool_calls' : 'stop',
          },
        ],
        usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
      }),
      { headers: { 'content-type': 'application/json' } },
    );
  };
  const open = async () => {
    const gateway = createGatewayModels({
      gatewayDispatch: async (call) => {
        native.push(call);
        if (images && call.native.context.messages.some((message) => message.role === 'toolResult'))
          beforeConsume?.(images);
        return generatePiTextAttempt(resolved(call.payload.ref.modelId), call.payload.request, {
          fetch,
          signal: call.signal,
          responseMode: 'json',
          native: call.native,
        });
      },
    });
    for (const id of ['capable', 'text-only', 'vision'])
      gateway.setModelHardLimits('offline', id, {
        contextWindow: 10_000,
        maxOutputTokens: 128,
        provenance: 'offline-test',
        version: 1,
      });
    const host = await openClosureDialogueHost({
      projectPath,
      gateway,
      resolveExternalModel: (target) => resolved(target.modelId),
      runBudgetPlans: { resolve: () => ({ ceilingTokens: 100_000 }) },
    });
    hosts.push(host);
    installAgentImagePartsCore({
      prepareImage: prepareVisionImage,
      prepareOriginalImage: prepareOriginalVisionImage,
      resolveModelRef: (target) => resolved(target.modelId),
      readModelConfig: () => settings.config,
      nativeRelay: async (input) =>
        oneShotResultToTextResponse(
          await host.ports.runNativePreparationOneShot!({
            projectPath,
            source: 'vision-relay',
            invocationKey: `${input.witness.taskId}:${input.imageHash}`,
            attempt: 1,
            witness: input.witness,
            userContent: input.request.messages[0].content as never,
            abort: input.signal,
          }),
        ),
    });
    return host;
  };
  const host = await open();
  const run = (owner = host, requestId = 'original') =>
    owner.ports.runNativeTurn(
      {
        projectPath,
        sessionId: 'page',
        requestId,
        userContent: 'Read the observed page',
        modelRef: ref(modelId),
        permissionMode: 'suggest',
        tools: [tool],
        runPlan: { planId: 'synthetic' },
        abort: controller.signal,
        onEvent: () => {},
      },
      async (call) => {
        images = captureToolImages(
          {
            projectDir: projectPath,
            sessionId: 'page',
            abort: controller.signal,
            nativeTurnReference: {
              sessionId: 'page',
              originalRequestId: requestId,
              toolOccurrence: {
                kind: 'live-tool',
                sourceMessageId: call.sourceMessageId,
                callId: call.callId,
                callIndex: call.callIndex,
                toolName: call.toolName,
              },
            },
          },
          frames.map((bytes) => ({ bytes, mimeType: 'image/png' })),
        );
        captureOnly = await readNativeToolImageDeliveryForProject({ projectPath, images });
        return { output: 'Observed two frames, in order', modelImages: images };
      },
    );
  return {
    host,
    run,
    open,
    wires,
    native,
    projectPath,
    controller,
    get captureOnly() {
      return captureOnly;
    },
    get images() {
      return images!;
    },
  };
}
function imageUrls(body: Record<string, unknown>): string[] {
  return (body.messages as { content: unknown }[]).flatMap((message) =>
    Array.isArray(message.content)
      ? message.content.flatMap((part: { type: string; image_url?: { url: string } }) =>
          part.type === 'image_url' ? [part.image_url!.url] : [],
        )
      : [],
  );
}

describe('first-party pixel producer → committed native tool → actual HTTP request', () => {
  it('keeps exact ordered pixels, call/parent identity and one real author input', async () => {
    const f = await fixture('direct');
    expect(await f.run()).toMatchObject({ status: 'completed' });
    expect(f.wires).toHaveLength(2);
    expect(imageUrls(f.wires[1])).toEqual(
      frames.map((bytes) => `data:image/png;base64,${bytes.toString('base64')}`),
    );
    // The existing OpenAI codec uses an attachment user role in this same
    // request. Native still has exactly one real author input and a tool result.
    const wireUsers = (f.wires[1].messages as { role: string; content: unknown }[]).filter(
      (message) => message.role === 'user',
    );
    expect(wireUsers).toHaveLength(2);
    expect(wireUsers[1].content).toEqual([
      { type: 'text', text: 'Attached image(s) from tool result:' },
      ...frames.map((bytes) => ({
        type: 'image_url',
        image_url: { url: `data:image/png;base64,${bytes.toString('base64')}` },
      })),
    ]);
    const next = f.native[1].native.context.messages;
    expect(next.filter((message) => message.role === 'user')).toHaveLength(1);
    const result = next.find((message) => message.role === 'toolResult');
    expect(result).toMatchObject({ toolCallId: 'observe-call', toolName: tool.id, isError: false });
    if (result?.role !== 'toolResult') throw new Error('missing committed tool result');
    expect(
      result.content.filter((part) => part.type === 'image').map((part) => JSON.parse(part.data)),
    ).toEqual(
      f.images.references.map((reference) => ({
        version: 1,
        reference,
        projectPath: f.projectPath,
        parentBusinessId: 'page',
        toolOrigin: {
          originalRequestId: f.images.originalRequestId,
          toolOccurrence: f.images.toolOccurrence,
        },
      })),
    );
    expect(JSON.stringify(f.wires[1])).not.toContain(
      'application/x.closure-native-image-reference',
    );
    expect(f.captureOnly).toBeUndefined();
    const receipt = await readNativeToolImageDeliveryForProject({
      projectPath: f.projectPath,
      images: f.images,
    });
    expect(receipt).toMatchObject({
      kind: 'native-tool-image-delivery',
      status: 'response-completed',
      images: f.images,
      modelRef: ref('capable'),
      protocol: 'openai-compatible',
    });
    expect(receipt!.attemptId).toBeTruthy();
    expect(
      await readNativeToolImageDeliveryForProject({
        projectPath: f.projectPath,
        images: { ...f.images, toolOccurrence: { ...f.images.toolOccurrence, callId: 'foreign' } },
      }),
    ).toBeUndefined();
    expect(
      await readNativeToolImageDeliveryForProject({
        projectPath: f.projectPath,
        images: { ...f.images, references: [...f.images.references].reverse() },
      }),
    ).toBeUndefined();
  });

  it('uses the existing parent-bound vision relay for a nonvision HTTP target', async () => {
    const f = await fixture('relay', 'text-only');
    expect(await f.run()).toMatchObject({ status: 'completed' });
    const relay = f.wires.filter((body) => body.model === 'vision');
    expect(relay).toHaveLength(2);
    expect(relay.flatMap(imageUrls)).toEqual(
      frames.map((bytes) => `data:image/png;base64,${bytes.toString('base64')}`),
    );
    expect(imageUrls(f.wires.at(-1)!)).toEqual([]);
    expect(JSON.stringify(f.wires.at(-1))).toContain('[图片转述] Two observed frames');
    expect(
      await readNativeToolImageDeliveryForProject({ projectPath: f.projectPath, images: f.images }),
    ).toBeUndefined();
    const db = new Database(
      join(f.projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime/pi-durable.sqlite'),
      { readonly: true },
    );
    try {
      const children = db
        .prepare("SELECT parent_business_id FROM closure_pi_session_map WHERE map_kind='oneshot'")
        .all();
      expect(children).toHaveLength(2);
      expect(
        children.every(
          (row) => (row as { parent_business_id: string }).parent_business_id === 'page',
        ),
      ).toBe(true);
    } finally {
      db.close();
    }
  });

  it('reopens committed tool references after transient screenshot cleanup without replaying the producer', async () => {
    const f = await fixture('cold');
    await f.run();
    const paths = f.images.references.map((reference) => join(f.projectPath, reference.path));
    pruneMediaDirBestEffort(join(f.projectPath, WORKSPACE_DIRECTORY_NAME, 'research-media'));
    await f.host.close();
    hosts.splice(hosts.indexOf(f.host), 1);
    expect(
      await readNativeToolImageDeliveryForProject({ projectPath: f.projectPath, images: f.images }),
    ).toMatchObject({ status: 'response-completed', images: f.images });
    const reopened = await f.open();
    expect(await f.run(reopened, 'follow-up')).toMatchObject({ status: 'completed' });
    expect(f.wires).toHaveLength(3);
    expect(imageUrls(f.wires[2])).toEqual(
      frames.map((bytes) => `data:image/png;base64,${bytes.toString('base64')}`),
    );
    expect(paths.map((file) => readFileSync(file))).toEqual(frames);
  });

  it('refuses changed committed source bytes before the next physical request', async () => {
    let changed = false;
    const f = await fixture('changed', 'capable', (images) => {
      if (!changed) {
        changed = true;
        writeFileSync(join(f.projectPath, images.references[0].path), Buffer.from('changed'));
      }
    });
    expect(await f.run()).not.toMatchObject({ status: 'completed' });
    expect(f.wires).toHaveLength(1);
    expect(
      await readNativeToolImageDeliveryForProject({ projectPath: f.projectPath, images: f.images }),
    ).toBeUndefined();
  });

  it('honors Stop during image preparation without releasing another provider request', async () => {
    const f = await fixture('stop', 'capable', () => f.controller.abort());
    expect(await f.run()).not.toMatchObject({ status: 'completed' });
    expect(f.wires).toHaveLength(1);
    expect(
      await readNativeToolImageDeliveryForProject({ projectPath: f.projectPath, images: f.images }),
    ).toBeUndefined();
  });

  it('does not let a captured reference migrate to another call or arbitrary project file', async () => {
    const f = await fixture('scope');
    await f.run();
    expect(() =>
      qualifyToolImageReferences(
        f.projectPath,
        { ...f.images, toolOccurrence: { ...f.images.toolOccurrence, callId: 'foreign' } },
        f.images,
      ),
    ).toThrow('producer occurrence mismatch');
    expect(() =>
      qualifyToolImageReferences(f.projectPath, f.images, {
        ...f.images,
        references: [{ ...f.images.references[0], path: 'project.yaml' }],
      }),
    ).toThrow('outside producer directory');
  });
});
