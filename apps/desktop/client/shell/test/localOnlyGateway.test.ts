import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  enhancedGenerationConfigSchema,
  type ApiKeyEntry,
  type GenerateFallbackEntry,
  type ModelConfig,
  type ModelRef,
  type ResolvedModel,
} from '@closure/shared-contracts';

const state = vi.hoisted(() => ({
  config: { keys: [] } as ModelConfig,
  attempt: vi.fn((..._args: unknown[]) =>
    Promise.resolve({
      text: '',
      finishReason: 'stop',
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    }),
  ),
  classify: vi.fn((..._args: unknown[]) => ({
    kind: 'rate_limit',
    eligible: true,
    retryable: true,
    reason: 'rate_limit',
  })),
  nativeRun: vi.fn((..._args: unknown[]): Promise<unknown> => Promise.resolve({})),
}));

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  safeStorage: {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (value: string) => Buffer.from(value, 'utf8'),
    decryptString: (value: Buffer) => value.toString('utf8'),
  },
  app: { getPath: () => `${process.cwd()}/test-tmp-user-data-local-only-gateway` },
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => state.config,
}));
vi.mock('@closure/shell-core/config/taskModelSlots', () => ({
  readTaskModelSlots: () => state.config.taskModels,
}));
vi.mock('@closure/pi-runtime-host/runtime/piDurable/piTextCarrier', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@closure/pi-runtime-host/runtime/piDurable/piTextCarrier')>();
  return {
    ...actual,
    generatePiTextAttempt: ((...args: unknown[]) =>
      state.attempt(...args)) as unknown as typeof actual.generatePiTextAttempt,
    classifyPiTextFailure: (...args: unknown[]) => state.classify(...args) as never,
  };
});

import { createEmptyProjectDocument } from '@closure/storage-engine/sync/projectMigrations';
import { saveProject } from '@closure/storage-engine/sync/localProjectRepository';
import { LocalOnlyModelBlockedError } from '@closure/pi-runtime-host/runtime/modelGateway/localOnlyPolicy';
import {
  handleGenerateEmbedding,
  handleGenerateImage,
  handleRerank,
  handleGenerateText,
} from '../main/ipc/modelGatewayIpc';
import {
  __setNativeRoutingPortsForTest,
  runRoutedNativeOneShot,
  runUnifiedSlotOneShot,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOneShotRouting';

const root = mkdtempSync(join(tmpdir(), 'closure-local-only-gateway-'));
const localProject = (() => {
  const dir = mkdtempSync(join(root, 'project-'));
  mkdirSync(dir, { recursive: true });
  const doc = createEmptyProjectDocument('Local-only gateway fixture');
  (doc as unknown as Record<string, unknown>).creative_preferences = { localModelOnly: true };
  saveProject(dir, doc);
  return dir;
})();
const offProject = (() => {
  const dir = mkdtempSync(join(root, 'project-off-'));
  mkdirSync(dir, { recursive: true });
  const doc = createEmptyProjectDocument('Switch-off gateway fixture');
  (doc as unknown as Record<string, unknown>).creative_preferences = { localModelOnly: false };
  saveProject(dir, doc);
  return dir;
})();

const model = (id: string, capability = 'text') => ({ id, alias: id, capability, enabled: true });
const cloudKey: ApiKeyEntry = {
  id: 'cloud',
  name: 'Cloud',
  protocol: 'openai-compatible',
  baseUrl: 'https://api.cloud.example/v1',
  apiKey: 'sk-cloud-secret',
  models: [
    model('cloud-chat'),
    model('cloud-image', 'image'),
    model('cloud-embed', 'embedding'),
    model('cloud-rerank', 'rerank'),
  ],
} as ApiKeyEntry;
const localA: ApiKeyEntry = {
  id: 'local-a',
  name: 'Local A',
  protocol: 'openai-compatible',
  baseUrl: 'http://127.0.0.1:11434/v1',
  apiKey: 'local-a-placeholder',
  models: [model('local-a-chat')],
} as ApiKeyEntry;
const localB: ApiKeyEntry = {
  id: 'local-b',
  name: 'Local B',
  protocol: 'anthropic-compatible',
  baseUrl: 'http://localhost:11435/v1',
  apiKey: 'local-b-placeholder',
  models: [model('local-b-chat')],
} as ApiKeyEntry;
const remoteService: ApiKeyEntry = {
  id: 'remote-service',
  name: 'Local service on remote address',
  protocol: 'openai-compatible',
  baseUrl: 'https://service.example/v1',
  apiKey: 'service-placeholder',
  localService: true,
  models: [model('svc-chat')],
} as ApiKeyEntry;
const googleKey: ApiKeyEntry = {
  id: 'google',
  name: 'Gemini',
  protocol: 'google-generative-ai',
  baseUrl: 'http://127.0.0.1:11434/v1',
  apiKey: 'google-placeholder',
  google: { channel: 'gemini-developer', identity: 'fixture@example.invalid' },
  models: [model('gemini-4-neon')],
} as ApiKeyEntry;
const cliKey: ApiKeyEntry = {
  id: 'cli',
  name: 'CLI',
  protocol: 'antigravity-cli',
  localService: true,
  models: [model('cli-chat')],
} as unknown as ApiKeyEntry;

const cloudRef: ModelRef = { keyId: 'cloud', modelId: 'cloud-chat' };
const localARef: ModelRef = { keyId: 'local-a', modelId: 'local-a-chat' };
const localBRef: ModelRef = { keyId: 'local-b', modelId: 'local-b-chat' };
const fb = (ref: ModelRef): GenerateFallbackEntry => ({ ref });
const setPorts = (run: (...args: unknown[]) => Promise<unknown>) => {
  state.nativeRun.mockImplementation(run);
  __setNativeRoutingPortsForTest({
    supportsExternalModel: vi.fn(async () => false),
    supportsNativeModel: vi.fn(async () => true),
    runNativeOneShot: (...args: unknown[]) => state.nativeRun(...args),
  } as never);
};
const nativeResult = (ref: ModelRef, content = 'native reply') => ({
  modelRef: ref,
  content,
  finishReason: 'stop',
  usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
});
const refusal = () =>
  Object.assign(new Error('synthetic refusal'), { code: 'tavern-refusal-intercepted' });

afterAll(() => rmSync(root, { recursive: true, force: true }));
beforeEach(() => {
  state.attempt.mockReset();
  state.classify.mockClear();
  state.classify.mockImplementation((err: unknown) =>
    err &&
    typeof err === 'object' &&
    (err as { code?: unknown }).code === 'tavern-refusal-intercepted'
      ? { kind: 'refusal', eligible: false, retryable: false, reason: 'safety_refusal' }
      : { kind: 'rate_limit', eligible: true, retryable: true, reason: 'rate_limit' },
  );
  state.nativeRun.mockReset();
  state.config = {
    keys: [cloudKey, localA, localB, remoteService, googleKey, cliKey],
  } as ModelConfig;
  state.attempt.mockImplementation(async (...args: unknown[]) => {
    const resolved = args[0] as ResolvedModel;
    return {
      text: `reply:${resolved.keyId}/${resolved.modelId}`,
      finishReason: 'stop',
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    };
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.reject(new Error('network forbidden'))),
  );
});
afterEach(() => {
  __setNativeRoutingPortsForTest(undefined);
  vi.unstubAllGlobals();
});

describe('main-process local-only gateway enforcement', () => {
  it('blocks a cloud primary at handleGenerateText and runRoutedNativeOneShot with zero dispatch', async () => {
    setPorts(async () => {
      throw new Error('native dispatch must not run');
    });
    const payload = {
      ref: cloudRef,
      request: { model: cloudRef.modelId, messages: [{ role: 'user' as const, content: 'hi' }] },
    };
    await expect(
      handleGenerateText(payload, undefined, undefined, undefined, undefined, {
        projectPath: localProject,
      }),
    ).rejects.toBeInstanceOf(LocalOnlyModelBlockedError);
    await expect(
      runRoutedNativeOneShot({
        projectPath: localProject,
        source: 'test',
        invocationKey: 'blocked',
        attempt: 1,
        modelRef: cloudRef,
        system: undefined,
        history: undefined,
        user: 'hi',
        origin: { lane: 'dialogue' },
      }),
    ).rejects.toBeInstanceOf(LocalOnlyModelBlockedError);
    expect(state.attempt).not.toHaveBeenCalled();
    expect(state.nativeRun).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('keeps baseline gateway resolution when projectPath is absent or the switch is off', async () => {
    const payload = {
      ref: cloudRef,
      request: { model: cloudRef.modelId, messages: [{ role: 'user' as const, content: 'hi' }] },
    };
    const baseline = await handleGenerateText(payload);
    expect(baseline.text).toBe('reply:cloud/cloud-chat');
    state.attempt.mockClear();
    const off = await handleGenerateText(payload, undefined, undefined, undefined, undefined, {
      projectPath: offProject,
    });
    expect(off.text).toBe('reply:cloud/cloud-chat');
    expect(state.attempt).toHaveBeenCalledTimes(1);
  });

  it('drops cloud fallback entries and dispatches the next local candidate at handleGenerateText', async () => {
    state.attempt.mockRejectedValueOnce(new Error('rate limited'));
    const payload = {
      ref: localARef,
      fallbacks: [fb(cloudRef), fb(localBRef)],
      request: { model: localARef.modelId, messages: [{ role: 'user' as const, content: 'hi' }] },
    };
    const result = await handleGenerateText(payload, undefined, undefined, undefined, undefined, {
      projectPath: localProject,
    });
    expect(result.text).toBe('reply:local-b/local-b-chat');
    expect(result.modelRef).toEqual(localBRef);
    expect(state.attempt.mock.calls.map(([resolved]) => (resolved as ResolvedModel).keyId)).toEqual(
      ['local-a', 'local-b'],
    );
    expect(JSON.stringify(state.attempt.mock.calls)).not.toContain('cloud-chat');
  });

  it('drops cloud fallbacks in runRoutedNativeOneShot and never reaches non-local candidates', async () => {
    const calls: Array<{ modelRef: ModelRef; fallbacks?: unknown }> = [];
    setPorts(async (input) => {
      const i = input as { modelRef: ModelRef; fallbacks?: unknown };
      calls.push(i);
      return nativeResult(i.modelRef);
    });
    const out = await runRoutedNativeOneShot({
      projectPath: localProject,
      source: 'test',
      invocationKey: 'local-fb',
      attempt: 1,
      modelRef: localARef,
      system: undefined,
      history: undefined,
      user: 'hi',
      origin: { lane: 'dialogue' },
      fallbacks: [fb(cloudRef), fb(localBRef)],
    });
    expect(out.content).toBe('native reply');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.fallbacks).toEqual([{ ref: localBRef }]);
    expect(calls[0]?.modelRef).toEqual(localARef);
    expect(state.attempt).not.toHaveBeenCalled();
  });

  it('allows localService on remote-compatible keys while still rejecting Google and CLI protocols', async () => {
    setPorts(async (input) => nativeResult((input as { modelRef: ModelRef }).modelRef));
    const svcRef: ModelRef = { keyId: 'remote-service', modelId: 'svc-chat' };
    const out = await runRoutedNativeOneShot({
      projectPath: localProject,
      source: 'test',
      invocationKey: 'svc',
      attempt: 1,
      modelRef: svcRef,
      system: undefined,
      history: undefined,
      user: 'hi',
      origin: { lane: 'dialogue' },
    });
    expect(out.content).toBe('native reply');
    expect(out.modelRef).toEqual(svcRef);
    for (const ref of [
      { keyId: 'google', modelId: 'gemini-4-neon' },
      { keyId: 'cli', modelId: 'cli-chat' },
    ] as ModelRef[]) {
      await expect(
        runRoutedNativeOneShot({
          projectPath: localProject,
          source: 'test',
          invocationKey: `reject-${ref.keyId}`,
          attempt: 1,
          modelRef: ref,
          system: undefined,
          history: undefined,
          user: 'hi',
          origin: { lane: 'dialogue' },
        }),
      ).rejects.toBeInstanceOf(LocalOnlyModelBlockedError);
    }
    expect(state.nativeRun).toHaveBeenCalledTimes(1);
  });
});

describe('unified local-only one-shot and auxiliary entry points', () => {
  const base = {
    projectPath: '',
    source: 'test',
    user: 'hi',
    userContent: 'hi',
    origin: { lane: 'dialogue' as const },
  };
  const localProjectPath = () => localProject;

  it('auto-picks an enabled local model and never falls back to a cloud sibling', async () => {
    state.config = { keys: [cloudKey, localB] } as ModelConfig;
    const res = await runUnifiedSlotOneShot({ ...base, projectPath: localProjectPath() });
    expect(res.text).toBe('reply:local-b/local-b-chat');
    expect(state.attempt).toHaveBeenCalledTimes(1);
    expect(state.attempt.mock.calls.map(([resolved]) => (resolved as ResolvedModel).keyId)).toEqual(
      ['local-b'],
    );
    expect(state.nativeRun).not.toHaveBeenCalled();
  });

  it('rejects auto selection when no local model exists, without native or network dispatch', async () => {
    state.config = { keys: [cloudKey, googleKey, cliKey] } as ModelConfig;
    setPorts(async () => {
      throw new Error('native dispatch must not run');
    });
    await expect(
      runUnifiedSlotOneShot({ ...base, projectPath: localProjectPath() }),
    ).rejects.toBeInstanceOf(LocalOnlyModelBlockedError);
    expect(state.nativeRun).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('blocks an explicit cloud primary at runUnifiedSlotOneShot even when local models exist', async () => {
    state.config = { keys: [cloudKey, localA] } as ModelConfig;
    await expect(
      runUnifiedSlotOneShot({ ...base, projectPath: localProjectPath(), explicitRef: cloudRef }),
    ).rejects.toBeInstanceOf(LocalOnlyModelBlockedError);
    expect(state.attempt).not.toHaveBeenCalled();
    expect(state.nativeRun).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('rejects an explicit cloud ref with fallbackToSlotOnExplicitError and never dispatches local slots', async () => {
    state.config = {
      keys: [cloudKey, localA],
      taskModels: { dialogue: { keyId: 'local-a', modelId: 'local-a-chat' } },
    } as ModelConfig;
    await expect(
      runUnifiedSlotOneShot({
        ...base,
        projectPath: localProjectPath(),
        explicitRef: cloudRef,
        fallbackToSlotOnExplicitError: true,
        slotPriority: ['dialogue'],
      }),
    ).rejects.toBeInstanceOf(LocalOnlyModelBlockedError);
    expect(state.attempt).not.toHaveBeenCalled();
    expect(state.nativeRun).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('drops a cloud fallback entry in the unified slot loop and reaches only local candidates', async () => {
    state.config = { keys: [localA, localB, cloudKey] } as ModelConfig;
    state.attempt.mockRejectedValueOnce(new Error('rate limited'));
    const res = await runUnifiedSlotOneShot({
      ...base,
      projectPath: localProjectPath(),
      explicitRef: localARef,
      fallbacks: [fb(cloudRef), fb(localBRef)],
    });
    expect(res.text).toBe('reply:local-b/local-b-chat');
    expect(state.attempt.mock.calls.map(([resolved]) => (resolved as ResolvedModel).keyId)).toEqual(
      ['local-a', 'local-b'],
    );
    expect(state.nativeRun).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('abandons a cloud safety fallback and preserves the original refusal', async () => {
    state.config = {
      keys: [localA, cloudKey],
      enhancedGeneration: enhancedGenerationConfigSchema.parse({
        safetyRefusalFallback: true,
        directModel: cloudRef,
      }),
    } as ModelConfig;
    const primaryRefusal = refusal();
    state.attempt.mockRejectedValueOnce(primaryRefusal);
    await expect(
      runUnifiedSlotOneShot({ ...base, projectPath: localProjectPath(), explicitRef: localARef }),
    ).rejects.toBe(primaryRefusal);
    expect(state.attempt).toHaveBeenCalledTimes(1);
    expect(state.attempt.mock.calls.map(([resolved]) => (resolved as ResolvedModel).keyId)).toEqual(
      ['local-a'],
    );
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('emits model-fallback with reason and attempt when a local safety fallback succeeds', async () => {
    state.config = {
      keys: [localA, localB, cloudKey],
      enhancedGeneration: enhancedGenerationConfigSchema.parse({
        safetyRefusalFallback: true,
        directModel: localBRef,
      }),
    } as ModelConfig;
    state.attempt.mockRejectedValueOnce(refusal());
    const events: unknown[] = [];
    const res = await runUnifiedSlotOneShot({
      ...base,
      projectPath: localProjectPath(),
      explicitRef: localARef,
      fallbacks: [fb(cloudRef), fb(localBRef)],
      onFallback: (event) => events.push(event),
    });
    expect(res.text).toBe('reply:local-b/local-b-chat');
    expect(res.safetyFallbackUsed).toBe(true);
    expect(state.attempt.mock.calls.map(([resolved]) => (resolved as ResolvedModel).keyId)).toEqual(
      ['local-a', 'local-b'],
    );
    // The refusing primary is attempt 1 (1-based ordinal of the failed chain entry).
    expect(events).toEqual([
      { from: localARef, to: localBRef, reason: 'safety:enhanced-safety-refusal', attempt: 1 },
    ]);
  });

  it('blocks cloud image, embedding and rerank refs when the project context is local-only', async () => {
    await expect(
      handleGenerateImage(
        { ref: { keyId: 'cloud', modelId: 'cloud-image' }, request: {} } as never,
        undefined,
        localProjectPath(),
      ),
    ).rejects.toBeInstanceOf(LocalOnlyModelBlockedError);
    await expect(
      handleGenerateEmbedding(
        { ref: { keyId: 'cloud', modelId: 'cloud-embed' }, request: {} } as never,
        undefined,
        localProjectPath(),
      ),
    ).rejects.toBeInstanceOf(LocalOnlyModelBlockedError);
    await expect(
      handleRerank(
        { ref: { keyId: 'cloud', modelId: 'cloud-rerank' }, request: {} } as never,
        undefined,
        localProjectPath(),
      ),
    ).rejects.toBeInstanceOf(LocalOnlyModelBlockedError);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});
