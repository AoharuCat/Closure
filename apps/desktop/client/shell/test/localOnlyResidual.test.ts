import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  enhancedGenerationConfigSchema,
  type ModelConfig,
  type ModelRef,
} from '@closure/shared-contracts';

const hoisted = vi.hoisted(() => ({ config: { keys: [] } as unknown as ModelConfig }));
vi.mock('@closure/shell-core/config/modelConfigReaders', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@closure/shell-core/config/modelConfigReaders')>()),
  readModelConfigFromDisk: () => hoisted.config,
}));

import { createEmptyProjectDocument } from '@closure/storage-engine/sync/projectMigrations';
import { saveProject } from '@closure/storage-engine/sync/localProjectRepository';
import {
  nativeInputForProject,
  resolveUnifiedLocalOnlyTarget,
} from '@closure/pi-runtime-host/runtime/modelGateway/localOnlyAdapters';
import { LocalOnlyModelBlockedError } from '@closure/pi-runtime-host/runtime/modelGateway/localOnlyPolicy';
import {
  createDefaultTavernNovelizeTextRunner,
  selectTavernNovelizeModelRef,
} from '@closure/creative-domains/runtime/tavernCompat/store/novelizerModelBridge';
import { wrapWorldSimLlmWithEnhancedFallback } from '../main/ipc/worldSimV2Ipc';

const root = mkdtempSync(join(tmpdir(), 'closure-local-only-residual-'));
const project = (name: string, localModelOnly: boolean) => {
  const dir = mkdtempSync(join(root, `${name}-`));
  mkdirSync(dir, { recursive: true });
  const doc = createEmptyProjectDocument(name);
  (doc as unknown as Record<string, unknown>).creative_preferences = { localModelOnly };
  saveProject(dir, doc);
  return dir;
};
const localProject = project('local-only', true);
const offProject = project('off', false);

const cloudRef: ModelRef = { keyId: 'cloud', modelId: 'cloud-chat' };
const localRef: ModelRef = { keyId: 'local', modelId: 'local-chat' };
const cloudKey = {
  id: 'cloud',
  name: 'Cloud',
  protocol: 'openai-compatible',
  baseUrl: 'https://api.cloud.example/v1',
  apiKey: 'sk-cloud-fixture',
  models: [{ id: 'cloud-chat', alias: 'Cloud', capability: 'text', enabled: true }],
};
const localKey = {
  id: 'local',
  name: 'Local',
  protocol: 'openai-compatible',
  baseUrl: 'http://127.0.0.1:11434/v1',
  apiKey: 'local-fixture',
  models: [{ id: 'local-chat', alias: 'Local', capability: 'text', enabled: true }],
};
const config = { keys: [cloudKey, localKey] } as unknown as ModelConfig;
const cloudOnly = { keys: [cloudKey] } as unknown as ModelConfig;

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('task-14 native input and safety-fallback residual gates', () => {
  it('nativeInputForProject rejects explicit cloud refs and drops cloud fallbacks only in local-only projects', () => {
    hoisted.config = config;
    expect(() =>
      nativeInputForProject({ projectPath: localProject, modelRef: cloudRef }, 'native-turn'),
    ).toThrow(LocalOnlyModelBlockedError);
    const prepared = nativeInputForProject(
      {
        projectPath: localProject,
        modelRef: localRef,
        fallbacks: [{ ref: cloudRef }, { ref: localRef }],
      },
      'native-one-shot',
    );
    expect(prepared.modelRef).toEqual(localRef);
    expect(prepared.fallbacks).toEqual([{ ref: localRef }]);
    const input = { projectPath: offProject, modelRef: cloudRef, fallbacks: [{ ref: cloudRef }] };
    expect(nativeInputForProject(input, 'native-turn')).toBe(input);
  });

  it('worldSim enhanced fallback keeps the original refusal when local-only and never builds a cloud driver', async () => {
    const refusal = new Error('prohibited_content safety refusal');
    const fallbackCfg = {
      keys: [cloudKey, localKey],
      enhancedGeneration: enhancedGenerationConfigSchema.parse({
        safetyRefusalFallback: true,
        directModel: cloudRef,
      }),
    } as Pick<ModelConfig, 'keys' | 'enhancedGeneration'>;
    const created: string[] = [];
    let primaryCalls = 0;
    const wrap = (currentRef: ModelRef) =>
      wrapWorldSimLlmWithEnhancedFallback(
        {
          proposeActorMoves: async () => {
            primaryCalls += 1;
            throw refusal;
          },
        },
        {
          projectPath: localProject,
          currentRef,
          readModelConfig: () => fallbackCfg,
          createFallbackLlm: (ref) => {
            created.push(`${ref.keyId}/${ref.modelId}`);
            return {
              proposeActorMoves: async () => ({ moves: [], summary: 'cloud fallback' }) as never,
            };
          },
        },
      );
    await expect(wrap(localRef).proposeActorMoves!({} as never)).rejects.toBe(refusal);
    expect(created).toEqual([]);
    // A cloud primary is refused before any dispatch under local-only.
    primaryCalls = 0;
    await expect(wrap(cloudRef).proposeActorMoves!({} as never)).rejects.toThrow(
      /local-only-model-blocked/,
    );
    expect(primaryCalls).toBe(0);
  });

  it('selectTavernNovelizeModelRef restricts candidates to local models and the runner returns null without one', async () => {
    expect(selectTavernNovelizeModelRef(cloudOnly, localProject)).toBeUndefined();
    expect(selectTavernNovelizeModelRef(config, localProject)).toEqual(localRef);
    expect(selectTavernNovelizeModelRef(cloudOnly, offProject)).toEqual(cloudRef);
    const runner = createDefaultTavernNovelizeTextRunner({
      projectPath: localProject,
      readConfig: () => cloudOnly,
    });
    await expect(runner({ systemPrompt: 's', userPrompt: 'u' })).resolves.toBeNull();
  });
});

describe('task-18 explicit unified refs stay explicit in local-only projects', () => {
  it('rejects an explicit cloud ref before slot fallback can resolve or dispatch a local model', () => {
    const resolve = vi.fn();
    expect(() =>
      resolveUnifiedLocalOnlyTarget(
        {
          projectPath: localProject,
          source: 'task-18',
          user: 'hi',
          explicitRef: cloudRef,
          fallbackToSlotOnExplicitError: true,
        },
        config,
        undefined,
        resolve as never,
      ),
    ).toThrow(LocalOnlyModelBlockedError);
    expect(resolve).not.toHaveBeenCalled();
  });

  it('keeps an explicit local ref working and preserves slot fallback when the project switch is off', () => {
    const resolved = (ref: ModelRef) => ({ ...ref, protocol: 'openai-compatible' }) as never;
    const resolveLocal = vi.fn(resolved);
    const local = resolveUnifiedLocalOnlyTarget(
      {
        projectPath: localProject,
        source: 'task-18',
        user: 'hi',
        explicitRef: localRef,
        fallbackToSlotOnExplicitError: true,
      },
      config,
      undefined,
      resolveLocal as never,
    );
    expect(local.target.ref).toEqual(localRef);
    expect(resolveLocal).toHaveBeenCalledWith(localRef, config);
    const resolveOff = vi.fn(resolved);
    const off = resolveUnifiedLocalOnlyTarget(
      {
        projectPath: offProject,
        source: 'task-18',
        user: 'hi',
        explicitRef: cloudRef,
        fallbackToSlotOnExplicitError: true,
      },
      config,
      undefined,
      resolveOff as never,
    );
    expect(off.target.ref).toEqual(cloudRef);
    expect(resolveOff).toHaveBeenCalledWith(cloudRef, config);
  });
});
