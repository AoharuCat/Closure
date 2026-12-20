import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiKeyEntry, ModelConfig } from '@closure/shared-contracts';
import { AgentInput } from '../src/features/agent-panel/AgentInput';
import { evaluateLocalOnlySendReadiness } from '../src/features/agent-panel/composer/localOnly';
import { checkLocalOnlyStoreSend } from '../src/shared/model/localOnlyReadiness';
import { useAppStore } from '../src/shared/store/appStore';
import { useToastStore } from '../src/shared/store/toastStore';
import { translate } from '../src/shared/i18n/useI18n';

const realSendAgentMessage = useAppStore.getState().sendAgentMessage;

const localKey: ApiKeyEntry = {
  id: 'local-key',
  name: 'LocalBox',
  protocol: 'openai-compatible',
  baseUrl: 'http://127.0.0.1:11434/v1',
  apiKey: '',
  models: [{ id: 'local-model', alias: 'Local Model', capability: 'text', enabled: true }],
};
const cloudKey: ApiKeyEntry = {
  id: 'cloud-key',
  name: 'CloudBox',
  protocol: 'openai-compatible',
  baseUrl: 'https://api.example.com/v1',
  apiKey: 'secret',
  models: [{ id: 'cloud-model', alias: 'Cloud Model', capability: 'text', enabled: true }],
};

function localConfig(overrides: Partial<ModelConfig> = {}): ModelConfig {
  return {
    keys: [localKey],
    taskModels: { dialogue: { keyId: 'local-key', modelId: 'local-model' } },
    ...overrides,
  };
}

function cloudConfig(overrides: Partial<ModelConfig> = {}): ModelConfig {
  return {
    keys: [cloudKey],
    taskModels: { dialogue: { keyId: 'cloud-key', modelId: 'cloud-model' } },
    ...overrides,
  };
}

function seedStore(overrides: Record<string, unknown> = {}) {
  useAppStore.getState().resetAgentForProjectSwitch();
  useAppStore.setState({
    currentProject: { projectId: 'p1', name: 'Cold City', path: 'I:/echo/project', type: 'novel' },
  } as any);
  useAppStore.setState({
    resolvedLocale: 'en-US',
    agentSessionId: 'session-1',
    activeSessionRunning: false,
    agentViewReadonly: false,
    sessionSwitching: false,
    agentRunStates: {},
    agentError: null,
    agentMessages: [],
    novelChapters: [],
    openFiles: [],
    pendingAttachments: [],
    attachmentUploadStates: {},
    pendingQuestionsBySession: {},
    pendingPassageResolveBySession: {},
    pendingToolConfirmBySession: {},
    contextUsageBySession: {},
    draftPreset: null,
    creativeFields: { creative_preferences: { localModelOnly: true } },
    ...overrides,
  } as any);
}

function textarea(): HTMLTextAreaElement {
  return screen.getByPlaceholderText(/Ask Closure/) as HTMLTextAreaElement;
}

beforeEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  useToastStore.setState({ toasts: [] });
  (window as any).closureDesktop = {
    agent: { abortAgentRun: vi.fn() },
    settings: { listTaskPresets: vi.fn().mockResolvedValue([]) },
  };
});

afterEach(() => {
  cleanup();
});

describe('AgentInput local-only send preflight', () => {
  it('blocks a non-local custom config before clearing text, sends nothing and shows a toast', async () => {
    const sendAgentMessage = vi.fn(async () => true);
    seedStore({ modelConfig: cloudConfig(), sendAgentMessage });
    render(<AgentInput />);

    await userEvent.type(textarea(), 'keep this draft');
    await userEvent.keyboard('{Enter}');

    await waitFor(() => expect(useToastStore.getState().toasts).toHaveLength(1));
    expect(useToastStore.getState().toasts[0]).toMatchObject({
      message: translate('en-US', 'agent.localOnlyInvalidConfig'),
      level: 'warning',
    });
    expect(sendAgentMessage).not.toHaveBeenCalled();
    expect(textarea().value).toBe('keep this draft');
  });

  it('blocks a stale active preset without local flag and preserves the draft', async () => {
    const sendAgentMessage = vi.fn(async () => true);
    const listTaskPresets = vi
      .fn()
      .mockResolvedValue([{ name: 'cloud-preset', slotCount: 2, hasFallbacks: false }]);
    (window as any).closureDesktop.settings.listTaskPresets = listTaskPresets;
    seedStore({
      modelConfig: localConfig({ activePreset: 'cloud-preset' }),
      sendAgentMessage,
    });
    render(<AgentInput />);

    await userEvent.type(textarea(), 'draft for cloud preset');
    await userEvent.keyboard('{Enter}');

    await waitFor(() => expect(useToastStore.getState().toasts).toHaveLength(1));
    expect(listTaskPresets).toHaveBeenCalled();
    expect(useToastStore.getState().toasts[0]?.message).toBe(
      translate('en-US', 'agent.localOnlySendBlocked'),
    );
    expect(sendAgentMessage).not.toHaveBeenCalled();
    expect(textarea().value).toBe('draft for cloud preset');
  });

  it('sends normally when the active preset is still local', async () => {
    const sendAgentMessage = vi.fn(async () => true);
    const listTaskPresets = vi
      .fn()
      .mockResolvedValue([{ name: 'local-preset', slotCount: 2, hasFallbacks: true, local: true }]);
    (window as any).closureDesktop.settings.listTaskPresets = listTaskPresets;
    seedStore({
      modelConfig: localConfig({ activePreset: 'local-preset' }),
      sendAgentMessage,
    });
    render(<AgentInput />);

    await userEvent.type(textarea(), 'hello local');
    await userEvent.keyboard('{Enter}');

    await waitFor(() => expect(sendAgentMessage).toHaveBeenCalledWith('hello local'));
    await waitFor(() => expect(textarea().value).toBe(''));
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });

  it('sends normally with a valid custom local config without reading presets', async () => {
    const sendAgentMessage = vi.fn(async () => true);
    seedStore({ modelConfig: localConfig(), sendAgentMessage });
    render(<AgentInput />);

    await userEvent.type(textarea(), 'custom local send');
    await userEvent.keyboard('{Enter}');

    await waitFor(() => expect(sendAgentMessage).toHaveBeenCalledWith('custom local send'));
    expect((window as any).closureDesktop.settings.listTaskPresets).not.toHaveBeenCalled();
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });

  it('requires an enabled local text model even when the dialogue slot points to local', async () => {
    const imageOnlyConfig: ModelConfig = {
      keys: [
        {
          ...localKey,
          models: [{ id: 'local-image', alias: 'Local Image', capability: 'image', enabled: true }],
        },
      ],
      taskModels: { dialogue: { keyId: 'local-key', modelId: 'local-image' } },
    };
    expect(await evaluateLocalOnlySendReadiness(imageOnlyConfig)).toEqual({
      ok: false,
      messageKey: 'agent.localOnlyInvalidConfig',
    });
    expect(
      await evaluateLocalOnlySendReadiness(
        localConfig({ activePreset: 'missing-preset' }),
        async () => null,
      ),
    ).toEqual({ ok: false, messageKey: 'agent.localOnlySendBlocked' });
  });

  it('re-validates the dialogue slot under a local-marked preset but ignores cloud fallbacks (filtered at dispatch)', async () => {
    const localPreset = async () => [
      { name: 'local-preset', slotCount: 1, hasFallbacks: false, local: true },
    ];
    expect(
      await evaluateLocalOnlySendReadiness(
        {
          keys: [localKey, cloudKey],
          activePreset: 'local-preset',
          taskModels: { dialogue: { keyId: 'cloud-key', modelId: 'cloud-model' } },
        },
        localPreset,
      ),
    ).toEqual({ ok: false, messageKey: 'agent.localOnlyInvalidConfig' });
    expect(
      await evaluateLocalOnlySendReadiness(
        {
          keys: [localKey, cloudKey],
          taskModels: {
            dialogue: {
              keyId: 'local-key',
              modelId: 'local-model',
              fallbacks: [{ keyId: 'cloud-key', modelId: 'cloud-model' }],
            },
          },
        },
        localPreset,
      ),
    ).toEqual({ ok: true });
  });

  it('allows sending when non-dialogue slots (image, embedding, writer-draft) are cloud and dialogue is local', async () => {
    const cloudMediaKey: ApiKeyEntry = {
      ...cloudKey,
      models: [
        ...cloudKey.models,
        { id: 'cloud-image', alias: 'Cloud Image', capability: 'image', enabled: true },
        { id: 'cloud-embed', alias: 'Cloud Embed', capability: 'embedding', enabled: true },
      ],
    };
    const mixedConfig: ModelConfig = {
      keys: [localKey, cloudMediaKey],
      visionModel: { keyId: 'cloud-key', modelId: 'cloud-image' },
      embeddingModel: { keyId: 'cloud-key', modelId: 'cloud-embed' },
      taskModels: {
        dialogue: { keyId: 'local-key', modelId: 'local-model' },
        'writer-draft': { keyId: 'cloud-key', modelId: 'cloud-model' },
        ...({ image: { keyId: 'cloud-key', modelId: 'cloud-image' } } as Record<string, unknown>),
      } as ModelConfig['taskModels'],
    };
    const localPreset = async () => [
      { name: 'local-preset', slotCount: 2, hasFallbacks: false, local: true },
    ];

    expect(await evaluateLocalOnlySendReadiness(mixedConfig)).toEqual({ ok: true });
    expect(
      await evaluateLocalOnlySendReadiness(
        { ...mixedConfig, activePreset: 'local-preset' },
        localPreset,
      ),
    ).toEqual({ ok: true });
    expect(
      await evaluateLocalOnlySendReadiness({
        keys: [localKey, cloudMediaKey],
        taskModels: { 'writer-draft': { keyId: 'cloud-key', modelId: 'cloud-model' } },
      }),
    ).toEqual({ ok: true });
    expect(
      checkLocalOnlyStoreSend({
        creativeFields: { creative_preferences: { localModelOnly: true } },
        modelConfig: mixedConfig,
        resolvedLocale: 'en-US',
      }),
    ).toBe(true);
    expect(useToastStore.getState().toasts).toHaveLength(0);

    const sendAgentMessage = vi.fn(async () => true);
    seedStore({ modelConfig: mixedConfig, sendAgentMessage });
    render(<AgentInput />);

    await userEvent.type(textarea(), 'send with cloud image slot');
    await userEvent.keyboard('{Enter}');

    await waitFor(() =>
      expect(sendAgentMessage).toHaveBeenCalledWith('send with cloud image slot'),
    );
    await waitFor(() => expect(textarea().value).toBe(''));
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });

  it('drops the send when the session switches while the preflight is pending', async () => {
    const sendAgentMessage = vi.fn(async () => true);
    let releasePresets: (value: unknown) => void = () => {};
    (window as any).closureDesktop.settings.listTaskPresets = vi.fn(
      () =>
        new Promise((resolve) => {
          releasePresets = resolve;
        }),
    );
    seedStore({ modelConfig: localConfig({ activePreset: 'local-preset' }), sendAgentMessage });
    render(<AgentInput />);

    await userEvent.type(textarea(), 'raced draft');
    await userEvent.keyboard('{Enter}');
    await waitFor(() =>
      expect((window as any).closureDesktop.settings.listTaskPresets).toHaveBeenCalled(),
    );
    act(() => {
      useAppStore.setState({ agentSessionId: 'session-2' } as any);
    });
    await act(async () => {
      releasePresets([{ name: 'local-preset', slotCount: 1, hasFallbacks: false, local: true }]);
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sendAgentMessage).not.toHaveBeenCalled();
  });

  it('store sendAgentMessage refuses a non-local config for a local-only project', async () => {
    seedStore({ modelConfig: cloudConfig(), sendAgentMessage: realSendAgentMessage });
    await expect(useAppStore.getState().sendAgentMessage('programmatic')).resolves.toBe(false);
    expect(useToastStore.getState().toasts[0]).toMatchObject({
      message: translate('en-US', 'agent.localOnlyInvalidConfig'),
      level: 'warning',
    });
  });

  it('writes the project local-only switch through updateField and preserves other preferences', async () => {
    const originalUpdateField = useAppStore.getState().updateField;
    const updateField = vi.fn((field, data) => originalUpdateField(field, data));
    seedStore({
      modelConfig: localConfig(),
      creativeFields: { creative_preferences: { outline_depth: 'skeleton' } },
    });
    useAppStore.setState({ updateField } as any);
    render(<AgentInput />);

    await userEvent.click(document.querySelector('.composer-model-trigger') as HTMLElement);
    const localSwitch = await screen.findByRole('switch', {
      name: translate('en-US', 'agent.composerProjectLocalOnly'),
    });
    await userEvent.click(localSwitch);

    await waitFor(() =>
      expect(updateField).toHaveBeenCalledWith('creative_preferences', {
        outline_depth: 'skeleton',
        localModelOnly: true,
      }),
    );
    expect(useAppStore.getState().creativeFields.creative_preferences).toEqual({
      outline_depth: 'skeleton',
      localModelOnly: true,
    });

    await userEvent.click(
      screen.getByRole('switch', { name: translate('en-US', 'agent.composerProjectLocalOnly') }),
    );
    await waitFor(() =>
      expect(updateField).toHaveBeenLastCalledWith('creative_preferences', {
        outline_depth: 'skeleton',
        localModelOnly: false,
      }),
    );
    expect(useAppStore.getState().creativeFields.creative_preferences).toEqual({
      outline_depth: 'skeleton',
      localModelOnly: false,
    });
  });
});
