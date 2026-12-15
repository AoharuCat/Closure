// Deferred real store/library actions guard confirmed backend choice against stale full-config saves.
import { act, cleanup, renderHook } from '@testing-library/react';
import { create, type StoreApi, type UseBoundStore } from 'zustand';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelConfig } from '@closure/shared-contracts';
vi.mock('../src/shared/i18n/useI18n', () => ({
  detectSystemLocale: () => 'en-US',
  availableLocales: ['en-US'],
}));
vi.mock('../src/shared/components/settings/fonts', () => ({ injectImportedFonts: vi.fn() }));
vi.mock('../src/shared/store/appStore', () => ({
  useAppStore: Object.assign(
    (selector: (state: SettingsSlice & { appendOutputEntry: typeof output }) => unknown) =>
      selector({ ...store.getState(), appendOutputEntry: output }),
    {
      getState: () => ({ ...store.getState(), appendOutputEntry: output }),
      setState: (partial: Partial<SettingsSlice>) => store.setState(partial),
    },
  ),
}));
import { createSettingsSlice, type SettingsSlice } from '../src/shared/store/settingsSlice';
import { useModelLibrary } from '../src/features/model-settings/useModelLibrary';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
const save = vi.fn<(config: ModelConfig) => Promise<void>>();
const load = vi.fn<() => Promise<ModelConfig>>();
const output = vi.fn();
let store: UseBoundStore<StoreApi<SettingsSlice>>;
beforeEach(() => {
  store = create<SettingsSlice>()((...args) => createSettingsSlice(...args));
  save.mockReset().mockResolvedValue(undefined);
  load.mockReset();
  output.mockReset();
  Object.defineProperty(window, 'closureDesktop', {
    configurable: true,
    writable: true,
    value: { settings: { saveModelConfig: save, loadModelConfig: load } },
  });
});
afterEach(cleanup);

function library() {
  return renderHook(() => {
    const { modelConfig, setModelConfig } = store();
    return useModelLibrary({ modelConfig, setModelConfig, t: (key) => key });
  });
}
function configured(): ModelConfig {
  const ref = { keyId: 'cloud', modelId: 'chosen' };
  return {
    keys: ['cloud', 'unused'].map((id) => ({
      id,
      name: id,
      protocol: 'openai-compatible',
      apiKey: '',
      models: [{ id: 'chosen', alias: 'Chosen', capability: 'text', enabled: true }],
    })),
    embeddingModel: ref,
    rerankModel: ref,
    visionModel: ref,
    taskModels: { extraction: ref },
    pools: { discussion: [ref] },
    activePreset: 'Author preset',
  };
}

describe('embedding backend settings persistence', () => {
  it('keeps absent remote until an explicit local save succeeds', async () => {
    const gate = deferred<void>();
    save.mockReturnValueOnce(gate.promise);
    const pending = store
      .getState()
      .setModelConfig({ keys: [], embeddingBackend: 'local' }, { embeddingBackend: true });
    expect(store.getState().modelConfig.embeddingBackend ?? 'remote').toBe('remote');
    await vi.waitFor(() =>
      expect(save).toHaveBeenCalledWith({ keys: [], embeddingBackend: 'local' }),
    );
    gate.resolve();
    await pending;
    expect(store.getState().modelConfig.embeddingBackend).toBe('local');
  });
  it('refreshes the saved local or remote value without altering other fields', async () => {
    const ref = { keyId: 'cloud', modelId: 'embed' };
    const saved: ModelConfig = {
      keys: [],
      embeddingBackend: 'local',
      embeddingModel: ref,
      taskModels: { extraction: ref },
      activePreset: 'Saved',
    };
    load.mockResolvedValueOnce(saved);
    expect(await store.getState().loadModelConfig()).toEqual(saved);
    await store
      .getState()
      .setModelConfig({ ...saved, embeddingBackend: 'remote' }, { embeddingBackend: true });
    expect(save).toHaveBeenCalledWith({ ...saved, embeddingBackend: 'remote' });
    expect(store.getState().modelConfig).toEqual({ ...saved, embeddingBackend: 'remote' });
  });
  it('retains prior backend on failure while preserving optimistic cloud edits', async () => {
    load.mockResolvedValueOnce({ keys: [], embeddingBackend: 'local' });
    await store.getState().loadModelConfig();
    const edited: ModelConfig = {
      keys: [],
      embeddingBackend: 'remote',
      embeddingModel: { keyId: 'cloud', modelId: 'changed' },
    };
    save.mockRejectedValueOnce(new Error('disk-full'));
    await expect(
      store.getState().setModelConfig(edited, { embeddingBackend: true }),
    ).rejects.toThrow('disk-full');
    expect(store.getState().modelConfig).toEqual({ ...edited, embeddingBackend: 'local' });
  });
  it('serializes saves and ignores an older successful response over a newer choice', async () => {
    const first = deferred<void>(),
      second = deferred<void>();
    save.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const one = store
      .getState()
      .setModelConfig({ keys: [], embeddingBackend: 'local' }, { embeddingBackend: true });
    const two = store
      .getState()
      .setModelConfig({ keys: [], embeddingBackend: 'remote' }, { embeddingBackend: true });
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    first.resolve();
    await one;
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    expect(store.getState().modelConfig.embeddingBackend ?? 'remote').toBe('remote');
    second.resolve();
    await two;
    expect(store.getState().modelConfig.embeddingBackend).toBe('remote');
  });
  it('retains the last successful choice when a newer queued save fails', async () => {
    const first = deferred<void>();
    save.mockReturnValueOnce(first.promise).mockRejectedValueOnce(new Error('disk-full'));
    const one = store
      .getState()
      .setModelConfig({ keys: [], embeddingBackend: 'local' }, { embeddingBackend: true });
    const two = store
      .getState()
      .setModelConfig({ keys: [], embeddingBackend: 'remote' }, { embeddingBackend: true });
    const rejected = expect(two).rejects.toThrow('disk-full');
    first.resolve();
    await one;
    await rejected;
    expect(store.getState().modelConfig.embeddingBackend).toBe('local');
  });
  it('discards a load started before a newer saved selection', async () => {
    const old = deferred<ModelConfig>();
    load.mockReturnValueOnce(old.promise);
    const reading = store.getState().loadModelConfig();
    await store
      .getState()
      .setModelConfig({ keys: [], embeddingBackend: 'local' }, { embeddingBackend: true });
    old.resolve({ keys: [] });
    expect(await reading).toBeUndefined();
    expect(store.getState().modelConfig.embeddingBackend).toBe('local');
  });
  it('discards reads begun during a save even when they resolve after it', async () => {
    const gate = deferred<void>(),
      old = deferred<ModelConfig>();
    save.mockReturnValueOnce(gate.promise);
    load.mockReturnValueOnce(old.promise);
    const saving = store
      .getState()
      .setModelConfig({ keys: [], embeddingBackend: 'local' }, { embeddingBackend: true });
    const reading = store.getState().loadModelConfig();
    gate.resolve();
    await saving;
    old.resolve({ keys: [] });
    expect(await reading).toBeUndefined();
    expect(store.getState().modelConfig.embeddingBackend).toBe('local');
  });
  it('accepts only the latest refresh and retains choice after load failure', async () => {
    const old = deferred<ModelConfig>();
    load
      .mockReturnValueOnce(old.promise)
      .mockResolvedValueOnce({ keys: [], embeddingBackend: 'local' });
    const one = store.getState().loadModelConfig();
    await store.getState().loadModelConfig();
    old.resolve({ keys: [], embeddingBackend: 'remote' });
    expect(await one).toBeUndefined();
    load.mockRejectedValueOnce(new Error('corrupt sidecar'));
    expect(await store.getState().loadModelConfig()).toBeUndefined();
    expect(store.getState().modelConfig.embeddingBackend).toBe('local');
  });
  it('refuses backend publication without persistence while retaining legacy cloud behavior', async () => {
    Object.defineProperty(window, 'closureDesktop', { value: {}, configurable: true });
    await expect(
      store
        .getState()
        .setModelConfig({ keys: [], embeddingBackend: 'local' }, { embeddingBackend: true }),
    ).rejects.toThrow('embedding-backend-save-unavailable');
    expect(store.getState().modelConfig.embeddingBackend ?? 'remote').toBe('remote');
    const cloud = { keys: [], embeddingModel: { keyId: 'cloud', modelId: 'changed' } };
    await store.getState().setModelConfig(cloud);
    expect(store.getState().modelConfig.embeddingModel).toEqual(cloud.embeddingModel);
  });
  it('preserves dedicated login refusal readback and the saved backend', async () => {
    const saved: ModelConfig = { keys: [], embeddingBackend: 'local' };
    load.mockResolvedValue(saved);
    await store.getState().loadModelConfig();
    save.mockRejectedValueOnce(new Error('codex-login-stale-selection'));
    await expect(
      store
        .getState()
        .setModelConfig({ keys: [], embeddingBackend: 'remote' }, { embeddingBackend: true }),
    ).rejects.toThrow('codex-login-stale-selection');
    expect(store.getState().modelConfig).toEqual(saved);
  });
  it('keeps a pending explicit local choice when real provider deletion saves the old confirmed snapshot', async () => {
    const original = configured();
    load.mockResolvedValue(original);
    await store.getState().loadModelConfig();
    const first = deferred<void>(),
      second = deferred<void>();
    save.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const hook = library();
    let choosing!: Promise<void>, deleting!: Promise<void>;
    act(() => {
      choosing = store
        .getState()
        .setModelConfig({ ...original, embeddingBackend: 'local' }, { embeddingBackend: true });
    });
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(store.getState().modelConfig.embeddingBackend ?? 'remote').toBe('remote');
    act(() => {
      hook.result.current.requestDelete('unused');
    });
    act(() => {
      deleting = hook.result.current.confirmDelete();
    });
    expect(store.getState().modelConfig.keys.map((key) => key.id)).toEqual(['cloud']);
    expect(save).toHaveBeenCalledTimes(1); // The unrelated real action is queued behind persistence.
    await act(async () => {
      first.resolve();
      await choosing;
    });
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    const expected = { ...original, keys: original.keys.slice(0, 1), embeddingBackend: 'local' };
    expect(save.mock.calls[1][0]).toEqual(expected);
    await act(async () => {
      second.resolve();
      await deleting;
    });
    expect(store.getState().modelConfig).toEqual(expected);
    expect(hook.result.current.pendingDeleteId).toBeNull();
  });
  it('does not retry a failed explicit choice through queued provider deletion', async () => {
    const original = configured();
    load.mockResolvedValue(original);
    await store.getState().loadModelConfig();
    const first = deferred<void>(),
      second = deferred<void>();
    save.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const hook = library();
    let choosing!: Promise<void>, deleting!: Promise<void>;
    act(() => {
      choosing = store
        .getState()
        .setModelConfig({ ...original, embeddingBackend: 'local' }, { embeddingBackend: true });
    });
    const refused = expect(choosing).rejects.toThrow('backend-save-refused');
    act(() => {
      hook.result.current.requestDelete('unused');
    });
    act(() => {
      deleting = hook.result.current.confirmDelete();
    });
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    await act(async () => {
      first.reject(new Error('backend-save-refused'));
      await refused;
    });
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    expect(save.mock.calls[1][0]).toEqual({
      ...original,
      keys: original.keys.slice(0, 1),
      embeddingBackend: undefined,
    });
    await act(async () => {
      second.resolve();
      await deleting;
    });
    expect(store.getState().modelConfig).toEqual({
      ...original,
      keys: original.keys.slice(0, 1),
      embeddingBackend: undefined,
    });
  });
  it('retains the successfully saved backend when the queued real provider save is refused', async () => {
    const original = configured();
    load.mockResolvedValue(original);
    await store.getState().loadModelConfig();
    const first = deferred<void>(),
      second = deferred<void>();
    save.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const hook = library();
    let choosing!: Promise<void>, deleting!: Promise<void>;
    act(() => {
      choosing = store
        .getState()
        .setModelConfig({ ...original, embeddingBackend: 'local' }, { embeddingBackend: true });
    });
    act(() => {
      hook.result.current.requestDelete('unused');
    });
    act(() => {
      deleting = hook.result.current.confirmDelete();
    });
    await act(async () => {
      first.resolve();
      await choosing;
    });
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    await act(async () => {
      second.reject(new Error('provider-save-refused'));
      await deleting;
    });
    expect(store.getState().modelConfig).toEqual({
      ...original,
      keys: original.keys.slice(0, 1),
      embeddingBackend: 'local',
    });
    expect(hook.result.current.pendingDeleteId).toBe('unused');
    expect(output).toHaveBeenCalledWith(
      expect.objectContaining({ level: 'error', detail: 'provider-save-refused' }),
    );
  });
  it('honors same-visible-value explicit remote intent and rebases a later unrelated save after its refusal', async () => {
    const original: ModelConfig = { ...configured(), embeddingBackend: 'remote' };
    load.mockResolvedValue(original);
    await store.getState().loadModelConfig();
    const first = deferred<void>(),
      second = deferred<void>(),
      third = deferred<void>();
    save
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockReturnValueOnce(third.promise);
    const hook = library();
    let local!: Promise<void>, remote!: Promise<void>, deleting!: Promise<void>;
    act(() => {
      local = store
        .getState()
        .setModelConfig({ ...original, embeddingBackend: 'local' }, { embeddingBackend: true });
    });
    expect(store.getState().modelConfig.embeddingBackend).toBe('remote');
    act(() => {
      remote = store
        .getState()
        .setModelConfig(
          { ...store.getState().modelConfig, embeddingBackend: 'remote' },
          { embeddingBackend: true },
        );
    });
    const refused = expect(remote).rejects.toThrow('remote-save-refused');
    act(() => {
      hook.result.current.requestDelete('unused');
    });
    act(() => {
      deleting = hook.result.current.confirmDelete();
    });
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    await act(async () => {
      first.resolve();
      await local;
    });
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    expect(save.mock.calls[1][0].embeddingBackend).toBe('remote');
    await act(async () => {
      second.reject(new Error('remote-save-refused'));
      await refused;
    });
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(3));
    expect(save.mock.calls[2][0]).toEqual({
      ...original,
      keys: original.keys.slice(0, 1),
      embeddingBackend: 'local',
    });
    await act(async () => {
      third.resolve();
      await deleting;
    });
    expect(store.getState().modelConfig).toEqual({
      ...original,
      keys: original.keys.slice(0, 1),
      embeddingBackend: 'local',
    });
  });
});
