// @vitest-environment jsdom
import React, { useState } from 'react';
import { act, cleanup, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  modelConfigSaveSchema,
  type ApiKeyEntry,
  type CliDiscoveryModel,
  type CliDiscoveryResult,
  type ModelConfig,
} from '@closure/shared-contracts';
import { shouldAutoEnableAntigravityModel } from '../src/features/model-settings/antigravityModelFilter';
import {
  ANTIGRAVITY_AUTO_PROVISION_DISMISSED_KEY,
  __resetAntigravityAutoProvisionForTest,
  clearAntigravityAutoProvisionDismissed,
  isAntigravityAutoProvisionDismissed,
  markAntigravityAutoProvisionDismissed,
  tryAutoProvisionAntigravityCli,
  useAntigravityAutoProvision,
} from '../src/features/model-settings/useAntigravityAutoProvision';
import { useModelLibrary } from '../src/features/model-settings/useModelLibrary';
import { PRIMARY_TASK_SLOTS } from '../src/features/model-settings/rolesModel';
import { ProviderModelList } from '../src/features/model-settings/ProviderModelList';
import { keyToDraft } from '../src/features/model-settings/utils';
import { useAppStore } from '../src/shared/store/appStore';

const EXPECTED_AUTO_ENABLED_IDS = [
  'gemini-4-neon-high',
  'gemini-4-neon-xhigh',
  'gemini-4-carbon-high',
  'gemini-4-argon-high',
  'gemini-4-hydrogen-high',
  'gemini-4-hydrogen-xhigh',
  'gemini-3.8-flash-high',
] as const;

/** Realistic 27-model Antigravity CLI catalog snapshot (7 High/XHigh Gemini + 20 excluded/non-High). */
const REALISTIC_27_AGY_MODELS: CliDiscoveryModel[] = [
  // 7 expected auto-enabled models (High / XHigh, non-GPT, non-Claude)
  { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)', availability: 'catalog' },
  { id: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)', availability: 'catalog' },
  { id: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon (High)', availability: 'catalog' },
  { id: 'gemini-4-argon-high', name: 'Gemini 4 Argon (High)', availability: 'catalog' },
  { id: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)', availability: 'catalog' },
  { id: 'gemini-4-hydrogen-xhigh', name: 'Gemini 4 Hydrogen (XHigh)', availability: 'catalog' },
  { id: 'gemini-3.8-flash-high', name: 'Gemini 3.8 Flash (High)', availability: 'catalog' },
  // 20 models kept in roster with enabled: false
  { id: 'gemini-4-neon-medium', name: 'Gemini 4 Neon (Medium)', availability: 'catalog' },
  { id: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)', availability: 'catalog' },
  { id: 'gemini-4-carbon-medium', name: 'Gemini 4 Carbon (Medium)', availability: 'catalog' },
  { id: 'gemini-4-carbon-low', name: 'Gemini 4 Carbon (Low)', availability: 'catalog' },
  { id: 'gemini-4-argon-medium', name: 'Gemini 4 Argon (Medium)', availability: 'catalog' },
  { id: 'gemini-4-argon-low', name: 'Gemini 4 Argon (Low)', availability: 'catalog' },
  { id: 'gemini-4-hydrogen-medium', name: 'Gemini 4 Hydrogen (Medium)', availability: 'catalog' },
  { id: 'gemini-4-hydrogen-low', name: 'Gemini 4 Hydrogen (Low)', availability: 'catalog' },
  { id: 'gemini-3.8-flash-medium', name: 'Gemini 3.8 Flash (Medium)', availability: 'catalog' },
  { id: 'gemini-3.8-flash-low', name: 'Gemini 3.8 Flash (Low)', availability: 'catalog' },
  { id: 'orchestrator', name: 'Orchestrator', availability: 'catalog' },
  { id: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)', availability: 'catalog' },
  { id: 'gpt-oss-120b-high', name: 'GPT-OSS 120B (High)', availability: 'catalog' },
  { id: 'gpt-5-xhigh', name: 'GPT-5 (XHigh)', availability: 'catalog' },
  { id: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)', availability: 'catalog' },
  { id: 'claude-opus-5-5-xhigh', name: 'Claude Opus 5.5 (XHigh)', availability: 'catalog' },
  { id: 'claude-opus-5-5-medium', name: 'Claude Opus 5.5 (Medium)', availability: 'catalog' },
  { id: 'claude-sonnet-5-5-high', name: 'Claude Sonnet 5.5 (High)', availability: 'catalog' },
  { id: 'claude-sonnet-5-5-medium', name: 'Claude Sonnet 5.5 (Medium)', availability: 'catalog' },
  { id: 'claude-sonnet-5-5-low', name: 'Claude Sonnet 5.5 (Low)', availability: 'catalog' },
];

const tFake = (key: string) => key;

function makeDiscovery(overrides: Partial<CliDiscoveryResult> = {}): CliDiscoveryResult {
  return {
    protocol: 'antigravity-cli',
    status: 'catalog',
    executable: 'C:/Users/dev/AppData/Local/agy/bin/agy.exe',
    version: '1.5.14',
    detail: 'cli-authenticated-catalog-generation-pending',
    checkedAt: 1_700_000_000_000,
    models: REALISTIC_27_AGY_MODELS,
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

beforeEach(() => {
  __resetAntigravityAutoProvisionForTest();
  clearAntigravityAutoProvisionDismissed();
  useAppStore.setState({
    currentProject: null,
    appendOutputEntry: vi.fn(),
  } as any);
  (window as any).closureDesktop = {
    models: { discoverCliProvider: vi.fn(async () => makeDiscovery()) },
  };
});

afterEach(() => {
  cleanup();
  __resetAntigravityAutoProvisionForTest();
  clearAntigravityAutoProvisionDismissed();
  vi.restoreAllMocks();
});

describe('3B-1 shouldAutoEnableAntigravityModel', () => {
  it('enables exactly 7 High/XHigh non-GPT/non-Claude models out of the 27-model catalog and keeps 20 disabled', () => {
    expect(REALISTIC_27_AGY_MODELS).toHaveLength(27);

    const enabledIds = REALISTIC_27_AGY_MODELS.filter((m) =>
      shouldAutoEnableAntigravityModel({ id: m.id, name: m.name }),
    ).map((m) => m.id);
    const disabledIds = REALISTIC_27_AGY_MODELS.filter(
      (m) => !shouldAutoEnableAntigravityModel({ id: m.id, name: m.name }),
    ).map((m) => m.id);

    expect(enabledIds).toEqual([...EXPECTED_AUTO_ENABLED_IDS]);
    expect(enabledIds).toHaveLength(7);
    expect(disabledIds).toHaveLength(20);
    expect(disabledIds).toEqual(
      expect.arrayContaining([
        'orchestrator',
        'gpt-oss-120b-medium',
        'gpt-oss-120b-high',
        'gpt-5-xhigh',
        'claude-opus-5-5-high',
        'claude-opus-5-5-xhigh',
        'claude-sonnet-5-5-high',
        'gemini-4-neon-medium',
        'gemini-4-neon-low',
      ]),
    );
  });

  it('supports underscore suffixes and parenthesized display labels while excluding GPT/Claude in any field', () => {
    expect(shouldAutoEnableAntigravityModel({ id: 'gemini_next_high' })).toBe(true);
    expect(shouldAutoEnableAntigravityModel({ id: 'gemini_next_xhigh' })).toBe(true);
    expect(
      shouldAutoEnableAntigravityModel({ id: 'gemini-custom', name: 'Gemini Custom (High)' }),
    ).toBe(true);
    expect(
      shouldAutoEnableAntigravityModel({ id: 'gemini-custom', alias: 'Gemini Custom ( XHigh )' }),
    ).toBe(true);
    expect(
      shouldAutoEnableAntigravityModel({ id: 'custom-high', name: 'Claude Next (High)' }),
    ).toBe(false);
    expect(
      shouldAutoEnableAntigravityModel({ id: 'custom-xhigh', alias: 'GPT-Next (XHigh)' }),
    ).toBe(false);
    expect(shouldAutoEnableAntigravityModel({ id: 'gemini-custom-superhigh' })).toBe(false);
    expect(shouldAutoEnableAntigravityModel({ id: '' })).toBe(false);
  });
});

describe('3C auto-provision lifecycle & opt-out guard', () => {
  it.each(['catalog', 'ready'] as const)(
    'auto-provisions Antigravity CLI on status=%s, persists all 27 models (7 enabled / 20 disabled), and fills blank primary task slots',
    async (status) => {
      vi.mocked(window.closureDesktop.models.discoverCliProvider).mockResolvedValue(
        makeDiscovery({
          status,
          models: REALISTIC_27_AGY_MODELS.map((m) => ({
            ...m,
            availability: status === 'ready' ? 'available' : 'catalog',
          })),
        }),
      );

      let config: ModelConfig = { keys: [] };
      const setModelConfig = vi.fn(async (next: ModelConfig) => {
        config = next;
      });

      const provisioned = await tryAutoProvisionAntigravityCli({
        getLatestModelConfig: () => config,
        setModelConfig,
      });

      expect(provisioned).toBe(true);
      expect(setModelConfig).toHaveBeenCalledTimes(1);
      expect(() => modelConfigSaveSchema.parse(config)).not.toThrow();

      const key = config.keys[0]!;
      expect(key.id).toBe('key_001');
      expect(key.name).toBe('Antigravity CLI');
      expect(key.protocol).toBe('antigravity-cli');
      expect(key.cliExecutable).toBe('C:/Users/dev/AppData/Local/agy/bin/agy.exe');
      expect(key.models).toHaveLength(27);
      expect(key.models.filter((m) => m.enabled).map((m) => m.id)).toEqual([
        ...EXPECTED_AUTO_ENABLED_IDS,
      ]);
      expect(key.models.filter((m) => !m.enabled)).toHaveLength(20);

      for (const slot of PRIMARY_TASK_SLOTS) {
        expect(config.taskModels?.[slot]).toEqual({
          keyId: 'key_001',
          modelId: 'gemini-4-neon-high',
        });
      }
    },
  );

  it('never overwrites existing user-assigned taskModels or existing enabled chat providers', async () => {
    const existingHttpKey: ApiKeyEntry = {
      id: 'key_001',
      name: 'OpenAI',
      protocol: 'openai-compatible',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: '',
      models: [{ id: 'gpt-4o', alias: 'GPT-4o', capability: 'text', enabled: true }],
    };
    let config: ModelConfig = {
      keys: [existingHttpKey],
      taskModels: {
        dialogue: { keyId: 'key_001', modelId: 'gpt-4o' },
      },
    };
    const setModelConfig = vi.fn(async (next: ModelConfig) => {
      config = next;
    });

    const provisioned = await tryAutoProvisionAntigravityCli({
      getLatestModelConfig: () => config,
      setModelConfig,
    });

    expect(provisioned).toBe(true);
    expect(config.keys).toHaveLength(2);
    expect(config.keys[1]?.id).toBe('key_002');
    expect(config.keys[1]?.protocol).toBe('antigravity-cli');
    expect(config.taskModels).toEqual({
      dialogue: { keyId: 'key_001', modelId: 'gpt-4o' },
    });
  });

  it.each(['not-authenticated', 'unavailable', 'not-installed', 'unsupported-version'] as const)(
    'does not auto-provision when discovery status is %s',
    async (status) => {
      vi.mocked(window.closureDesktop.models.discoverCliProvider).mockResolvedValue(
        makeDiscovery({
          status,
          models: status === 'not-authenticated' ? REALISTIC_27_AGY_MODELS : [],
        }),
      );
      let config: ModelConfig = { keys: [] };
      const setModelConfig = vi.fn(async (next: ModelConfig) => {
        config = next;
      });

      const provisioned = await tryAutoProvisionAntigravityCli({
        getLatestModelConfig: () => config,
        setModelConfig,
      });

      expect(provisioned).toBe(false);
      expect(setModelConfig).not.toHaveBeenCalled();
      expect(config.keys).toHaveLength(0);
    },
  );

  it('skips completely in 00000 showcase sandbox read-only mode without calling discovery or setModelConfig', async () => {
    useAppStore.setState({
      currentProject: {
        id: '00000',
        name: 'Showcase',
        path: 'C:/tmp/showcase-sandbox/magical-girl-rice-shower',
        isSandboxShowcase: true,
      },
    } as any);
    const setModelConfig = vi.fn();

    const provisioned = await tryAutoProvisionAntigravityCli({
      getLatestModelConfig: () => ({ keys: [] }),
      setModelConfig,
    });

    expect(provisioned).toBe(false);
    expect(window.closureDesktop.models.discoverCliProvider).not.toHaveBeenCalled();
    expect(setModelConfig).not.toHaveBeenCalled();
  });

  it('deduplicates concurrent auto-provision requests with a single in-flight discovery and single save', async () => {
    const pending = deferred<CliDiscoveryResult>();
    vi.mocked(window.closureDesktop.models.discoverCliProvider).mockReturnValue(pending.promise);

    let config: ModelConfig = { keys: [] };
    const setModelConfig = vi.fn(async (next: ModelConfig) => {
      config = next;
    });

    const p1 = tryAutoProvisionAntigravityCli({
      getLatestModelConfig: () => config,
      setModelConfig,
    });
    const p2 = tryAutoProvisionAntigravityCli({
      getLatestModelConfig: () => config,
      setModelConfig,
    });

    expect(window.closureDesktop.models.discoverCliProvider).toHaveBeenCalledTimes(1);
    pending.resolve(makeDiscovery());

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBe(true);
    expect(r2).toBe(true);
    expect(setModelConfig).toHaveBeenCalledTimes(1);
    expect(config.keys).toHaveLength(1);
  });

  it('hook triggers once when enabled transitions to true and respects opt-out marker', async () => {
    let config: ModelConfig = { keys: [] };
    const setModelConfig = vi.fn(async (next: ModelConfig) => {
      config = next;
    });

    markAntigravityAutoProvisionDismissed();
    expect(isAntigravityAutoProvisionDismissed()).toBe(true);
    expect(localStorage.getItem(ANTIGRAVITY_AUTO_PROVISION_DISMISSED_KEY)).toBe('1');

    const { rerender } = renderHook(
      ({ enabled, cfg }: { enabled: boolean; cfg: ModelConfig }) =>
        useAntigravityAutoProvision({ enabled, modelConfig: cfg, setModelConfig }),
      { initialProps: { enabled: true, cfg: config } },
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(window.closureDesktop.models.discoverCliProvider).not.toHaveBeenCalled();
    expect(setModelConfig).not.toHaveBeenCalled();

    // Clearing opt-out and remounting allows auto-provision once enabled becomes true.
    clearAntigravityAutoProvisionDismissed();
    cleanup();
    const { rerender: rerender2 } = renderHook(
      ({ enabled, cfg }: { enabled: boolean; cfg: ModelConfig }) =>
        useAntigravityAutoProvision({ enabled, modelConfig: cfg, setModelConfig }),
      { initialProps: { enabled: false, cfg: config } },
    );
    expect(window.closureDesktop.models.discoverCliProvider).not.toHaveBeenCalled();

    rerender2({ enabled: true, cfg: config });
    await waitFor(() => expect(setModelConfig).toHaveBeenCalledTimes(1));
    expect(config.keys).toHaveLength(1);
    // Re-rendering with updated config never duplicates.
    rerender2({ enabled: true, cfg: config });
    expect(setModelConfig).toHaveBeenCalledTimes(1);
  });

  it('absorbs setModelConfig rejection (e.g. sandbox read-only IPC rejection) gracefully without throwing', async () => {
    const setModelConfig = vi.fn(async () => {
      throw new Error('showcase-sandbox-readonly');
    });
    const provisioned = await tryAutoProvisionAntigravityCli({
      getLatestModelConfig: () => ({ keys: [] }),
      setModelConfig,
    });
    expect(provisioned).toBe(false);
    expect(setModelConfig).toHaveBeenCalledTimes(1);
  });
});

describe('useModelLibrary opt-out, manual creation & existing provider refresh', () => {
  it('auto-provisions idempotently when useModelLibrary opens idle without antigravity-cli configured', async () => {
    const setModelConfigSpy = vi.fn();
    const { result } = renderHook(() => {
      const [cfg, setCfg] = useState<ModelConfig>({ keys: [] });
      const lib = useModelLibrary({
        modelConfig: cfg,
        setModelConfig: async (next) => {
          setModelConfigSpy(next);
          setCfg(next);
        },
        t: tFake,
      });
      return { cfg, lib };
    });

    await waitFor(() => {
      expect(setModelConfigSpy).toHaveBeenCalledTimes(1);
      expect(result.current.cfg.keys).toHaveLength(1);
    });
    expect(result.current.cfg.keys[0]?.protocol).toBe('antigravity-cli');
    expect(result.current.cfg.keys[0]?.models.filter((m) => m.enabled).map((m) => m.id)).toEqual([
      ...EXPECTED_AUTO_ENABLED_IDS,
    ]);
  });

  it('deleting one of two antigravity-cli keys does not mark opt-out until the last one is deleted', async () => {
    const agy1: ApiKeyEntry = {
      id: 'key_001',
      name: 'Antigravity CLI 1',
      protocol: 'antigravity-cli',
      models: [
        {
          id: 'gemini-4-neon-high',
          alias: 'Gemini 4 Neon (High)',
          capability: 'text',
          enabled: true,
        },
      ],
    };
    const agy2: ApiKeyEntry = {
      id: 'key_002',
      name: 'Antigravity CLI 2',
      protocol: 'antigravity-cli',
      models: [
        {
          id: 'gemini-4-neon-xhigh',
          alias: 'Gemini 4 Neon (XHigh)',
          capability: 'text',
          enabled: true,
        },
      ],
    };

    const { result } = renderHook(() => {
      const [cfg, setCfg] = useState<ModelConfig>({ keys: [agy1, agy2] });
      const lib = useModelLibrary({
        modelConfig: cfg,
        setModelConfig: async (next) => setCfg(next),
        t: tFake,
      });
      return { cfg, lib };
    });

    act(() => result.current.lib.requestDelete('key_001'));
    await act(async () => {
      await result.current.lib.confirmDelete();
    });
    expect(result.current.cfg.keys).toHaveLength(1);
    expect(isAntigravityAutoProvisionDismissed()).toBe(false);

    act(() => result.current.lib.requestDelete('key_002'));
    await act(async () => {
      await result.current.lib.confirmDelete();
    });
    expect(result.current.cfg.keys).toHaveLength(0);
    expect(isAntigravityAutoProvisionDismissed()).toBe(true);
  });
  it('marks opt-out when deleting the last antigravity-cli key so auto-provision never recreates it, and manual create clears opt-out', async () => {
    const agyKey: ApiKeyEntry = {
      id: 'key_001',
      name: 'Antigravity CLI',
      protocol: 'antigravity-cli',
      cliExecutable: 'C:/Users/dev/AppData/Local/agy/bin/agy.exe',
      models: [
        {
          id: 'gemini-4-neon-high',
          alias: 'Gemini 4 Neon (High)',
          capability: 'text',
          enabled: true,
        },
      ],
    };

    const setModelConfigSpy = vi.fn();
    const { result } = renderHook(() => {
      const [cfg, setCfg] = useState<ModelConfig>({ keys: [agyKey] });
      const lib = useModelLibrary({
        modelConfig: cfg,
        setModelConfig: async (next) => {
          setModelConfigSpy(next);
          setCfg(next);
        },
        t: tFake,
      });
      return { cfg, lib };
    });

    // 1. Delete the last antigravity-cli provider -> marks opt-out
    act(() => {
      result.current.lib.requestDelete('key_001');
    });
    await act(async () => {
      await result.current.lib.confirmDelete();
    });

    expect(result.current.cfg.keys).toHaveLength(0);
    expect(isAntigravityAutoProvisionDismissed()).toBe(true);

    // 2. Subsequent auto-provision attempt MUST NOT recreate it
    const recreated = await tryAutoProvisionAntigravityCli({
      getLatestModelConfig: () => result.current.cfg,
      setModelConfig: async (next) => {
        setModelConfigSpy(next);
      },
    });
    expect(recreated).toBe(false);
    expect(setModelConfigSpy).toHaveBeenCalledTimes(1);

    // 3. Manually creating & refreshing a new antigravity-cli provider pre-enables the 7 models and clears opt-out on save
    act(() => {
      result.current.lib.startNewKey('antigravity-cli', { initialName: 'Antigravity CLI' });
    });
    await act(async () => {
      await result.current.lib.refreshModels();
    });

    expect(result.current.lib.draft.models).toHaveLength(27);
    expect(result.current.lib.draft.models.filter((m) => m.enabled).map((m) => m.id)).toEqual([
      ...EXPECTED_AUTO_ENABLED_IDS,
    ]);
    expect(result.current.lib.draft.models.filter((m) => !m.enabled)).toHaveLength(20);

    let savedOk = false;
    await act(async () => {
      savedOk = await result.current.lib.applyDraft();
    });
    expect(savedOk).toBe(true);
    expect(isAntigravityAutoProvisionDismissed()).toBe(false);
    expect(result.current.cfg.keys).toHaveLength(1);
    expect(result.current.cfg.keys[0]?.models.filter((m) => m.enabled).map((m) => m.id)).toEqual([
      ...EXPECTED_AUTO_ENABLED_IDS,
    ]);
  });

  it('refreshing an already-saved antigravity-cli provider strictly preserves user manual toggles', async () => {
    const savedAgyKey: ApiKeyEntry = {
      id: 'key_001',
      name: 'Antigravity CLI',
      protocol: 'antigravity-cli',
      cliExecutable: 'C:/Users/dev/AppData/Local/agy/bin/agy.exe',
      models: [
        // User intentionally disabled gemini-4-neon-high and enabled claude-sonnet-5-5-high
        {
          id: 'gemini-4-neon-high',
          alias: 'Gemini 4 Neon (High)',
          capability: 'text',
          enabled: false,
        },
        {
          id: 'claude-sonnet-5-5-high',
          alias: 'Claude Sonnet 5.5 (High)',
          capability: 'text',
          enabled: true,
        },
      ],
    };

    const { result } = renderHook(() => {
      const [cfg, setCfg] = useState<ModelConfig>({ keys: [savedAgyKey] });
      return useModelLibrary({
        modelConfig: cfg,
        setModelConfig: async (next) => setCfg(next),
        t: tFake,
      });
    });

    act(() => {
      result.current.selectKey(savedAgyKey);
    });
    await act(async () => {
      await result.current.refreshModels();
    });

    const byId = new Map(result.current.draft.models.map((m) => [m.id, m]));
    expect(byId.get('gemini-4-neon-high')?.enabled).toBe(false);
    expect(byId.get('claude-sonnet-5-5-high')?.enabled).toBe(true);
    // Newly discovered models added to an existing saved provider stay disabled until manually enabled.
    expect(byId.get('gemini-4-neon-xhigh')?.enabled).toBe(false);
    expect(result.current.draft.models).toHaveLength(27);
  });

  it('P1-4: marks dismissed BEFORE optimistic setModelConfig write so App 0ms auto-provision never bounces back, and rolls back on save failure', async () => {
    const agyKey: ApiKeyEntry = {
      id: 'key_001',
      name: 'Antigravity CLI',
      protocol: 'antigravity-cli',
      cliExecutable: 'C:/Users/dev/AppData/Local/agy/bin/agy.exe',
      models: [
        {
          id: 'gemini-4-neon-high',
          alias: 'Gemini 4 Neon (High)',
          capability: 'text',
          enabled: true,
        },
      ],
    };

    // Case 1: Optimistic state update happens synchronously before async disk persistence resolves.
    // Even with a 0ms App-level useAntigravityAutoProvision watching the same config, discovery MUST NOT fire.
    const persistGate = deferred<void>();
    let dismissedAtOptimisticWrite: boolean | undefined;

    const { result } = renderHook(() => {
      const [cfg, setCfg] = useState<ModelConfig>({ keys: [agyKey] });
      const setModelConfig = async (next: ModelConfig) => {
        dismissedAtOptimisticWrite = isAntigravityAutoProvisionDismissed();
        setCfg(next); // mirrors settingsSlice optimistic Zustand update
        await persistGate.promise;
      };
      useAntigravityAutoProvision({ enabled: true, modelConfig: cfg, setModelConfig, delayMs: 0 });
      const lib = useModelLibrary({ modelConfig: cfg, setModelConfig, t: tFake });
      return { cfg, lib };
    });

    act(() => {
      result.current.lib.requestDelete('key_001');
    });
    let deletePromise!: Promise<void>;
    act(() => {
      deletePromise = result.current.lib.confirmDelete();
    });

    // At the exact moment optimistic write emptied keys, dismissed flag is ALREADY true
    expect(dismissedAtOptimisticWrite).toBe(true);
    expect(isAntigravityAutoProvisionDismissed()).toBe(true);
    expect(result.current.cfg.keys).toHaveLength(0);

    // Flush microtasks & 0ms timers while persistence is still in flight -> zero bounce-back
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(window.closureDesktop.models.discoverCliProvider).not.toHaveBeenCalled();

    await act(async () => {
      persistGate.resolve();
      await deletePromise;
    });
    expect(isAntigravityAutoProvisionDismissed()).toBe(true);
    expect(window.closureDesktop.models.discoverCliProvider).not.toHaveBeenCalled();

    // Case 2: Save failure rolls back dismissed flag when it was NOT previously dismissed
    clearAntigravityAutoProvisionDismissed();
    cleanup();
    const { result: failResult } = renderHook(() => {
      const [cfg] = useState<ModelConfig>({ keys: [agyKey] });
      return useModelLibrary({
        modelConfig: cfg,
        setModelConfig: async () => {
          expect(isAntigravityAutoProvisionDismissed()).toBe(true);
          throw new Error('disk-write-failed');
        },
        t: tFake,
      });
    });

    act(() => {
      failResult.current.requestDelete('key_001');
    });
    await act(async () => {
      await failResult.current.confirmDelete();
    });
    expect(isAntigravityAutoProvisionDismissed()).toBe(false);

    // Case 3: Save failure preserves dismissed flag when it WAS ALREADY dismissed beforehand
    markAntigravityAutoProvisionDismissed();
    await act(async () => {
      await failResult.current.confirmDelete();
    });
    expect(isAntigravityAutoProvisionDismissed()).toBe(true);
  });
});

describe('ProviderModelList catalog warning alignment', () => {
  it('suppresses cliSavedModelsNeedCheck warning for authenticated catalog models while preserving warning on not-authenticated', () => {
    const key: ApiKeyEntry = {
      id: 'key_001',
      name: 'Antigravity CLI',
      protocol: 'antigravity-cli',
      models: [
        {
          id: 'gemini-4-neon-high',
          alias: 'Gemini 4 Neon (High)',
          capability: 'text',
          enabled: true,
        },
      ],
    };
    const draft = keyToDraft(key);
    const baseProps = {
      draft,
      isCli: true,
      refreshing: false,
      refreshError: null,
      notice: null,
      onDismissNotice: vi.fn(),
      onRefresh: vi.fn(async () => {}),
      onUpdateModel: vi.fn(),
      onRemoveModel: vi.fn(),
      t: tFake,
    };

    const { rerender } = render(
      React.createElement(ProviderModelList, {
        ...baseProps,
        cliDiscovery: makeDiscovery({ status: 'catalog' }),
      }),
    );
    expect(screen.queryByText('settings.cliSavedModelsNeedCheck')).toBeNull();

    rerender(
      React.createElement(ProviderModelList, {
        ...baseProps,
        cliDiscovery: makeDiscovery({ status: 'not-authenticated' }),
      }),
    );
    expect(screen.getByText('settings.cliSavedModelsNeedCheck')).toBeInTheDocument();
  });
});
