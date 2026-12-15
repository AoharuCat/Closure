// Regression: editable drafts used to drop decision/tag/mixed-price settings before the real save callback.
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ApiKeyEntry,
  DecisionConnection,
  DiscoveredModel,
  ModelConfig,
} from '@closure/shared-contracts';
import {
  DEFAULT_ENHANCED_GENERATION_CONFIG,
  enhancedGenerationConfigSchema,
  modelConfigSaveSchema,
} from '@closure/shared-contracts';
import {
  canReuseDecisionSecret,
  draftToKey,
  emptyKeyDraft,
  emptyModelPricing,
  findKeyDraftIssue,
  isKeyDirty,
  keyToDraft,
  updateDecisionDraft,
} from '../src/features/model-settings/utils';
import {
  buildEnhancedModelOptions,
  enhancedGenerationDraft,
  retrievalModelKeys,
  validateEnhancedGenerationDraft,
  withEnhancedGeneration,
} from '../src/features/model-settings/rolesModel';
import { useModelLibrary } from '../src/features/model-settings/useModelLibrary';
import { useRolesSave } from '../src/features/model-settings/useRolesSave';

const fake = vi.hoisted(() => ({
  state: {
    modelConfig: { keys: [] } as ModelConfig,
    appendOutputEntry: vi.fn(),
    loadModelConfig: vi.fn(),
  },
  remote: vi.fn(),
  cli: vi.fn(),
  codex: vi.fn(),
  chatgpt: vi.fn(),
  toast: vi.fn(),
}));
vi.mock('../src/shared/store/appStore', () => ({
  useAppStore: Object.assign(
    (selector: (state: typeof fake.state) => unknown) => selector(fake.state),
    {
      getState: () => fake.state,
      setState: (patch: Partial<typeof fake.state>) => Object.assign(fake.state, patch),
    },
  ),
}));
vi.mock('../src/shared/store/toastStore', () => ({
  useToastStore: (selector: (state: { showToast: typeof fake.toast }) => unknown) =>
    selector({ showToast: fake.toast }),
}));
vi.mock('../src/shared/api/generation', () => ({ loadRemoteModels: fake.remote }));
vi.mock('../src/shared/api/cliBridge', () => ({ discoverCliProvider: fake.cli }));
vi.mock('../src/shared/api/codexLogin', () => ({ discoverCodexImageModels: fake.codex }));
vi.mock('../src/shared/api/chatgpt', () => ({
  chatGPTApi: { refreshChatGPTModels: fake.chatgpt },
}));
afterEach(cleanup);
beforeEach(() => {
  vi.clearAllMocks();
  fake.remote.mockReset();
  fake.state.modelConfig = { keys: [] };
});
const t = (key: string) => key;
const text: DiscoveredModel = { id: 'writer', alias: 'Writer', capability: 'text', enabled: true };
const judge: DiscoveredModel = {
  id: 'manual-judge',
  alias: 'Judge',
  capability: 'decision',
  enabled: true,
};
const normal: ApiKeyEntry = {
  id: 'writer-key',
  name: 'Writer',
  protocol: 'openai-compatible',
  apiKey: 'synthetic-writer-credential',
  baseUrl: 'https://writer.invalid/v1',
  models: [text],
};
const hosted: ApiKeyEntry = {
  id: 'judge-key',
  name: 'Decision',
  protocol: 'openai-compatible',
  apiKey: '',
  decision: { backend: 'google-decisions', endpoint: 'https://judge.invalid/decisions' },
  models: [judge],
};
const tagged: ApiKeyEntry = { ...normal, id: 'tagged-key', providerTag: 'unmoderated' };
const enhanced = () =>
  enhancedGenerationConfigSchema.parse({
    executionMode: 'tvd',
    manualEnabled: true,
    evaluator: { keyId: hosted.id, modelId: judge.id },
    taggedRetry: {
      enabled: true,
      models: [{ keyId: tagged.id, modelId: text.id, thinking: 'high' }],
    },
    tvdModel: { mode: 'tagged', models: [{ keyId: tagged.id, modelId: text.id }] },
  });
const config = (): ModelConfig => ({
  keys: [normal, hosted, tagged],
  enhancedGeneration: enhanced(),
  taskModels: { dialogue: { keyId: normal.id, modelId: text.id } },
});
const mixed = {
  currency: 'USD',
  components: [
    { unit: 'requests' as const, per: 1, amount: 0.025 },
    { unit: 'decisions' as const, per: 10, amount: 0.01 },
  ],
};

describe('settings draft contract preservation', () => {
  it.each([
    { backend: 'google-decisions', endpoint: 'https://judge.invalid/decisions' },
    { backend: 'liquid-systemone', endpoint: 'https://liquid.invalid/api' },
    { backend: 'typesafe-systemone', endpoint: 'https://typesafe.invalid/api' },
    { backend: 'llama-systemone', endpoint: 'http://127.0.0.1:9010/api' },
    { backend: 'semif', executable: 'owned-semif', modelPath: 'owned-model' },
  ] satisfies DecisionConnection[])(
    'roundtrips $backend without a fake chat transport',
    (decision) => {
      const key: ApiKeyEntry = {
        ...hosted,
        apiKey: decision.backend === 'semif' ? undefined : 'synthetic',
        decision,
        providerTag: 'low-moderation',
        models: [{ ...judge, pricing: mixed }],
      };
      const draft = keyToDraft(key),
        saved = draftToKey(draft, key.id);
      expect(findKeyDraftIssue(draft, key)).toBeNull();
      expect(isKeyDirty(draft, key)).toBe(false);
      expect(saved).toMatchObject({
        protocol: 'openai-compatible',
        decision,
        providerTag: 'low-moderation',
        models: [{ capability: 'decision', pricing: mixed }],
      });
      for (const field of [
        'baseUrl',
        'google',
        'cliExecutable',
        'cliConfigRef',
        'streamingDisabled',
      ])
        expect(saved).not.toHaveProperty(field);
      if (decision.backend === 'semif') expect(saved).not.toHaveProperty('apiKey');
      expect(modelConfigSaveSchema.safeParse({ keys: [saved] }).success).toBe(true);
    },
  );
  it('preserves legacy absence and tracks providerTag set/clear independently', () => {
    const draft = keyToDraft(normal);
    expect(isKeyDirty(draft, normal)).toBe(false);
    expect(draftToKey(draft, normal.id)).not.toHaveProperty('decision');
    expect(draftToKey(draft, normal.id)).not.toHaveProperty('providerTag');
    draft.providerTag = 'low-moderation';
    expect(isKeyDirty(draft, normal)).toBe(true);
    expect(draftToKey(draft, normal.id).providerTag).toBe('low-moderation');
    const cleared = keyToDraft(tagged);
    cleared.providerTag = undefined;
    expect(isKeyDirty(cleared, tagged)).toBe(true);
    expect(draftToKey(cleared, tagged.id)).not.toHaveProperty('providerTag');
    expect(isKeyDirty({ ...emptyKeyDraft(), providerTag: 'unmoderated' }, undefined)).toBe(true);
  });
  it('detaches mixed-unit prices and tracks currency/component edits', () => {
    const key = { ...normal, models: [{ ...text, pricing: mixed }] };
    const draft = keyToDraft(key);
    expect(draft.models[0].pricing.components).not.toBe(mixed.components);
    expect(draftToKey(draft, key.id).models[0].pricing).toEqual(mixed);
    draft.models[0].pricing.components![0].amount = 0.05;
    expect(isKeyDirty(draft, key)).toBe(true);
    expect(mixed.components[0].amount).toBe(0.025);
    const other = keyToDraft(key);
    other.models[0].pricing.currency = 'CNY';
    expect(isKeyDirty(other, key)).toBe(true);
  });
  it('uses shared pricing validation for double prices, invalid currency and duplicate/empty components', () => {
    for (const pricing of [
      { ...mixed, inputPerMillion: '1' },
      { ...mixed, currency: '' },
      { ...mixed, currency: 'usd' },
      { ...mixed, components: [mixed.components[0], mixed.components[0]] },
      { ...mixed, components: [] },
    ]) {
      const draft = keyToDraft(normal);
      draft.models[0].pricing = { ...emptyModelPricing(), ...pricing };
      expect(findKeyDraftIssue(draft)).toMatchObject({
        key: 'settings.modelPricingInvalid',
        issues: expect.any(Array),
      });
    }
  });
  it('rejects capability mixing and invalid backend endpoints/executables', () => {
    expect(
      findKeyDraftIssue({ ...keyToDraft(normal), models: keyToDraft(hosted).models }),
    ).toMatchObject({ key: 'settings.decisionModelInvalid' });
    expect(
      findKeyDraftIssue({ ...keyToDraft(hosted), models: keyToDraft(normal).models }, hosted),
    ).toMatchObject({ key: 'settings.decisionModelInvalid' });
    for (const decision of [
      { backend: 'google-decisions' as const, endpoint: 'http://external.invalid/api' },
      { backend: 'llama-systemone' as const, endpoint: 'http://external.invalid/api' },
      { backend: 'google-decisions' as const, endpoint: 'https://judge.invalid/api?secret=value' },
      { backend: 'semif' as const, executable: '' },
    ])
      expect(findKeyDraftIssue({ ...keyToDraft(hosted), decision }, hosted)).toMatchObject({
        key: 'settings.decisionConfigInvalid',
      });
  });
  it('only reuses the empty-secret sentinel on the exact saved hosted connection', () => {
    const draft = keyToDraft(hosted);
    expect(canReuseDecisionSecret(draft, hosted)).toBe(true);
    expect(findKeyDraftIssue(draft, hosted)).toBeNull();
    expect(findKeyDraftIssue(draft)).toMatchObject({ key: 'settings.decisionApiKeyRequired' });
    const changed = {
      ...draft,
      decision: { backend: 'google-decisions' as const, endpoint: 'https://other.invalid/api' },
    };
    expect(canReuseDecisionSecret(changed, hosted)).toBe(false);
    expect(findKeyDraftIssue(changed, hosted)).toMatchObject({
      key: 'settings.decisionApiKeyRequired',
    });
  });
  it('clears secrets, incompatible transport and the old roster on kind/backend transitions', () => {
    const start = { ...keyToDraft(normal), cliExecutable: 'old-cli', streamingDisabled: true };
    expect(updateDecisionDraft(start, { decision: hosted.decision })).toMatchObject({
      protocol: 'openai-compatible',
      apiKey: '',
      baseUrl: '',
      cliExecutable: '',
      cliConfigRef: '',
      streamingDisabled: false,
      models: [],
    });
    expect(start.apiKey).toBe(normal.apiKey);
    const endpoint = updateDecisionDraft(keyToDraft({ ...hosted, apiKey: 'old-secret' }), {
      decision: { backend: 'google-decisions', endpoint: 'https://new.invalid/api' },
    });
    expect(endpoint.apiKey).toBe('');
    expect(updateDecisionDraft(endpoint, { apiKey: 'explicit-new' }).apiKey).toBe('explicit-new');
    expect(
      updateDecisionDraft(keyToDraft(hosted), {
        decision: { backend: 'semif', executable: 'owned-semif' },
        apiKey: 'must-clear',
      }).apiKey,
    ).toBe('');
    expect(updateDecisionDraft(keyToDraft(hosted), { decision: undefined })).toMatchObject({
      apiKey: '',
      models: [],
    });
  });
});

describe('enhanced settings schema and immutable form state', () => {
  it('reads disabled defaults without modifying a legacy config', () => {
    const legacy = { keys: [normal] };
    expect(enhancedGenerationDraft(legacy)).toMatchObject({
      manualEnabled: false,
      sexAuto: { enabled: false, threshold: 'S4' },
      violenceAuto: { enabled: false, threshold: 'V3' },
      taggedRetry: { enabled: false },
      tvdModel: { mode: 'original' },
    });
    expect(legacy).not.toHaveProperty('enhancedGeneration');
    expect(validateEnhancedGenerationDraft(legacy, undefined)).toEqual({
      ok: true,
      value: undefined,
      issues: [],
    });
  });
  it('uses shared schema and reference issues for independent judges and ordered tagged queues', () => {
    const current = config();
    expect(validateEnhancedGenerationDraft(current, current.enhancedGeneration).ok).toBe(true);
    for (const value of [
      { ...enhanced(), evaluator: undefined },
      { ...enhanced(), sexAuto: { enabled: true, threshold: 'S4' } },
      { ...enhanced(), evaluator: { keyId: normal.id, modelId: text.id } },
      {
        ...enhanced(),
        taggedRetry: { enabled: true, models: [{ keyId: normal.id, modelId: text.id }] },
      },
      { ...enhanced(), tvdModel: { mode: 'tagged', models: [] } },
      { ...enhanced(), sexAuto: { enabled: false, threshold: 'S4', invented: true } },
    ])
      expect(validateEnhancedGenerationDraft(current, value)).toMatchObject({
        ok: false,
        issues: expect.any(Array),
      });
  });
  it('keeps eligible decision, tagged and text option sets separate', () => {
    expect(buildEnhancedModelOptions(config(), 'decision').map((x) => x.ref)).toEqual([
      { keyId: hosted.id, modelId: judge.id },
    ]);
    expect(buildEnhancedModelOptions(config(), 'tagged').map((x) => x.ref)).toEqual([
      { keyId: tagged.id, modelId: text.id },
    ]);
    expect(buildEnhancedModelOptions(config(), 'text')).toHaveLength(2);
    expect(
      buildEnhancedModelOptions(
        { keys: [{ ...hosted, models: [{ ...judge, enabled: false }] }] },
        'decision',
      ),
    ).toEqual([]);
    expect(retrievalModelKeys([hosted], 'vision', {})).toEqual([]);
  });
  it('does not mutate previous settings or a frozen native capture', () => {
    const previous = config(),
      capture = structuredClone(previous.enhancedGeneration);
    Object.freeze(previous);
    const draft = enhancedGenerationDraft(previous);
    draft.sexAuto.threshold = 'S2';
    const next = withEnhancedGeneration(previous, draft);
    draft.sexAuto.threshold = 'S1';
    expect(previous.enhancedGeneration).toEqual(capture);
    expect(next.enhancedGeneration!.sexAuto.threshold).toBe('S2');
    expect(next.keys).toBe(previous.keys);
    expect(next.taskModels).toBe(previous.taskModels);
    const reset = withEnhancedGeneration(next, undefined);
    expect(reset.enhancedGeneration).toEqual(DEFAULT_ENHANCED_GENERATION_CONFIG);
    expect(next.enhancedGeneration!.sexAuto.threshold).toBe('S2');
    expect(previous.enhancedGeneration).toEqual(capture);
  });
});

describe('real hook edit and save boundaries', () => {
  it('sends explicit all-off settings through roles save because IPC omission preserves saved settings', async () => {
    const previous = config();
    const save = vi.fn(async (value: ModelConfig) => {
      const payload = modelConfigSaveSchema.parse(JSON.parse(JSON.stringify(value)));
      expect(payload).toHaveProperty('enhancedGeneration', DEFAULT_ENHANCED_GENERATION_CONFIG);
    });
    const { result } = renderHook(() => useRolesSave(t, save));
    const reset = withEnhancedGeneration(previous, undefined);
    await act(async () => expect(await result.current(reset, previous)).toBe(true));
    expect(save).toHaveBeenCalledExactlyOnceWith(reset);
    expect(previous.enhancedGeneration!.manualEnabled).toBe(true);
  });
  it('preserves tag, decision, mixed pricing and enhanced settings through applyDraft', async () => {
    const initial = config(),
      save = vi.fn(async (value: ModelConfig) => {
        modelConfigSaveSchema.parse(value);
      });
    const { result } = renderHook(() =>
      useModelLibrary({ modelConfig: initial, setModelConfig: save, t }),
    );
    act(() => result.current.selectKey(hosted));
    act(() => result.current.updateDraft({ providerTag: 'low-moderation' }));
    act(() =>
      result.current.updateModelEntry(0, {
        alias: 'Edited judge',
        pricing: { ...emptyModelPricing(), ...mixed },
      }),
    );
    await act(async () => {
      expect(await result.current.applyDraft()).toBe(true);
    });
    const saved = save.mock.calls[0][0];
    expect(saved.enhancedGeneration).toEqual(initial.enhancedGeneration);
    expect(saved.taskModels).toEqual(initial.taskModels);
    expect(saved.keys[1]).toMatchObject({
      providerTag: 'low-moderation',
      decision: hosted.decision,
      models: [{ id: judge.id, alias: 'Edited judge', capability: 'decision', pricing: mixed }],
    });
    expect(saved.keys[1]).not.toHaveProperty('baseUrl');
    expect(result.current.draft.models[0].pricing.components).toEqual(mixed.components);
  });
  it('creates a dedicated connection with an explicitly authored manual model ID through the same save path', async () => {
    const save = vi.fn(async (value: ModelConfig) => {
      modelConfigSaveSchema.parse(value);
    });
    const { result } = renderHook(() =>
      useModelLibrary({ modelConfig: config(), setModelConfig: save, t }),
    );
    act(() => result.current.startNewKey());
    act(() =>
      result.current.updateDraft({
        name: 'Manual judge',
        decision: { backend: 'llama-systemone', endpoint: 'http://localhost:9000/api' },
        models: [{ ...keyToDraft(hosted).models[0], id: 'author-entered-id' }],
      }),
    );
    await act(async () => {
      expect(await result.current.applyDraft()).toBe(true);
    });
    expect(save.mock.calls[0][0].keys.at(-1)).toMatchObject({
      protocol: 'openai-compatible',
      decision: { backend: 'llama-systemone' },
      models: [{ id: 'author-entered-id', capability: 'decision' }],
    });
    expect(fake.remote).not.toHaveBeenCalled();
  });
  it('never sends Decision discovery to the existing HTTP, CLI or ChatGPT endpoints', async () => {
    const { result } = renderHook(() =>
      useModelLibrary({ modelConfig: config(), setModelConfig: vi.fn(), t }),
    );
    act(() => result.current.selectKey(hosted));
    await act(async () => result.current.refreshModels());
    expect(result.current.refreshError).toBe('settings.decisionManualModelsOnly');
    for (const fn of [fake.remote, fake.cli, fake.codex, fake.chatgpt])
      expect(fn).not.toHaveBeenCalled();
  });
  it('preflights enhanced references when a provider edit or deletion would invalidate them', async () => {
    const save = vi.fn(),
      { result } = renderHook(() =>
        useModelLibrary({ modelConfig: config(), setModelConfig: save, t }),
      );
    act(() => result.current.selectKey(tagged));
    act(() => result.current.updateDraft({ providerTag: undefined }));
    await act(async () => {
      expect(await result.current.applyDraft()).toBe(false);
    });
    expect(result.current.saveError).toBe('modelRoles.enhancedGenerationInvalid');
    act(() => result.current.requestDelete(hosted.id));
    await act(async () => result.current.confirmDelete());
    expect(save).not.toHaveBeenCalled();
    expect(result.current.pendingDeleteId).toBe(hosted.id);
  });
  it('discards a pending HTTP result after switching into a Decision connection', async () => {
    let finish!: (models: unknown[]) => void;
    fake.remote.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const { result } = renderHook(() =>
      useModelLibrary({ modelConfig: { keys: [normal] }, setModelConfig: vi.fn(), t }),
    );
    act(() => result.current.selectKey(normal));
    let refresh!: Promise<void>;
    act(() => {
      refresh = result.current.refreshModels();
    });
    act(() => result.current.updateDraft({ decision: hosted.decision }));
    await act(async () => {
      finish([{ id: 'old-http', alias: 'Old', capability: 'text' }]);
      await refresh;
    });
    expect(result.current.draft.decision).toEqual(hosted.decision);
    expect(result.current.draft.models).toEqual([]);
    expect(result.current.remoteModels).toEqual([]);
  });
  it('locks capability and blocks changed identities from inheriting an empty secret', async () => {
    const save = vi.fn(),
      { result } = renderHook(() =>
        useModelLibrary({ modelConfig: { keys: [hosted] }, setModelConfig: save, t }),
      );
    act(() => result.current.selectKey(hosted));
    act(() =>
      result.current.updateModelEntry(0, { capability: 'text', extraBody: '{"chat":true}' }),
    );
    expect(result.current.draft.models[0]).toMatchObject({ capability: 'decision', extraBody: '' });
    act(() =>
      result.current.updateDraft({
        decision: { backend: 'google-decisions', endpoint: 'https://changed.invalid/api' },
      }),
    );
    await act(async () => {
      expect(await result.current.applyDraft()).toBe(false);
    });
    expect(result.current.saveError).toBe('settings.decisionApiKeyRequired');
    expect(save).not.toHaveBeenCalled();
  });
  it('validates enhanced settings before the existing roles save callback', async () => {
    const previous = config(),
      save = vi.fn<(value: ModelConfig) => Promise<void>>().mockResolvedValue();
    const { result } = renderHook(() => useRolesSave(t, save));
    await act(async () =>
      expect(
        await result.current(
          withEnhancedGeneration(previous, { ...enhanced(), evaluator: undefined }),
          previous,
        ),
      ).toBe(false),
    );
    expect(save).not.toHaveBeenCalled();
    expect(fake.toast).toHaveBeenCalledWith('modelRoles.enhancedGenerationInvalid', 'error');
    const next = withEnhancedGeneration(previous, {
      ...enhanced(),
      classifier: { keyId: hosted.id, modelId: judge.id },
      sexAuto: { enabled: true, threshold: 'S3' },
    });
    await act(async () => expect(await result.current(next, previous)).toBe(true));
    expect(save).toHaveBeenCalledWith(next);
  });
  it('retains conditional rollback without overwriting a newer enhanced setting', async () => {
    const previous = config(),
      next = withEnhancedGeneration(previous, { ...enhanced(), manualEnabled: false });
    const newer = withEnhancedGeneration(next, {
      ...enhanced(),
      sexAuto: { enabled: false, threshold: 'S1' },
    });
    const save = vi.fn(async () => {
      fake.state.modelConfig = newer;
      throw new Error('synthetic-save-error');
    });
    const { result } = renderHook(() => useRolesSave(t, save));
    await act(async () => expect(await result.current(next, previous)).toBe(false));
    expect(fake.state.modelConfig).toBe(newer);
    const reject = vi.fn(async (value: ModelConfig) => {
      fake.state.modelConfig = value;
      throw new Error('synthetic-save-error');
    });
    const second = renderHook(() => useRolesSave(t, reject));
    await act(async () => expect(await second.result.current(next, previous)).toBe(false));
    expect(fake.state.modelConfig).toBe(previous);
  });
});
