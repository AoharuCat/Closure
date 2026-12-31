import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResolvedModel } from '@closure/shared-contracts';
import { rmBestEffort } from './rmBestEffort';

const mocks = vi.hoisted(() => ({
  rawGenerate: vi.fn(),
  logger: { warn: vi.fn(), error: vi.fn() },
}));
vi.mock('@closure/model-protocols', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@closure/model-protocols')>()),
  generateText: mocks.rawGenerate,
}));
vi.mock('@closure/shell-core/logger', () => ({ getLogger: () => mocks.logger }));

import {
  __clearImageRelayCacheForTest,
  installAgentImagePartsCore,
  resolveImageParts,
} from '../main/ipc/agentImageParts';
import type { AgentImagePartsCore } from '../main/ipc/agentImageParts';
import type { NativePreparationContext } from '@closure/pi-runtime-host/runtime/piDurable/nativePreparationWitness';

const projectPath = mkdtempSync(join(tmpdir(), 'native-preparation-images-'));
const bytes = Buffer.from('exact-private-image');
const imageHash = createHash('sha256').update(bytes).digest('hex');
const model: ResolvedModel = {
  keyId: 'main',
  modelId: 'text',
  protocol: 'openai-compatible',
  baseUrl: 'https://unused.invalid',
  apiKey: 'fixture-only',
  capability: 'text',
  vision: false,
};
const inline = {
  type: 'image',
  image: { b64Json: bytes.toString('base64'), mimeType: 'image/png' },
};
const message = (part = inline) => [{ role: 'user', content: [part] }];
const witness = {
  kind: 'model-preparation' as const,
  projectPath,
  conversationId: '17',
  taskId: '22',
  phase: 'generation' as const,
  ordinal: 3,
  attemptId: '242cdbf8-460c-4c78-9330-d79a10b5c8cf',
};
const assertCurrent = vi.fn(async () => undefined);
const preparation = (): NativePreparationContext => ({
  projectPath,
  witness,
  assertCurrent,
  directVision: false,
  supportsImagePreparation: true,
});
const relay = vi.fn<NonNullable<AgentImagePartsCore['nativeRelay']>>(async () => ({
  model: 'frozen-vision',
  text: 'exact relay',
}));
const readConfig = vi.fn(() => {
  throw new Error('preparation must not reselect current vision');
});

function pointer() {
  mkdirSync(join(projectPath, 'images'), { recursive: true });
  writeFileSync(join(projectPath, 'images', 'source.png'), bytes);
  return {
    type: 'image',
    image: {
      path: 'images/source.png',
      b64hash: imageHash,
      expectedBytes: bytes.length,
      projectPath,
      nativeParentBusinessId: 'content-locator-only',
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  __clearImageRelayCacheForTest();
  installAgentImagePartsCore({
    prepareImage: (b64) => ({
      ok: true,
      buffer: Buffer.from(b64, 'base64'),
      mimeType: 'image/png',
    }),
    readModelConfig: readConfig,
    resolveModelRef: () => {
      throw new Error('preparation must not select a model');
    },
    nativeRelay: relay,
  });
  relay.mockResolvedValue({ model: 'frozen-vision', text: 'exact relay' });
  assertCurrent.mockResolvedValue(undefined);
});
afterAll(() => rmBestEffort(projectPath));

describe('native admitted image preparation', () => {
  it('refuses image relay in a generic native frame without exact preparation attribution', async () => {
    await expect(
      resolveImageParts(message(), model, {
        preparation: { ...preparation(), supportsImagePreparation: false },
      }),
    ).rejects.toThrow('exact-preparation-unsupported');
    expect(relay).not.toHaveBeenCalled();
    expect(mocks.rawGenerate).not.toHaveBeenCalled();
  });
  it.each(['inline', 'file'] as const)(
    'relays exact %s bytes using the original task and actual host UUID',
    async (mode) => {
      const parts = mode === 'inline' ? message() : message(pointer() as never);
      expect(
        await resolveImageParts(parts, model, {
          preparation: preparation(),
          signal: new AbortController().signal,
        }),
      ).toEqual([{ role: 'user', content: [{ type: 'text', text: '[图片转述] exact relay' }] }]);
      expect(relay).toHaveBeenCalledOnce();
      expect(relay.mock.calls[0][0]).toMatchObject({
        projectPath,
        witness,
        imageHash,
        targetRef: { keyId: 'main', modelId: 'text' },
        request: { messages: [{ role: 'user', content: [expect.any(Object), inline] }] },
      });
      expect(readConfig).not.toHaveBeenCalled();
      expect(mocks.rawGenerate).not.toHaveBeenCalled();
      expect(assertCurrent).toHaveBeenCalled();
    },
  );

  it('does not let a native image locator replace the admitted preparation identity', async () => {
    await expect(resolveImageParts(message(pointer() as never), model)).rejects.toThrow(
      'preparation-context-missing',
    );
    expect(relay).not.toHaveBeenCalled();
    expect(mocks.rawGenerate).not.toHaveBeenCalled();
  });

  it('refuses stale file bytes and a foreign image project before a relay', async () => {
    const part = pointer();
    writeFileSync(join(projectPath, 'images', 'source.png'), 'changed');
    await expect(
      resolveImageParts(message(part as never), model, { preparation: preparation() }),
    ).rejects.toThrow('source-identity-mismatch');
    part.image.projectPath = join(projectPath, 'foreign');
    await expect(
      resolveImageParts(message(part as never), model, { preparation: preparation() }),
    ).rejects.toThrow('source-project-mismatch');
    expect(relay).not.toHaveBeenCalled();
  });

  it('does not reuse a global transcription to evade a second original request', async () => {
    await resolveImageParts(message(), model, { preparation: preparation() });
    const later = {
      ...preparation(),
      witness: { ...witness, taskId: '24', attemptId: '46074661-109c-4c55-bcfb-5d6aff5a7b6a' },
    };
    await resolveImageParts(message(), model, { preparation: later });
    expect(relay).toHaveBeenCalledTimes(2);
    expect(relay.mock.calls[1][0].witness.taskId).toBe('24');
  });

  it('refuses cancellation after async relay instead of returning late prepared text', async () => {
    const controller = new AbortController();
    relay.mockImplementationOnce(async () => {
      controller.abort(new Error('stopped'));
      return { model: 'frozen-vision', text: 'late' };
    });
    await expect(
      resolveImageParts(message(), model, {
        preparation: preparation(),
        signal: controller.signal,
      }),
    ).rejects.toThrow('aborted');
    expect(mocks.rawGenerate).not.toHaveBeenCalled();
  });

  it('propagates exact source/cancellation qualification refusal after a relay await', async () => {
    relay.mockImplementationOnce(async () => {
      assertCurrent.mockRejectedValue(new Error('own-attempt-drift'));
      return { model: 'frozen-vision', text: 'late' };
    });
    await expect(
      resolveImageParts(message(), model, { preparation: preparation() }),
    ).rejects.toThrow('own-attempt-drift');
    expect(mocks.rawGenerate).not.toHaveBeenCalled();
  });

  it('keeps direct native vision images usable without a paid relay', async () => {
    expect(
      await resolveImageParts(
        message(),
        { ...model, vision: true },
        { preparation: preparation() },
      ),
    ).toEqual(message());
    expect(relay).not.toHaveBeenCalled();
    expect(assertCurrent).toHaveBeenCalled();
  });

  it('uses the admitted dedicated vision grant for a custom model without catalog vision metadata', async () => {
    const { vision: _declaration, ...unknown } = model;
    expect(
      await resolveImageParts(message(), unknown, {
        preparation: {
          ...preparation(),
          directVision: true,
          directVisionModel: { keyId: model.keyId, modelId: model.modelId },
        },
      }),
    ).toEqual(message());
    expect(relay).not.toHaveBeenCalled();
    expect(assertCurrent).toHaveBeenCalled();
  });

  it('refuses a different target for the admitted dedicated vision role', async () => {
    await expect(
      resolveImageParts(message(), model, {
        preparation: {
          ...preparation(),
          directVision: true,
          directVisionModel: { keyId: 'foreign', modelId: model.modelId },
        },
      }),
    ).rejects.toThrow('vision-target-assignment-mismatch');
    expect(relay).not.toHaveBeenCalled();
  });

  it('an arbitrary nonnative pointer cannot mint paid parentless image permission', async () => {
    installAgentImagePartsCore({
      prepareImage: (b64) => ({
        ok: true,
        buffer: Buffer.from(b64, 'base64'),
        mimeType: 'image/png',
      }),
      readModelConfig: () => ({
        keys: [],
        visionModel: { keyId: 'configured', modelId: 'vision' },
      }),
      resolveModelRef: () => ({ ...model, keyId: 'configured', modelId: 'vision', vision: true }),
      nativeRelay: relay,
    });
    mocks.rawGenerate.mockResolvedValue({ model: 'vision', text: 'unadmitted raw result' });
    const part = pointer();
    delete (part.image as Partial<typeof part.image>).nativeParentBusinessId;
    const result = await resolveImageParts(message(part as never), model);
    expect(JSON.stringify(result)).toContain('图片未识别');
    expect(relay).not.toHaveBeenCalled();
    expect(mocks.rawGenerate).not.toHaveBeenCalled();
  });
});
