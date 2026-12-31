import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModelConfig } from '@closure/shared-contracts';
import {
  MODEL_CAPABILITY_PROBE_MAX_TOKENS,
  buildModelProbeProfileKey,
  resolveStaticThinkingBaseline,
} from '@closure/shared-contracts/server';
import {
  ModelCapabilityProbeDeniedError,
  loadModelCapabilityProbeStore,
  runExplicitModelCapabilityProbe,
  saveModelCapabilityProbeProfile,
  type ModelCapabilityProbeDispatcher,
} from '@closure/pi-runtime-host/runtime/modelGateway/modelCapabilityProbeService';
import { LocalOnlyModelBlockedError } from '@closure/pi-runtime-host/runtime/modelGateway/localOnlyPolicy';
import { ShowcaseSandboxReadonlyError } from '@closure/shell-core/core/showcaseExecutionPolicy';

const tempRoots: string[] = [];

function makeConfig(): ModelConfig {
  return {
    version: 1,
    keys: [
      {
        id: 'cloud-key',
        name: 'Cloud Provider',
        protocol: 'openai-compatible',
        baseUrl: 'https://api.example.com/v1?api_key=sk-secret-query-1234567890',
        apiKey: 'sk-proj-supersecret1234567890',
        models: [
          { id: 'deepseek-chat', capability: 'text', enabled: true },
          { id: 'o3-mini', capability: 'text', enabled: true },
        ],
      },
      {
        id: 'local-key',
        name: 'Local Ollama',
        protocol: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:11434/v1',
        apiKey: '',
        localService: true,
        models: [{ id: 'qwen2.5:14b', capability: 'text', enabled: true }],
      },
    ],
  } as unknown as ModelConfig;
}

function makeTempProject(opts?: { localModelOnly?: boolean; showcase?: boolean }) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'closure-probe-svc-'));
  tempRoots.push(root);
  const projectDir = opts?.showcase
    ? path.join(root, 'showcase-sandbox', 'magical-girl-rice-shower')
    : path.join(root, 'book-probe');
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(
    path.join(projectDir, 'project.yaml'),
    YAML.stringify({
      meta: {
        id: opts?.showcase ? '00000' : 'proj-probe-1',
        name: 'Probe Test',
        type: 'novel',
        version: 1,
      },
      ...(opts?.localModelOnly ? { creative_preferences: { localModelOnly: true } } : {}),
      ...(opts?.showcase ? { is_showcase_sandbox: true } : {}),
      storyboard: { scenes: [] },
      novel: { chapters: [] },
    }),
    'utf8',
  );
  return { root, projectDir };
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempRoots.length > 0) {
    try {
      rmSync(tempRoots.pop()!, { recursive: true, force: true });
    } catch {}
  }
});

describe('C3.1 modelCapabilityProbeService', () => {
  it('hard-requires explicitTrigger === true and enforces <= 512 token budget ceiling', async () => {
    const dispatch = vi.fn<ModelCapabilityProbeDispatcher>();
    const config = makeConfig();

    await expect(
      runExplicitModelCapabilityProbe({
        explicitTrigger: false,
        ref: { keyId: 'cloud-key', modelId: 'deepseek-chat' },
        config,
        dispatchProbe: dispatch,
      }),
    ).rejects.toThrow(ModelCapabilityProbeDeniedError);

    await expect(
      runExplicitModelCapabilityProbe({
        explicitTrigger: true,
        ref: { keyId: 'cloud-key', modelId: 'deepseek-chat' },
        config,
        maxTotalTokens: MODEL_CAPABILITY_PROBE_MAX_TOKENS + 1,
        dispatchProbe: dispatch,
      }),
    ).rejects.toThrow(/token-budget-exceeded/);

    expect(dispatch).not.toHaveBeenCalled();
  });

  it('blocks 00000 showcase sandbox with zero dispatch and zero disk writes', async () => {
    const { projectDir } = makeTempProject({ showcase: true });
    const storePath = path.join(projectDir, '.closure', 'probe-cache.json');
    const dispatch = vi.fn<ModelCapabilityProbeDispatcher>();

    await expect(
      runExplicitModelCapabilityProbe({
        explicitTrigger: true,
        ref: { keyId: 'cloud-key', modelId: 'deepseek-chat' },
        projectPath: projectDir,
        storePath,
        config: makeConfig(),
        dispatchProbe: dispatch,
      }),
    ).rejects.toThrow(ShowcaseSandboxReadonlyError);

    expect(dispatch).not.toHaveBeenCalled();
    expect(existsSync(storePath)).toBe(false);

    expect(() =>
      saveModelCapabilityProbeProfile(
        storePath,
        {
          profileKey: 'openai-compatible::cloud-key::deepseek-chat',
          keyId: 'cloud-key',
          modelId: 'deepseek-chat',
          protocol: 'openai-compatible',
          staticOffLegal: null,
          probedAt: '2026-12-20T00:00:00.000Z',
          jsonOutput: 'supported',
          thinkingOff: 'supported',
          requestedTokenBudget: 128,
          diagnostics: [],
        },
        { projectPath: projectDir },
      ),
    ).toThrow(ShowcaseSandboxReadonlyError);
    expect(existsSync(storePath)).toBe(false);
  });

  it('enforces localModelOnly policy: blocks cloud model and allows local model', async () => {
    const { projectDir } = makeTempProject({ localModelOnly: true });
    const dispatch = vi.fn<ModelCapabilityProbeDispatcher>(async ({ probeKind }) => ({
      text: probeKind === 'json_output' ? '{"ok":true}' : 'OK',
      model: 'qwen2.5:14b',
      finishReason: 'stop',
      usage: { promptTokens: 12, completionTokens: 8, totalTokens: 20 },
    }));

    await expect(
      runExplicitModelCapabilityProbe({
        explicitTrigger: true,
        ref: { keyId: 'cloud-key', modelId: 'deepseek-chat' },
        projectPath: projectDir,
        config: makeConfig(),
        dispatchProbe: dispatch,
      }),
    ).rejects.toThrow(LocalOnlyModelBlockedError);
    expect(dispatch).not.toHaveBeenCalled();

    const localProfile = await runExplicitModelCapabilityProbe({
      explicitTrigger: true,
      ref: { keyId: 'local-key', modelId: 'qwen2.5:14b' },
      projectPath: projectDir,
      config: makeConfig(),
      dispatchProbe: dispatch,
    });
    expect(localProfile.jsonOutput).toBe('supported');
    expect(localProfile.thinkingOff).toBe('supported');
    expect(localProfile.baseUrlHost).toBe('127.0.0.1:11434');
    expect(dispatch).toHaveBeenCalledTimes(2);
    const totalRequested = dispatch.mock.calls.reduce(
      (sum, [arg]) => sum + (arg.request.maxTokens ?? 0),
      0,
    );
    expect(totalRequested).toBeLessThanOrEqual(MODEL_CAPABILITY_PROBE_MAX_TOKENS);
  });

  it('respects static thinking baseline, redacts leaked secrets in diagnostics, and persists atomically', async () => {
    const { root } = makeTempProject();
    const storePath = path.join(root, 'probe-store.json');
    const config = makeConfig();

    expect(resolveStaticThinkingBaseline('openai-o').offLegal).toBe(false);
    expect(
      buildModelProbeProfileKey({
        protocol: 'openai-compatible',
        keyId: 'cloud-key',
        modelId: 'deepseek-chat',
        baseUrl: 'https://user:pass@api.example.com/v1?api_key=sk-leak1234567890',
      }),
    ).toBe('openai-compatible::cloud-key::deepseek-chat::api.example.com');

    // 1) Provider errors with secret tokens -> redacted via truncateForLedger; static offLegal=false skips thinking_off probe
    const dispatchStaticForced = vi.fn<ModelCapabilityProbeDispatcher>(async () => {
      throw new Error(
        'Upstream 401 Bearer secretToken1234567890 failed with sk-ant-secretkey1234567890 at ?api_key=mysecret123',
      );
    });
    const o3Profile = await runExplicitModelCapabilityProbe({
      explicitTrigger: true,
      ref: { keyId: 'cloud-key', modelId: 'o3-mini' },
      config,
      storePath,
      dispatchProbe: dispatchStaticForced,
    });
    expect(o3Profile.staticOffLegal).toBe(false);
    expect(o3Profile.thinkingOff).toBe('unsupported');
    expect(dispatchStaticForced).toHaveBeenCalledTimes(1);
    const joinedDiag = o3Profile.diagnostics.join('\n');
    expect(joinedDiag).not.toContain('secretToken1234567890');
    expect(joinedDiag).not.toContain('sk-ant-secretkey1234567890');
    expect(joinedDiag).not.toContain('mysecret123');
    expect(joinedDiag).toContain('[redacted]');

    // 2) Provider ignores thinking: off and emits reasoning -> marked unsupported
    const dispatchReasoningLeak = vi.fn<ModelCapabilityProbeDispatcher>(async ({ probeKind }) => ({
      text: probeKind === 'json_output' ? '```json\n{"ok": true}\n```' : 'OK',
      model: 'deepseek-chat',
      finishReason: 'stop',
      ...(probeKind === 'thinking_off' ? { reasoning: 'still thinking internally' } : {}),
      usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30 },
    }));
    const dsProfile = await runExplicitModelCapabilityProbe({
      explicitTrigger: true,
      ref: { keyId: 'cloud-key', modelId: 'deepseek-chat' },
      config,
      storePath,
      maxTotalTokens: 200,
      dispatchProbe: dispatchReasoningLeak,
    });
    expect(dsProfile.jsonOutput).toBe('supported');
    expect(dsProfile.thinkingOff).toBe('unsupported');
    expect(dsProfile.observedReasoningOnOffProbe).toBe(true);
    expect(dsProfile.reportedTotalTokens).toBe(60);

    // Store persists both profiles cleanly with zero leaked credentials
    const rawJson = readFileSync(storePath, 'utf8');
    expect(rawJson).not.toContain('sk-proj-supersecret1234567890');
    expect(rawJson).not.toContain('sk-secret-query-1234567890');
    const loaded = loadModelCapabilityProbeStore(storePath);
    expect(Object.keys(loaded.profiles)).toHaveLength(2);
    expect(loaded.profiles[dsProfile.profileKey]?.jsonOutput).toBe('supported');
  });

  it('propagates AbortError without dispatching probe 2 or polluting storePath', async () => {
    const { root } = makeTempProject();
    const storePath = path.join(root, 'aborted-store.json');
    const config = makeConfig();

    const preAborted = new AbortController();
    preAborted.abort();
    const dispatchPre = vi.fn<ModelCapabilityProbeDispatcher>();
    await expect(
      runExplicitModelCapabilityProbe({
        explicitTrigger: true,
        ref: { keyId: 'cloud-key', modelId: 'deepseek-chat' },
        config,
        storePath,
        signal: preAborted.signal,
        dispatchProbe: dispatchPre,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(dispatchPre).not.toHaveBeenCalled();
    expect(existsSync(storePath)).toBe(false);

    const midController = new AbortController();
    const dispatchMid = vi.fn<ModelCapabilityProbeDispatcher>(async () => {
      midController.abort();
      const err = new Error('User cancelled probe');
      err.name = 'AbortError';
      throw err;
    });
    await expect(
      runExplicitModelCapabilityProbe({
        explicitTrigger: true,
        ref: { keyId: 'cloud-key', modelId: 'deepseek-chat' },
        config,
        storePath,
        signal: midController.signal,
        dispatchProbe: dispatchMid,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(dispatchMid).toHaveBeenCalledTimes(1);
    expect(existsSync(storePath)).toBe(false);
  });

  it('skips probe 2 when probe 1 exhausts token budget and redacts non-sk custom apiKey values', async () => {
    const { root } = makeTempProject();
    const storePath = path.join(root, 'budget-and-redact.json');
    const opaqueKey = 'opaque_vendor_secret_token_998877';
    const customConfig = {
      version: 1,
      keys: [
        {
          id: 'opaque-key',
          name: 'Opaque Vendor',
          protocol: 'openai-compatible',
          baseUrl: 'https://vendor.example.net/v1',
          apiKey: opaqueKey,
          models: [{ id: 'deepseek-chat', capability: 'text', enabled: true }],
        },
      ],
    } as unknown as ModelConfig;

    // 1) Budget exhaustion after probe 1 short-circuits probe 2 to 'skipped'
    const dispatchExhausted = vi.fn<ModelCapabilityProbeDispatcher>(async () => ({
      text: '{"ok":true}',
      model: 'deepseek-chat',
      finishReason: 'stop',
      usage: { promptTokens: 80, completionTokens: 48, totalTokens: 128 },
    }));
    const budgetProfile = await runExplicitModelCapabilityProbe({
      explicitTrigger: true,
      ref: { keyId: 'opaque-key', modelId: 'deepseek-chat' },
      config: customConfig,
      maxTotalTokens: 128,
      dispatchProbe: dispatchExhausted,
    });
    expect(dispatchExhausted).toHaveBeenCalledTimes(1);
    expect(budgetProfile.jsonOutput).toBe('supported');
    expect(budgetProfile.thinkingOff).toBe('skipped');
    expect(budgetProfile.reportedTotalTokens).toBe(128);

    // 2) Upstream error echoing non-sk opaque apiKey is scrubbed before persistence
    const dispatchOpaqueErr = vi.fn<ModelCapabilityProbeDispatcher>(async () => {
      throw new Error(`Auth failed for custom credential ${opaqueKey} on upstream node`);
    });
    const errProfile = await runExplicitModelCapabilityProbe({
      explicitTrigger: true,
      ref: { keyId: 'opaque-key', modelId: 'deepseek-chat' },
      config: customConfig,
      storePath,
      dispatchProbe: dispatchOpaqueErr,
    });
    expect(errProfile.diagnostics.join('\n')).not.toContain(opaqueKey);
    expect(errProfile.diagnostics.join('\n')).toContain('[redacted]');
    expect(readFileSync(storePath, 'utf8')).not.toContain(opaqueKey);
  });
});
