import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelRef, ResolvedModel } from '@closure/shared-contracts';
import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import { rmBestEffort } from '../rmBestEffort';

const config = vi.hoisted(() => ({
  vision: { keyId: 'scripted', modelId: 'vision-original' } as ModelRef | undefined,
  modelVision: { 'main-text': false, 'vision-original': true } as Record<
    string,
    boolean | undefined
  >,
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [], visionModel: config.vision }),
}));
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveModel: (ref: ModelRef): ResolvedModel => ({
      ...ref,
      protocol: 'openai-compatible',
      baseUrl: 'https://unused.invalid',
      apiKey: 'fixture-only',
      capability: 'text',
      vision: config.modelVision[ref.modelId],
    }),
    handleGenerateText: () => {
      throw new Error('unexpected physical network');
    },
    handleGenerateTextStream: () => {
      throw new Error('unexpected physical network');
    },
  })),
);
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ warn: vi.fn(), error: vi.fn(), info: vi.fn() }),
}));

import {
  installAgentImagePartsCore,
  resolveImageParts,
  __clearImageRelayCacheForTest,
} from '../../main/ipc/agentImageParts';
import { openClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';
import type { ClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import type { GatewayDispatchCall } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { oneShotResultToTextResponse } from '@closure/pi-runtime-host/runtime/piDurable/nativeOneShotRouting';

const root = mkdtempSync(join(tmpdir(), 'native-preparation-relay-host-'));
const hosts: ClosureDialogueHost[] = [];
const mainRef = { keyId: 'scripted', modelId: 'main-text' };
const visionRef = { keyId: 'scripted', modelId: 'vision-original' };
const imageBytes = Buffer.from('exact-native-image');
const sha = createHash('sha256').update(imageBytes).digest('hex');
const usage = { promptTokens: 3, completionTokens: 4, totalTokens: 7 };
beforeEach(() => {
  config.vision = visionRef;
  config.modelVision = { 'main-text': false, 'vision-original': true };
  __clearImageRelayCacheForTest();
});
afterEach(async () => {
  while (hosts.length) await hosts.pop()!.close();
});
afterAll(() => rmBestEffort(root));

async function fixture(name: string, ceiling = 310, beforeRelay?: () => void) {
  const projectPath = join(root, name);
  const physical: GatewayDispatchCall[] = [];
  const observed: Array<{ mainBefore: unknown; mainAfter: unknown; child: unknown }> = [];
  const gateway = createGatewayModels({
    gatewayDispatch: async (call) => {
      let preparedCall = call;
      {
        expect(call.native.preparation).toBeDefined();
        const messages = await resolveImageParts(
          call.payload.request.messages,
          {
            ...call.payload.ref,
            protocol: 'openai-compatible',
            baseUrl: 'https://unused.invalid',
            apiKey: 'fixture-only',
            capability: 'text',
            vision: config.modelVision[call.payload.ref.modelId],
          },
          {
            signal: call.signal,
            preparation: call.native.preparation,
            onSourceCheck: (check) => call.native.imageSourceChecks?.add(check),
          },
        );
        await call.native.preparation!.assertCurrent();
        for (const check of call.native.imageSourceChecks ?? []) check();
        preparedCall = {
          ...call,
          payload: {
            ...call.payload,
            request: { ...call.payload.request, messages: messages as never },
          },
        };
        expect(call.native.preparation!.directVision).toBe(
          call.payload.ref.modelId === 'vision-original',
        );
      }
      physical.push(preparedCall);
      return {
        model: call.payload.ref.modelId,
        text: call.payload.ref.modelId.startsWith('vision') ? 'prepared image' : 'main answer',
        usage,
      };
    },
  });
  gateway.setModelHardLimits('scripted', 'main-text', {
    contextWindow: 100,
    maxOutputTokens: 100,
    provenance: 'scripted-main-bound',
    version: 1,
  });
  gateway.setModelHardLimits('scripted', 'vision-original', {
    contextWindow: 60,
    maxOutputTokens: 50,
    provenance: 'scripted-vision-bound',
    version: 1,
  });
  const host = await openClosureDialogueHost({
    projectPath,
    gateway,
    runBudgetPlans: { resolve: () => ({ ceilingTokens: ceiling }) },
  });
  hosts.push(host);
  const read = <T>(query: string, params: unknown[] = []): T => {
    const db = new Database(
      join(projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime/pi-durable.sqlite'),
      { readonly: true },
    );
    try {
      return db.prepare(query).get(...params) as T;
    } finally {
      db.close();
    }
  };
  installAgentImagePartsCore({
    prepareImage: (b64) => ({
      ok: true,
      buffer: Buffer.from(b64, 'base64'),
      mimeType: 'image/png',
    }),
    readModelConfig: () => {
      throw new Error('async selection forbidden');
    },
    resolveModelRef: () => {
      throw new Error('async selection forbidden');
    },
    nativeRelay: async (input) => {
      const mainBefore = read('SELECT * FROM closure_pi_attempts WHERE attempt_id = ?', [
        input.witness.attemptId,
      ]);
      beforeRelay?.();
      const result = await host.ports.runNativePreparationOneShot!({
        projectPath,
        witness: input.witness,
        source: 'vision-relay',
        invocationKey: `${input.witness.conversationId}:${input.witness.taskId}:image:${input.imageHash}`,
        attempt: 1,
        userContent: input.request.messages[0].content as never,
        abort: input.signal,
      });
      const mainAfter = read('SELECT * FROM closure_pi_attempts WHERE attempt_id = ?', [
        input.witness.attemptId,
      ]);
      const child = read(
        'SELECT * FROM closure_pi_attempts WHERE attempt_id != ? ORDER BY rowid DESC',
        [input.witness.attemptId],
      );
      observed.push({ mainBefore, mainAfter, child });
      return oneShotResultToTextResponse(result);
    },
  });
  return { host, projectPath, physical, observed };
}

describe('actual native main image preparation relay', () => {
  it.each([
    {
      name: 'unknown-main',
      modelId: 'main-text',
      vision: undefined,
      error: 'model-vision-unverified',
    },
    {
      name: 'nonvision-role',
      modelId: 'vision-original',
      vision: false,
      error: 'declared-nonvision-target',
    },
  ])(
    'refuses $name before any physical image request',
    async ({ name, modelId, vision, error }) => {
      config.modelVision[modelId] = vision;
      const f = await fixture(name);
      await expect(
        f.host.ports.runNativeOneShot({
          projectPath: f.projectPath,
          source: 'normal-image',
          invocationKey: name,
          attempt: 1,
          modelRef: mainRef,
          userContent: [
            {
              type: 'image',
              image: { b64Json: imageBytes.toString('base64'), mimeType: 'image/png' },
            },
          ],
          runPlan: { planId: 'finite' },
        }),
      ).rejects.toThrow(error);
      expect(f.physical).toHaveLength(0);
      expect(f.observed).toHaveLength(0);
    },
  );

  it.each(['inline', 'file'] as const)(
    'preserves the main hold and separately admits configured vision for %s input',
    async (mode) => {
      const f = await fixture(mode);
      mkdirSync(join(f.projectPath, 'images'), { recursive: true });
      writeFileSync(join(f.projectPath, 'images/source.png'), imageBytes);
      const image =
        mode === 'inline'
          ? {
              type: 'image' as const,
              image: { b64Json: imageBytes.toString('base64'), mimeType: 'image/png' },
            }
          : {
              type: 'image-reference' as const,
              path: 'images/source.png',
              sha256: sha,
              expectedBytes: imageBytes.length,
            };
      const result = await f.host.ports.runNativeOneShot({
        projectPath: f.projectPath,
        source: 'normal-image',
        invocationKey: mode,
        attempt: 1,
        modelRef: mainRef,
        userContent: [image],
        runPlan: { planId: 'finite' },
        abort: new AbortController().signal,
      });
      expect(result).toMatchObject({ content: 'main answer' });
      expect(f.physical.map((call) => call.payload.ref.modelId)).toEqual([
        'vision-original',
        'main-text',
      ]);
      expect(f.physical[1].payload.request.messages).toContainEqual({
        role: 'user',
        content: [{ type: 'text', text: '[图片转述] prepared image' }],
      });
      expect(f.physical[0].payload.request.messages).toContainEqual({
        role: 'user',
        content: [
          expect.any(Object),
          {
            type: 'image',
            image: { b64Json: imageBytes.toString('base64'), mimeType: 'image/png' },
          },
        ],
      });
      const { mainBefore, mainAfter, child } = f.observed[0] as {
        mainBefore: { status: string; outcome_json: string };
        mainAfter: unknown;
        child: { outcome_json: string; model_id: string };
      };
      expect(mainBefore).toEqual(mainAfter);
      expect(mainBefore.status).toBe('dispatching');
      const hold = JSON.parse(mainBefore.outcome_json).runBudget;
      const childHold = JSON.parse(child.outcome_json).runBudget;
      expect(hold).toMatchObject({ reservedTokens: 200, ceilingTokens: 310 });
      expect(hold.settledTokens).toBeUndefined();
      expect(childHold).toMatchObject({
        budgetRef: hold.budgetRef,
        reservedTokens: 110,
        ceilingTokens: 310,
        settledTokens: 7,
      });
      expect(child.model_id).toBe('vision-original');
    },
  );

  it('uses the intake-frozen vision selection when configuration changes during preparation', async () => {
    const f = await fixture('configured-drift', 310, () => {
      config.vision = { keyId: 'scripted', modelId: 'vision-replacement' };
    });
    await f.host.ports.runNativeOneShot({
      projectPath: f.projectPath,
      source: 'normal-image',
      invocationKey: 'drift',
      attempt: 1,
      modelRef: mainRef,
      userContent: [
        { type: 'image', image: { b64Json: imageBytes.toString('base64'), mimeType: 'image/png' } },
      ],
      runPlan: { planId: 'finite' },
    });
    expect(f.physical.map((call) => call.payload.ref.modelId)).toEqual([
      'vision-original',
      'main-text',
    ]);
  });

  it('records the main hold observationally when finite ceiling is below combined bound', async () => {
    const f = await fixture('exhausted', 309);
    const result = await f.host.ports.runNativeOneShot({
      projectPath: f.projectPath,
      source: 'normal-image',
      invocationKey: 'exhausted',
      attempt: 1,
      modelRef: mainRef,
      userContent: [
        { type: 'image', image: { b64Json: imageBytes.toString('base64'), mimeType: 'image/png' } },
      ],
      runPlan: { planId: 'finite' },
    });
    expect(result.content).toBe('main answer');
    expect(f.physical.map((call) => call.payload.ref.modelId)).toEqual([
      'vision-original',
      'main-text',
    ]);
  });
});
