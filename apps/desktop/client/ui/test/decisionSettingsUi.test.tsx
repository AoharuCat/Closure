import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FLAGSHIP_LOCKED_STAGES,
  MANAGED_LOCAL_DECISION_KEY_ID,
  MANAGED_OPENROUTER_DECISION_KEY_ID,
  OPENROUTER_DECISIONS_DEFAULT_ENDPOINT,
  RECOMMENDED_LOCAL_DECISION_DISPLAY_NAME,
  RECOMMENDED_LOCAL_DECISION_MODEL_ID,
  RECOMMENDED_LOCAL_DECISION_QUANT,
  modelConfigSaveSchema,
  type LocalLlamaActionResult,
  type LocalLlamaDownloadProgress,
  type LocalLlamaResourceStatus,
  type LocalLlamaResourcesDesktopApi,
  type ModelConfig,
  type OpenRouterDesktopApi,
  type OpenRouterSignInResult,
  type OpenRouterSnapshot,
} from '@closure/shared-contracts';
import { DecisionConnectionSection } from '../src/features/model-settings/DecisionConnectionSection';
import { LocalDecisionResourceSection } from '../src/features/model-settings/LocalDecisionResourceSection';
import { ModelSettingsPage } from '../src/features/model-settings/ModelSettingsPage';
import { OpenRouterOAuthSection } from '../src/features/model-settings/OpenRouterOAuthSection';
import { RolesDecisionRoutingGroup } from '../src/features/model-settings/RolesDecisionRoutingGroup';
import { RolesEnhancedGenerationGroup } from '../src/features/model-settings/RolesEnhancedGenerationGroup';
import { emptyKeyDraft } from '../src/features/model-settings/utils';
import { localLlamaResourcesApi } from '../src/shared/api/localLlamaResources';
import { openRouterApi } from '../src/shared/api/openrouter';
import { AgentSettingsPage } from '../src/shared/components/settings/AgentSettingsPage';
import { translate } from '../src/shared/i18n/useI18n';
import { loadYamlDocument } from '../src/shared/utils/yaml';

const tZh = (key: string, vars?: Record<string, string | number>) => translate('zh-CN', key, vars);
const tEn = (key: string, vars?: Record<string, string | number>) => translate('en-US', key, vars);

function deferred<T>() {
  let resolvePromise!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolvePromise = done;
  });
  return { promise, resolve: resolvePromise };
}

function createSampleModelConfig(patch: Partial<ModelConfig> = {}): ModelConfig {
  return {
    keys: [
      {
        id: 'uncensored-text-key',
        name: 'Uncensored Cloud',
        protocol: 'openai-compatible',
        apiKey: 'sk-test',
        baseUrl: 'https://api.example.com/v1',
        providerTag: 'unmoderated',
        models: [
          {
            id: 'hermes-3-uncensored',
            alias: 'Hermes 3 Uncensored',
            capability: 'text',
            enabled: true,
          },
        ],
      },
      {
        id: MANAGED_LOCAL_DECISION_KEY_ID,
        name: 'Local H2O Decision',
        protocol: 'openai-compatible',
        apiKey: '',
        decision: {
          backend: 'llama-systemone',
          endpoint: 'http://127.0.0.1:18080/v1/systemone',
        },
        models: [
          {
            id: RECOMMENDED_LOCAL_DECISION_MODEL_ID,
            alias: RECOMMENDED_LOCAL_DECISION_DISPLAY_NAME,
            capability: 'decision',
            enabled: true,
          },
        ],
      },
      {
        id: MANAGED_OPENROUTER_DECISION_KEY_ID,
        name: 'OpenRouter OAuth',
        protocol: 'openai-compatible',
        apiKey: 'sk-or-test',
        decision: {
          backend: 'openrouter-decisions',
          endpoint: OPENROUTER_DECISIONS_DEFAULT_ENDPOINT,
        },
        models: [
          {
            id: 'venice/uncensored:free',
            alias: 'Venice Uncensored (Free)',
            capability: 'decision',
            enabled: true,
          },
        ],
      },
    ],
    ...patch,
  };
}

function makeOpenRouterSnapshot(patch: Partial<OpenRouterSnapshot> = {}): OpenRouterSnapshot {
  return {
    status: 'disconnected',
    endpoint: OPENROUTER_DECISIONS_DEFAULT_ENDPOINT,
    hasStoredKey: false,
    models: [],
    ...patch,
  };
}

function makeLocalStatus(patch: Partial<LocalLlamaResourceStatus> = {}): LocalLlamaResourceStatus {
  return {
    state: 'missing',
    modelId: RECOMMENDED_LOCAL_DECISION_MODEL_ID,
    displayName: RECOMMENDED_LOCAL_DECISION_DISPLAY_NAME,
    quantization: RECOMMENDED_LOCAL_DECISION_QUANT,
    keyId: MANAGED_LOCAL_DECISION_KEY_ID,
    serverAvailable: true,
    weightsPresent: false,
    operationId: null,
    boundAsDefaultDecision: false,
    boundAsClassifier: false,
    boundAsEvaluator: false,
    ...patch,
  };
}

function collectLeafKeys(obj: unknown, prefix = ''): string[] {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return prefix ? [prefix] : [];
  }
  return Object.entries(obj as Record<string, unknown>).flatMap(([k, v]) =>
    collectLeafKeys(v, prefix ? `${prefix}.${k}` : k),
  );
}

const RAW_KEY_PATTERN =
  /\b(?:openrouter\.(?!ai\b)|localDecision\.|localModelProgress\.|modelRoles\.|settings\.)[A-Za-z0-9_.-]+/;

function assertZeroRawI18nKeys(container: HTMLElement) {
  const text = container.textContent ?? '';
  expect(text).not.toMatch(RAW_KEY_PATTERN);
  const labelledNodes = container.querySelectorAll('[aria-label], [title], [placeholder]');
  for (const node of labelledNodes) {
    for (const attr of ['aria-label', 'title', 'placeholder']) {
      const val = node.getAttribute(attr);
      if (val) {
        expect(val).not.toMatch(RAW_KEY_PATTERN);
      }
    }
  }
}

beforeEach(() => {
  Reflect.deleteProperty(window, 'closureDesktop');
});

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, 'closureDesktop');
});

describe('Slice S5 — Decision Settings & Roles UI', () => {
  it('gracefully falls back without crashing when preload desktop bridges are absent', async () => {
    const orSnap = await openRouterApi.getSnapshot();
    expect(orSnap.status).toBe('disconnected');
    expect(orSnap.endpoint).toBe(OPENROUTER_DECISIONS_DEFAULT_ENDPOINT);

    const localSnap = await localLlamaResourcesApi.getStatus();
    expect(localSnap.state).toBe('missing');
    expect(localSnap.modelId).toBe(RECOMMENDED_LOCAL_DECISION_MODEL_ID);
    const off = localLlamaResourcesApi.onProgress(() => {});
    expect(() => off()).not.toThrow();

    const config = createSampleModelConfig();
    const { container } = render(
      <div>
        <OpenRouterOAuthSection t={tZh} modelConfig={config} />
        <LocalDecisionResourceSection t={tZh} modelConfig={config} />
      </div>,
    );

    expect(await screen.findByText('云端专用判定通道（OpenRouter）')).toBeTruthy();
    expect(screen.getByText(RECOMMENDED_LOCAL_DECISION_DISPLAY_NAME)).toBeTruthy();
    assertZeroRawI18nKeys(container);
  });

  it('supports OpenRouter PKCE sign-in, cancel while pending, free/uncensored model badges, one-click sync & default bind, and sign-out', async () => {
    const pendingSignIn = deferred<OpenRouterSignInResult>();
    const connectedSnapshot = makeOpenRouterSnapshot({
      status: 'connected',
      connectedKeyId: MANAGED_OPENROUTER_DECISION_KEY_ID,
      keyLabel: 'Closure OAuth Key',
      hasStoredKey: true,
      creditRemainingUsd: 8.5,
      creditLimitUsd: 10,
      isFreeTier: true,
      models: [
        {
          id: 'venice/uncensored:free',
          name: 'Venice Uncensored Free',
          isFree: true,
          uncensored: true,
          supportsImages: false,
          contextLength: 131072,
        },
        {
          id: 'liquid/lfm-40b:free',
          name: 'Liquid LFM 40B',
          isFree: true,
          uncensored: false,
          supportsImages: true,
          contextLength: 65536,
        },
      ],
    });

    const api: OpenRouterDesktopApi = {
      getSnapshot: vi.fn(async () => makeOpenRouterSnapshot({ attemptId: 'pkce-1' })),
      signIn: vi.fn().mockReturnValueOnce(pendingSignIn.promise).mockResolvedValueOnce({
        ok: true,
        snapshot: connectedSnapshot,
        syncedKeyId: MANAGED_OPENROUTER_DECISION_KEY_ID,
      }),
      cancelSignIn: vi.fn(async () => ({
        ok: true,
        snapshot: makeOpenRouterSnapshot({ status: 'disconnected' }),
      })),
      signOut: vi.fn(async () => ({
        ok: true,
        snapshot: makeOpenRouterSnapshot({ status: 'disconnected' }),
      })),
      listDecisionModels: vi.fn(async () => ({
        ok: true,
        models: connectedSnapshot.models,
        snapshot: connectedSnapshot,
      })),
      syncConnection: vi.fn(async (input) => ({
        ok: true,
        keyId: MANAGED_OPENROUTER_DECISION_KEY_ID,
        enabledModelIds: input?.enabledModelIds ?? ['venice/uncensored:free'],
        snapshot: connectedSnapshot,
      })),
    };

    const onReloadConfig = vi.fn(async () => undefined);
    render(
      <OpenRouterOAuthSection
        t={tZh}
        modelConfig={createSampleModelConfig({ keys: [] })}
        onReloadConfig={onReloadConfig}
        api={api}
      />,
    );

    const signInBtn = await screen.findByRole('button', { name: '一键 PKCE 授权' });
    fireEvent.click(signInBtn);
    expect(api.signIn).toHaveBeenCalledWith({ autoSyncConnection: true });

    // Cancel must be clickable while PKCE signIn is awaiting browser callback.
    const cancelBtn = await screen.findByRole('button', { name: '取消授权' });
    expect(cancelBtn).toBeEnabled();
    fireEvent.click(cancelBtn);
    await waitFor(() => expect(api.cancelSignIn).toHaveBeenCalledWith({ attemptId: 'pkce-1' }));

    // Resolve stale signIn promise and verify cancellation prevented stale overwrite.
    await act(async () => {
      pendingSignIn.resolve({ ok: true, snapshot: connectedSnapshot });
    });
    expect(screen.getByText('未授权')).toBeTruthy();

    // Sign in again and succeed.
    fireEvent.click(screen.getByRole('button', { name: '一键 PKCE 授权' }));
    expect(await screen.findByText('已连接')).toBeTruthy();
    expect(screen.getByText('剩余额度 $8.50 / $10.00')).toBeTruthy();
    expect(screen.getByText('Venice Uncensored Free')).toBeTruthy();
    expect(screen.getAllByText(':free 免费').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText('无审查 (Uncensored)')).toBeTruthy();
    expect(onReloadConfig).toHaveBeenCalledTimes(1);

    // One-click sync connection & bind default decision model.
    const syncBtn = screen.getByRole('button', { name: '同步连接并设为默认决策模型' });
    fireEvent.click(syncBtn);
    await waitFor(() =>
      expect(api.syncConnection).toHaveBeenCalledWith(
        expect.objectContaining({
          keyId: MANAGED_OPENROUTER_DECISION_KEY_ID,
          endpoint: OPENROUTER_DECISIONS_DEFAULT_ENDPOINT,
          bindDefaultDecisionModelId: 'venice/uncensored:free',
        }),
      ),
    );
    expect(onReloadConfig).toHaveBeenCalledTimes(2);

    // Sign out.
    fireEvent.click(screen.getByRole('button', { name: '断开授权' }));
    await waitFor(() => expect(api.signOut).toHaveBeenCalledOnce());
    expect(await screen.findByText('未授权')).toBeTruthy();
  });

  it('supports openrouter-decisions backend selection with default endpoint in DecisionConnectionSection', () => {
    const onChange = vi.fn();
    const draft = {
      ...emptyKeyDraft(),
      decision: {
        backend: 'google-decisions' as const,
        endpoint: '',
      },
    };

    render(<DecisionConnectionSection draft={draft} onChange={onChange} t={tZh} />);
    const select = screen.getByLabelText('判定后端类型');
    fireEvent.change(select, { target: { value: 'openrouter-decisions' } });

    expect(onChange).toHaveBeenCalledWith({
      decision: {
        backend: 'openrouter-decisions',
        endpoint: OPENROUTER_DECISIONS_DEFAULT_ENDPOINT,
      },
    });
  });

  it('manages LocalDecisionResourceSection status, download progress/cancel, load/unload, and one-click bindDefault + config reload', async () => {
    const pendingDownload = deferred<LocalLlamaActionResult>();
    let emitProgress!: (progress: LocalLlamaDownloadProgress) => void;

    const api: LocalLlamaResourcesDesktopApi = {
      getStatus: vi.fn(async () => makeLocalStatus({ state: 'missing' })),
      download: vi
        .fn()
        .mockReturnValueOnce(pendingDownload.promise)
        .mockResolvedValueOnce({
          ok: true,
          status: makeLocalStatus({ state: 'ready', weightsPresent: true }),
        }),
      downloadRuntime: vi.fn(async () => ({
        ok: true,
        status: makeLocalStatus({ state: 'ready', weightsPresent: true, serverAvailable: true }),
      })),
      cancelDownload: vi.fn(async () => ({
        ok: true,
        status: makeLocalStatus({ state: 'missing', weightsPresent: false }),
      })),
      load: vi.fn(async () => ({
        ok: true,
        status: makeLocalStatus({
          state: 'loaded',
          weightsPresent: true,
          endpoint: 'http://127.0.0.1:18080/v1/systemone',
        }),
      })),
      unload: vi.fn(async () => ({
        ok: true,
        status: makeLocalStatus({ state: 'ready', weightsPresent: true }),
      })),
      bindDefault: vi.fn(async () => ({
        ok: true,
        status: makeLocalStatus({
          state: 'loaded',
          weightsPresent: true,
          boundAsDefaultDecision: true,
          boundAsClassifier: true,
          boundAsEvaluator: true,
        }),
      })),
      onProgress: vi.fn((listener) => {
        emitProgress = listener;
        return () => {};
      }),
    };

    const onReloadConfig = vi.fn(async () => undefined);
    const { container } = render(
      <LocalDecisionResourceSection
        t={tZh}
        modelConfig={createSampleModelConfig({ keys: [] })}
        onReloadConfig={onReloadConfig}
        api={api}
      />,
    );

    expect(await screen.findByText(RECOMMENDED_LOCAL_DECISION_DISPLAY_NAME)).toBeTruthy();
    expect(screen.getByText('无审查裁判')).toBeTruthy();
    expect(screen.getByText('未下载')).toBeTruthy();

    // Start download and stream live progress + speed.
    fireEvent.click(screen.getByRole('button', { name: '一键下载' }));
    expect(api.download).toHaveBeenCalledOnce();

    act(() => {
      emitProgress({
        operationId: 'dl-op-42',
        modelId: RECOMMENDED_LOCAL_DECISION_MODEL_ID,
        state: 'downloading',
        receivedBytes: 512 * 1024 * 1024,
        totalBytes: 1024 * 1024 * 1024,
        percent: 50,
        speedBytesPerSec: 12 * 1024 * 1024,
      });
    });

    expect(screen.getByText('下载中 50%')).toBeTruthy();
    expect(screen.getByText('下载进度 50%')).toBeTruthy();
    expect(screen.getByText('12.0 MB/s')).toBeTruthy();
    const progressBox = container.querySelector('.local-model-progress');
    expect(progressBox).not.toBeNull();
    expect(progressBox!.querySelector('.local-model-progress__speed')?.textContent).toBe(
      '12.0 MB/s',
    );

    // Cancel active download.
    const cancelBtn = screen.getByRole('button', { name: '取消下载' });
    expect(cancelBtn).toBeEnabled();
    fireEvent.click(cancelBtn);
    await waitFor(() =>
      expect(api.cancelDownload).toHaveBeenCalledWith({ operationId: 'dl-op-42' }),
    );
    expect(await screen.findByText('未下载')).toBeTruthy();

    // Re-download to ready state.
    fireEvent.click(screen.getByRole('button', { name: '一键下载' }));
    expect(await screen.findByText('已就绪 · 待机')).toBeTruthy();
    expect(onReloadConfig).toHaveBeenCalledTimes(1);

    // Load into memory.
    fireEvent.click(screen.getByRole('button', { name: '立即加载' }));
    await waitFor(() => expect(api.load).toHaveBeenCalledOnce());
    expect(await screen.findByText('运行中')).toBeTruthy();

    // One-click bind as default decision, classifier, and evaluator, refreshing modelConfig.
    fireEvent.click(screen.getByRole('button', { name: '设为默认裁判' }));
    await waitFor(() =>
      expect(api.bindDefault).toHaveBeenCalledWith({
        bindDefaultDecision: true,
        bindClassifier: true,
        bindEvaluator: true,
        enableOptionalStages: true,
      }),
    );
    expect(onReloadConfig).toHaveBeenCalledTimes(2);
    expect(
      screen.getByText('当前接管：默认决策路由 · 内容尺度分级裁判 · TVD 成败断言裁判'),
    ).toBeTruthy();

    // Unload runtime to free VRAM.
    fireEvent.click(screen.getByRole('button', { name: '释放显存' }));
    await waitFor(() => expect(api.unload).toHaveBeenCalledOnce());
    expect(await screen.findByText('已就绪 · 待机')).toBeTruthy();
  });

  it('supports importing local .gguf weights with invalid-magic error feedback and ready state in LocalDecisionResourceSection', async () => {
    const bindDefault = vi
      .fn<LocalLlamaResourcesDesktopApi['bindDefault']>()
      .mockResolvedValueOnce({
        ok: false,
        error: 'local-llama:invalid-gguf-magic',
        status: makeLocalStatus({ state: 'missing', weightsPresent: false }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: makeLocalStatus({
          state: 'ready',
          weightsPresent: true,
          boundAsDefaultDecision: true,
          boundAsClassifier: true,
          boundAsEvaluator: false,
          endpoint: 'http://127.0.0.1:38451/v1/systemone',
          serverRevision: 'fixture-rev-1',
        }),
      });

    const api: LocalLlamaResourcesDesktopApi = {
      getStatus: vi.fn(async () => makeLocalStatus({ state: 'missing' })),
      download: vi.fn(),
      downloadRuntime: vi.fn(),
      cancelDownload: vi.fn(),
      load: vi.fn(),
      unload: vi.fn(),
      bindDefault,
      onProgress: vi.fn(() => () => {}),
    };

    const onReloadConfig = vi.fn(async () => undefined);
    render(
      <LocalDecisionResourceSection
        t={tZh}
        modelConfig={createSampleModelConfig({ keys: [] })}
        onReloadConfig={onReloadConfig}
        api={api}
      />,
    );

    const importBtn = await screen.findByRole('button', { name: '导入本地 .gguf' });
    fireEvent.click(importBtn);
    await waitFor(() => expect(bindDefault).toHaveBeenCalledWith({ importLocalGguf: true }));
    expect(await screen.findByText(tZh('localDecision.errors.invalidGgufMagic'))).toBeTruthy();
    expect(onReloadConfig).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '导入本地 .gguf' }));
    expect(await screen.findByText(tZh('localDecision.importSuccess'))).toBeTruthy();
    expect(screen.getByText('已就绪 · 待机')).toBeTruthy();
    expect(screen.getByText('当前接管：默认决策路由 · 内容尺度分级裁判')).toBeTruthy();
    expect(onReloadConfig).toHaveBeenCalledOnce();
    expect(screen.getByRole('button', { name: tZh('localDecision.details') })).toBeTruthy();
  });

  it('hides contradictory green ready/binding state when weights exist but bundled llama-server engine is missing, and repairs via diagnostics drawer', async () => {
    const pendingRuntimeDl = deferred<LocalLlamaActionResult>();
    let emitProgress!: (progress: LocalLlamaDownloadProgress) => void;

    const missingRuntimeStatus = makeLocalStatus({
      state: 'ready',
      weightsPresent: true,
      serverAvailable: false,
      boundAsDefaultDecision: true,
      boundAsClassifier: true,
      boundAsEvaluator: true,
    });

    const readyAfterRuntimeStatus = makeLocalStatus({
      state: 'ready',
      weightsPresent: true,
      serverAvailable: true,
      boundAsDefaultDecision: true,
      boundAsClassifier: true,
      boundAsEvaluator: true,
    });

    const api: LocalLlamaResourcesDesktopApi = {
      getStatus: vi.fn(async () => missingRuntimeStatus),
      download: vi.fn(),
      downloadRuntime: vi.fn().mockReturnValueOnce(pendingRuntimeDl.promise),
      cancelDownload: vi.fn(async () => ({ ok: true, status: missingRuntimeStatus })),
      load: vi.fn(async () => ({
        ok: true,
        status: {
          ...readyAfterRuntimeStatus,
          state: 'loaded',
          endpoint: 'http://127.0.0.1:38451/v1/systemone',
        },
      })),
      unload: vi.fn(),
      bindDefault: vi.fn(),
      onProgress: vi.fn((listener) => {
        emitProgress = listener;
        return () => {};
      }),
    };

    const boundModelConfig = createSampleModelConfig({
      decisionRouting: {
        defaultModel: {
          keyId: MANAGED_LOCAL_DECISION_KEY_ID,
          modelId: RECOMMENDED_LOCAL_DECISION_MODEL_ID,
        },
        lintClassify: { enabled: true },
        retrievalTriage: { enabled: true },
        worldGrounding: { enabled: true },
        visionTriage: { enabled: true },
      },
      enhancedGeneration: {
        manualEnabled: false,
        r18TagDirectTrigger: true,
        executionMode: 'tagged-direct',
        sexAuto: { enabled: false, threshold: 'S4' },
        violenceAuto: { enabled: false, threshold: 'V3' },
        postGenerationTagging: true,
        safetyRefusalFallback: true,
        classifier: {
          keyId: MANAGED_LOCAL_DECISION_KEY_ID,
          modelId: RECOMMENDED_LOCAL_DECISION_MODEL_ID,
        },
        evaluator: {
          keyId: MANAGED_LOCAL_DECISION_KEY_ID,
          modelId: RECOMMENDED_LOCAL_DECISION_MODEL_ID,
        },
        taggedRetry: { enabled: false },
        tvdModel: { mode: 'original' },
        rubricVersion: 'closure-content-v1',
      },
    });

    const onReloadConfig = vi.fn(async () => undefined);
    const { container } = render(
      <LocalDecisionResourceSection
        t={tZh}
        modelConfig={boundModelConfig}
        onReloadConfig={onReloadConfig}
        api={api}
      />,
    );

    // Corrupted/missing bundled engine with weights present: single danger status badge + warning banner, zero false ready/active bindings!
    expect(await screen.findByText('异常')).toBeTruthy();
    expect(screen.queryByText('已就绪 · 待机')).toBeNull();
    expect(screen.queryByText('运行中')).toBeNull();
    expect(screen.queryByText(/当前接管：默认决策路由/)).toBeNull();
    expect(screen.getByText(tZh('localDecision.engineCorruptedHint'))).toBeTruthy();

    const loadBtnDisabled = screen.getByRole('button', { name: '立即加载' });
    expect(loadBtnDisabled).toBeDisabled();

    // Expand collapsible diagnostics drawer to access [修复内置引擎]
    fireEvent.click(screen.getByRole('button', { name: tZh('localDecision.details') }));
    const repairBtn = screen.getByRole('button', { name: '修复内置引擎' });
    expect(repairBtn).toBeEnabled();

    // Start runtime repair and stream progress
    fireEvent.click(repairBtn);
    expect(api.downloadRuntime).toHaveBeenCalledOnce();
    act(() => {
      emitProgress({
        operationId: 'rt-op-1',
        modelId: RECOMMENDED_LOCAL_DECISION_MODEL_ID,
        downloadKind: 'runtime',
        state: 'downloading',
        receivedBytes: 12 * 1024 * 1024,
        totalBytes: 24 * 1024 * 1024,
        percent: 50,
        speedBytesPerSec: 6 * 1024 * 1024,
      });
    });
    expect(screen.getByText('下载中 50%')).toBeTruthy();
    expect(screen.getByText('下载进度 50%')).toBeTruthy();
    expect(screen.getByRole('button', { name: '取消下载' })).toBeEnabled();

    // Complete runtime repair -> ready standby badge & active roles line appear truthfully and Load is enabled!
    await act(async () => {
      pendingRuntimeDl.resolve({ ok: true, status: readyAfterRuntimeStatus });
    });

    expect(await screen.findByText(tZh('localDecision.runtimeDownloadSuccess'))).toBeTruthy();
    expect(screen.getByText('已就绪 · 待机')).toBeTruthy();
    expect(
      screen.getByText('当前接管：默认决策路由 · 内容尺度分级裁判 · TVD 成败断言裁判'),
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: '修复内置引擎' })).toBeNull();

    const loadBtnEnabled = screen.getByRole('button', { name: '立即加载' });
    expect(loadBtnEnabled).toBeEnabled();
    fireEvent.click(loadBtnEnabled);
    await waitFor(() => expect(api.load).toHaveBeenCalledOnce());
    expect(await screen.findByText('运行中')).toBeTruthy();
    assertZeroRawI18nKeys(container);
  });

  it('chains downloadRuntime automatically after one-click weights download when runtime is missing from scratch', async () => {
    const api: LocalLlamaResourcesDesktopApi = {
      getStatus: vi.fn(async () =>
        makeLocalStatus({ state: 'missing', weightsPresent: false, serverAvailable: false }),
      ),
      download: vi.fn(async () => ({
        ok: true,
        status: makeLocalStatus({ state: 'ready', weightsPresent: true, serverAvailable: false }),
      })),
      downloadRuntime: vi.fn(async () => ({
        ok: true,
        status: makeLocalStatus({
          state: 'ready',
          weightsPresent: true,
          serverAvailable: true,
          boundAsDefaultDecision: true,
          boundAsClassifier: true,
        }),
      })),
      cancelDownload: vi.fn(),
      load: vi.fn(),
      unload: vi.fn(),
      bindDefault: vi.fn(),
      onProgress: vi.fn(() => () => {}),
    };

    const onReloadConfig = vi.fn(async () => undefined);
    render(
      <LocalDecisionResourceSection
        t={tZh}
        modelConfig={createSampleModelConfig({ keys: [] })}
        onReloadConfig={onReloadConfig}
        api={api}
      />,
    );

    // A1: no alarming missing-engine yellow banner before download
    expect(await screen.findByText('未下载')).toBeTruthy();
    expect(screen.queryByText('缺少运行引擎')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '一键下载' }));

    await waitFor(() => expect(api.download).toHaveBeenCalledOnce());
    await waitFor(() => expect(api.downloadRuntime).toHaveBeenCalledOnce());
    expect(await screen.findByText(tZh('localDecision.downloadSuccess'))).toBeTruthy();
    expect(screen.getByText('已就绪 · 待机')).toBeTruthy();
    expect(screen.getByRole('button', { name: '立即加载' })).toBeEnabled();
    expect(onReloadConfig).toHaveBeenCalledOnce();
  });

  it('saves tagged-direct enhanced generation WITHOUT evaluator, enforces evaluator in tvd mode, and persists all 3 preflight switches', async () => {
    let currentConfig = createSampleModelConfig();
    const persistedConfigs: ModelConfig[] = [];

    const save = vi.fn(async (next: ModelConfig) => {
      // Validate against the real contract save schema to guarantee backend compatibility!
      const parsed = modelConfigSaveSchema.safeParse(next);
      expect(parsed.success).toBe(true);
      currentConfig = next;
      persistedConfigs.push(next);
      return true;
    });

    const { rerender } = render(
      <RolesEnhancedGenerationGroup t={tZh} modelConfig={currentConfig} save={save} />,
    );

    // 0. Default all_ages tab hides R18 direct trigger and defaults postGenerationTagging to false (#1405).
    expect(screen.queryByRole('switch', { name: '遇到 R18 显式标签直接触发增强生成' })).toBeNull();
    expect(screen.getByRole('switch', { name: '生成落盘后自动分级打标并缓存' })).not.toBeChecked();

    // Switch to R18 track tab to test R18 tagged-direct, manualEnabled, and all 3 preflight/fallback switches.
    fireEvent.click(screen.getByTestId('enhanced-track-tab-r18'));

    // 1. Switch executionMode to 'tagged-direct' -> auto-seeds directModel from tagged uncensored provider.
    const directRadio = screen.getByRole('radio', { name: /无审查\/低审查模型直出/ });
    fireEvent.click(directRadio);
    await waitFor(() => expect(persistedConfigs.length).toBe(1));
    expect(currentConfig.enhancedGeneration?.executionMode).toBe('tagged-direct');
    expect(currentConfig.enhancedGeneration?.tracks?.r18?.executionMode).toBe('tagged-direct');
    expect(currentConfig.enhancedGeneration?.tracks?.allAges?.executionMode).toBe('tagged-direct');
    expect(currentConfig.enhancedGeneration?.evaluator).toBeUndefined();
    expect(currentConfig.enhancedGeneration?.directModel).toEqual({
      keyId: 'uncensored-text-key',
      modelId: 'hermes-3-uncensored',
    });

    rerender(<RolesEnhancedGenerationGroup t={tZh} modelConfig={currentConfig} save={save} />);

    // 2. Arm manualEnabled in 'tagged-direct' mode with NO evaluator -> MUST save cleanly!
    const manualSwitch = screen.getByRole('switch', { name: '手动强制开启增强生成' });
    fireEvent.click(manualSwitch);
    await waitFor(() => expect(persistedConfigs.length).toBe(2));
    expect(currentConfig.enhancedGeneration?.manualEnabled).toBe(true);
    expect(currentConfig.enhancedGeneration?.tracks?.r18?.manualEnabled).toBe(true);
    expect(currentConfig.enhancedGeneration?.evaluator).toBeUndefined();

    rerender(<RolesEnhancedGenerationGroup t={tZh} modelConfig={currentConfig} save={save} />);

    // 3. Toggle all 3 preflight/fallback switches on R18 track and verify persistence.
    const r18Switch = screen.getByRole('switch', { name: '遇到 R18 显式标签直接触发增强生成' });
    const postTagSwitch = screen.getByRole('switch', { name: '生成落盘后自动分级打标并缓存' });
    const safetyFallbackSwitch = screen.getByRole('switch', {
      name: '普通流式生成遇安全拦截拒答时自动转入增强生成',
    });

    expect(r18Switch).toBeChecked();
    expect(postTagSwitch).toBeChecked();
    expect(safetyFallbackSwitch).toBeChecked();

    fireEvent.click(r18Switch);
    await waitFor(() => expect(currentConfig.enhancedGeneration?.r18TagDirectTrigger).toBe(false));
    rerender(<RolesEnhancedGenerationGroup t={tZh} modelConfig={currentConfig} save={save} />);

    fireEvent.click(postTagSwitch);
    await waitFor(() =>
      expect(currentConfig.enhancedGeneration?.postGenerationTagging).toBe(false),
    );
    rerender(<RolesEnhancedGenerationGroup t={tZh} modelConfig={currentConfig} save={save} />);

    fireEvent.click(safetyFallbackSwitch);
    await waitFor(() =>
      expect(currentConfig.enhancedGeneration?.safetyRefusalFallback).toBe(false),
    );
    rerender(<RolesEnhancedGenerationGroup t={tZh} modelConfig={currentConfig} save={save} />);

    // 4. Switch to 'tvd' while manualEnabled is armed and evaluator is unset -> blocks save until evaluator assigned!
    const countBeforeTvd = persistedConfigs.length;
    const tvdRadio = screen.getByRole('radio', { name: /严格达标模式/ });
    fireEvent.click(tvdRadio);

    expect(
      await screen.findByText(
        'TVD 测试驱动模式下开启增强生成时，必须指定「目标完成度裁判（Evaluator）」模型。',
      ),
    ).toBeTruthy();
    expect(persistedConfigs.length).toBe(countBeforeTvd);

    // Assign evaluator -> automatically persists valid TVD config!
    const evaluatorSelect = screen.getByLabelText('目标完成度裁判（Evaluator）');
    fireEvent.change(evaluatorSelect, {
      target: { value: `${MANAGED_LOCAL_DECISION_KEY_ID}::${RECOMMENDED_LOCAL_DECISION_MODEL_ID}` },
    });
    await waitFor(() => expect(persistedConfigs.length).toBe(countBeforeTvd + 1));
    expect(currentConfig.enhancedGeneration?.executionMode).toBe('tvd');
    expect(currentConfig.enhancedGeneration?.evaluator).toEqual({
      keyId: MANAGED_LOCAL_DECISION_KEY_ID,
      modelId: RECOMMENDED_LOCAL_DECISION_MODEL_ID,
    });
  });

  it('saves optional stage routing in RolesDecisionRoutingGroup and renders all 5 flagship redlines as read-only locked badges', async () => {
    let currentConfig = createSampleModelConfig();
    const save = vi.fn(async (next: ModelConfig) => {
      const parsed = modelConfigSaveSchema.safeParse(next);
      expect(parsed.success).toBe(true);
      currentConfig = next;
      return true;
    });

    const { container, rerender } = render(
      <RolesDecisionRoutingGroup t={tZh} modelConfig={currentConfig} save={save} />,
    );

    // Tier 1: Hard-required stages displayed.
    expect(screen.getByText('硬需求环节（无回退）')).toBeTruthy();
    expect(screen.getByText('内容尺度分级（Classifier）')).toBeTruthy();
    expect(screen.getByText('TVD 调用成败断言（Evaluator）')).toBeTruthy();

    // Tier 2: Default decision model + 4 optional stages.
    const defaultSelect = screen.getByLabelText('默认决策模型');
    fireEvent.change(defaultSelect, {
      target: { value: `${MANAGED_LOCAL_DECISION_KEY_ID}::${RECOMMENDED_LOCAL_DECISION_MODEL_ID}` },
    });
    await waitFor(() =>
      expect(currentConfig.decisionRouting?.defaultModel).toEqual({
        keyId: MANAGED_LOCAL_DECISION_KEY_ID,
        modelId: RECOMMENDED_LOCAL_DECISION_MODEL_ID,
      }),
    );
    rerender(<RolesDecisionRoutingGroup t={tZh} modelConfig={currentConfig} save={save} />);

    // Override visionTriage with OpenRouter free uncensored model and toggle retrievalTriage off.
    const visionOverrideSelect = screen.getByLabelText('附图视觉标签初筛 覆盖决策模型');
    fireEvent.change(visionOverrideSelect, {
      target: { value: `${MANAGED_OPENROUTER_DECISION_KEY_ID}::venice/uncensored:free` },
    });
    await waitFor(() =>
      expect(currentConfig.decisionRouting?.visionTriage.model).toEqual({
        keyId: MANAGED_OPENROUTER_DECISION_KEY_ID,
        modelId: 'venice/uncensored:free',
      }),
    );
    rerender(<RolesDecisionRoutingGroup t={tZh} modelConfig={currentConfig} save={save} />);

    const retrievalSwitch = screen.getByRole('switch', { name: '检索相关性快速门控' });
    fireEvent.click(retrievalSwitch);
    await waitFor(() => expect(currentConfig.decisionRouting?.retrievalTriage.enabled).toBe(false));

    // Tier 3: All 5 flagship redline items rendered as read-only locked badges with zero controls inside.
    const redlineSection = container.querySelector(
      '.decision-routing-tier--redline',
    ) as HTMLElement;
    expect(redlineSection).toBeTruthy();
    expect(within(redlineSection).getByText('文学审读（Reader-Audit）')).toBeTruthy();
    expect(within(redlineSection).getByText('章节导演规划（Director）')).toBeTruthy();
    expect(within(redlineSection).getByText('正文创作（Writer-Draft）')).toBeTruthy();
    expect(within(redlineSection).getByText('TVD 破局求解（TVD Solver）')).toBeTruthy();
    expect(within(redlineSection).getByText('深度企划推演（Deep Inquiry / R4）')).toBeTruthy();
    expect(within(redlineSection).getAllByText('旗舰模型锁定 · 绝不降级')).toHaveLength(5);

    for (const stage of FLAGSHIP_LOCKED_STAGES) {
      expect(redlineSection.querySelector(`[data-flagship-locked="${stage}"]`)).toBeTruthy();
    }
    expect(redlineSection.querySelectorAll('select, input, button')).toHaveLength(0);
  });

  it('maintains 100% zh-CN / en-US locale parity and renders zero raw i18n keys in both languages', async () => {
    const i18nRoot = resolve(__dirname, '../src/shared/i18n');
    const zhResources = loadYamlDocument(
      readFileSync(resolve(i18nRoot, 'zh-CN/models.yaml'), 'utf8'),
    );
    const enResources = loadYamlDocument(
      readFileSync(resolve(i18nRoot, 'en-US/models.yaml'), 'utf8'),
    );
    expect(collectLeafKeys(zhResources).sort()).toEqual(collectLeafKeys(enResources).sort());

    const zhRoles = loadYamlDocument(readFileSync(resolve(i18nRoot, 'zh-CN/models.yaml'), 'utf8'));
    const enRoles = loadYamlDocument(readFileSync(resolve(i18nRoot, 'en-US/models.yaml'), 'utf8'));
    expect(collectLeafKeys(zhRoles).sort()).toEqual(collectLeafKeys(enRoles).sort());

    expect(tZh('settings.decisionBackendOpenRouter')).toBe('OpenRouter Decisions（HTTPS）');
    expect(tEn('settings.decisionBackendOpenRouter')).toBe('OpenRouter Decisions (HTTPS)');

    const config = createSampleModelConfig({
      enhancedGeneration: {
        manualEnabled: false,
        sexAuto: { enabled: false, threshold: 'S4' },
        violenceAuto: { enabled: false, threshold: 'V3' },
        executionMode: 'tagged-direct',
        directModel: { keyId: 'uncensored-text-key', modelId: 'hermes-3-uncensored' },
        r18TagDirectTrigger: true,
        postGenerationTagging: true,
        safetyRefusalFallback: true,
        taggedRetry: { enabled: false },
        tvdModel: { mode: 'original' },
        rubricVersion: 'closure-content-v1',
      },
    });

    const draft = {
      ...emptyKeyDraft(),
      decision: {
        backend: 'openrouter-decisions' as const,
        endpoint: OPENROUTER_DECISIONS_DEFAULT_ENDPOINT,
      },
    };

    for (const translator of [tZh, tEn]) {
      const { container, unmount } = render(
        <div>
          <OpenRouterOAuthSection t={translator} modelConfig={config} />
          <LocalDecisionResourceSection t={translator} modelConfig={config} />
          <DecisionConnectionSection draft={draft} onChange={() => {}} t={translator} />
          <RolesEnhancedGenerationGroup
            t={translator}
            modelConfig={config}
            save={async () => true}
          />
          <RolesDecisionRoutingGroup t={translator} modelConfig={config} save={async () => true} />
        </div>,
      );

      await waitFor(() => {
        expect(container.textContent?.length).toBeGreaterThan(100);
      });
      assertZeroRawI18nKeys(container);
      unmount();
    }
  });

  it('mounts OpenRouterOAuthSection on Cloud API tab, LocalDecisionResourceSection on Local tab, and both routing groups in AgentSettingsPage', async () => {
    const config = createSampleModelConfig();
    const setModelConfig = vi.fn(async () => undefined);

    const { container: modelContainer, unmount: unmountModel } = render(
      <ModelSettingsPage t={tZh} modelConfig={config} setModelConfig={setModelConfig} />,
    );
    expect(await screen.findByText('云端专用判定通道（OpenRouter）')).toBeTruthy();

    fireEvent.click(screen.getByRole('tab', { name: tZh('settings.modelTabLocal') }));
    expect(await screen.findByText(RECOMMENDED_LOCAL_DECISION_DISPLAY_NAME)).toBeTruthy();
    assertZeroRawI18nKeys(modelContainer);
    unmountModel();

    const { container: rolesContainer, unmount: unmountRoles } = render(
      <AgentSettingsPage t={tZh} modelConfig={config} setModelConfig={setModelConfig} />,
    );
    fireEvent.click(screen.getByTestId('model-roles-subtab-enhanced'));
    expect(await screen.findByText('增强生成与内容分级策略')).toBeTruthy();
    expect(screen.getByText('决策模型分环节精细路由与质量红线')).toBeTruthy();
    assertZeroRawI18nKeys(rolesContainer);
    unmountRoles();
  });

  it('localizes persisted status.error codes in LocalDecisionResourceSection without raw code leakage or duplicate banners', async () => {
    const api: LocalLlamaResourcesDesktopApi = {
      getStatus: vi.fn(async () =>
        makeLocalStatus({
          state: 'error',
          error: 'local-llama:download-range-corrupt',
          weightsPresent: false,
        }),
      ),
      download: vi.fn(async () => ({
        ok: false,
        error: 'local-llama:download-url-untrusted-domain',
        status: makeLocalStatus({
          state: 'error',
          error: 'local-llama:download-url-untrusted-domain',
          weightsPresent: false,
        }),
      })),
      downloadRuntime: vi.fn(),
      cancelDownload: vi.fn(),
      load: vi.fn(),
      unload: vi.fn(),
      bindDefault: vi.fn(),
      onProgress: vi.fn(() => () => {}),
    };

    const { container } = render(
      <LocalDecisionResourceSection
        t={tZh}
        modelConfig={createSampleModelConfig({ keys: [] })}
        api={api}
      />,
    );

    expect(await screen.findByText(tZh('localDecision.errors.downloadRangeCorrupt'))).toBeTruthy();
    expect(screen.queryByText(/download-range-corrupt/)).toBeNull();
    expect(container.querySelectorAll('.local-model-card__alerts .fui-MessageBar')).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByText(tZh('localDecision.errors.downloadSourceInvalid'))).toBeTruthy();
    expect(screen.queryByText(/download-url-untrusted-domain/)).toBeNull();
    expect(container.querySelectorAll('.local-model-card__alerts .fui-MessageBar')).toHaveLength(1);
  });

  it('renders indeterminate local-model-progress during checking, loading, and unloading transitions', async () => {
    let emitProgress!: (progress: LocalLlamaDownloadProgress) => void;
    const api: LocalLlamaResourcesDesktopApi = {
      getStatus: vi.fn(async () => makeLocalStatus({ state: 'checking', weightsPresent: true })),
      download: vi.fn(),
      downloadRuntime: vi.fn(),
      cancelDownload: vi.fn(),
      load: vi.fn(),
      unload: vi.fn(),
      bindDefault: vi.fn(),
      onProgress: vi.fn((listener) => {
        emitProgress = listener;
        return () => {};
      }),
    };

    const { container } = render(
      <LocalDecisionResourceSection
        t={tZh}
        modelConfig={createSampleModelConfig({ keys: [] })}
        api={api}
      />,
    );

    const checkingBar = await screen.findByRole('progressbar', { name: '检测本地环境中…' });
    expect(checkingBar).not.toHaveAttribute('aria-valuenow');
    expect(container.querySelector('.local-model-progress')).not.toBeNull();
    expect(screen.getByText('校验中…')).toBeTruthy();

    act(() => {
      emitProgress({
        operationId: 'op-load',
        modelId: RECOMMENDED_LOCAL_DECISION_MODEL_ID,
        state: 'loading',
        receivedBytes: 0,
      });
    });
    const loadingBar = screen.getByRole('progressbar', { name: '正在加载至显存…' });
    expect(loadingBar).not.toHaveAttribute('aria-valuenow');
    expect(screen.getByText('加载中…')).toBeTruthy();

    act(() => {
      emitProgress({
        operationId: 'op-unload',
        modelId: RECOMMENDED_LOCAL_DECISION_MODEL_ID,
        state: 'unloading',
        receivedBytes: 0,
      });
    });
    const unloadingBar = screen.getByRole('progressbar', { name: '正在释放显存…' });
    expect(unloadingBar).not.toHaveAttribute('aria-valuenow');
    expect(screen.getByText('释放显存中…')).toBeTruthy();
    expect(screen.queryByText(/\d+%/)).toBeNull();
  });
});
