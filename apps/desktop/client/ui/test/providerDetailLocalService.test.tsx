import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiKeyEntry, ModelConfig, ModelProtocol } from '@closure/shared-contracts';
import { ModelSettingsPage } from '../src/features/model-settings/ModelSettingsPage';
import { LocalServiceSetting } from '../src/features/model-settings/LocalServiceSetting';
import { useModelLibrary } from '../src/features/model-settings/useModelLibrary';
import { translate } from '../src/shared/i18n/useI18n';
import {
  draftToKey,
  emptyKeyDraft,
  findKeyDraftIssue,
  isKeyDirty,
  keyToDraft,
} from '../src/features/model-settings/utils';
import {
  __resetAntigravityAutoProvisionForTest,
  clearAntigravityAutoProvisionDismissed,
} from '../src/features/model-settings/useAntigravityAutoProvision';
import { useAppStore } from '../src/shared/store/appStore';
import { useConfirmStore } from '../src/shared/store/confirmStore';

const tFake = (key: string) => key;
const tZh = (key: string, vars?: Record<string, string | number>): string =>
  translate('zh-CN', key, vars);

const baseKey: ApiKeyEntry = {
  id: 'key_001',
  name: 'GPT-4o',
  protocol: 'openai-compatible',
  baseUrl: 'https://api.openai.com',
  apiKey: '',
  models: [{ id: 'gpt-4o', alias: 'GPT-4o Omni', capability: 'text', enabled: true }],
};

function providerCard(name: string): HTMLElement {
  return screen.getByRole('button', { name: new RegExp(`^${name}`) });
}

async function openAdvanced(name: string) {
  await userEvent.click(providerCard(name));
  await userEvent.click(screen.getByRole('button', { name: /settings\.advancedSettings/ }));
}

beforeEach(() => {
  useAppStore.setState({ outputEntries: [], appendOutputEntry: vi.fn() } as any);
  useConfirmStore.getState().resolveConfirm(false);
  (window as any).closureDesktop = {
    models: {
      listRemoteModels: vi
        .fn()
        .mockResolvedValue([{ id: 'gpt-4o', capability: 'text', alias: 'GPT-4o Omni' }]),
      listCliModels: vi.fn().mockResolvedValue({
        ok: true,
        resolvedExecutable: 'C:/agy/bin/agy.exe',
        models: [],
      }),
      discoverCliProvider: vi.fn(async () => ({
        protocol: 'codex-cli',
        status: 'unavailable',
        checkedAt: 1,
        models: [],
      })),
      getCliBridgeConsent: vi.fn(async (protocol: string) => ({
        protocol,
        state: 'missing-consent',
        conflicts: [],
      })),
    },
  };
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  clearAntigravityAutoProvisionDismissed();
  __resetAntigravityAutoProvisionForTest();
  useConfirmStore.getState().resolveConfirm(false);
});

describe('ProviderDetail local service setting', () => {
  it('shows the local service switch for an HTTP-compatible provider and saves localService: true', async () => {
    const setModelConfig = vi.fn().mockResolvedValue(undefined);
    render(
      <ModelSettingsPage
        t={tFake}
        modelConfig={{ keys: [baseKey] }}
        setModelConfig={setModelConfig}
      />,
    );

    await openAdvanced('GPT-4o');
    expect(screen.getByText('settings.localServiceLabel')).toBeInTheDocument();
    expect(screen.getByText('settings.localServiceHint')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('switch', { name: 'settings.localServiceLabel' }));
    const saveButton = screen.getByRole('button', { name: 'settings.applyChanges' });
    await waitFor(() => expect(saveButton).not.toBeDisabled());
    await userEvent.click(saveButton);

    await waitFor(() => expect(setModelConfig).toHaveBeenCalled());
    const arg = setModelConfig.mock.calls[0]![0] as ModelConfig;
    expect(arg.keys[0]!.localService).toBe(true);
    expect(arg.keys[0]!.baseUrl).toBe(baseKey.baseUrl);
    expect(arg.keys[0]!.models).toEqual(baseKey.models);
  });

  it('shows the switch for anthropic-compatible providers and clears the flag when unchecked', async () => {
    const anthropicKey: ApiKeyEntry = {
      ...baseKey,
      id: 'key_002',
      name: 'Claude Local',
      protocol: 'anthropic-compatible',
      baseUrl: 'https://api.anthropic.com',
      localService: true,
    };
    const setModelConfig = vi.fn().mockResolvedValue(undefined);
    render(
      <ModelSettingsPage
        t={tFake}
        modelConfig={{ keys: [anthropicKey] }}
        setModelConfig={setModelConfig}
      />,
    );

    await openAdvanced('Claude Local');
    const toggle = await screen.findByRole('switch', { name: 'settings.localServiceLabel' });
    expect(toggle).toBeChecked();
    await userEvent.click(toggle);
    expect(toggle).not.toBeChecked();

    const saveButton = screen.getByRole('button', { name: 'settings.applyChanges' });
    await waitFor(() => expect(saveButton).not.toBeDisabled());
    await userEvent.click(saveButton);

    await waitFor(() => expect(setModelConfig).toHaveBeenCalled());
    const arg = setModelConfig.mock.calls[0]![0] as ModelConfig;
    expect(arg.keys[0]!.localService).toBe(false);
    expect(arg.keys[0]!.models).toEqual(anthropicKey.models);
  });

  it('saves a keyless remote-host provider when it is declared as a local service', () => {
    const draft = {
      ...emptyKeyDraft(),
      name: 'LAN Ollama',
      protocol: 'openai-compatible' as const,
      baseUrl: 'http://192.168.1.20:11434/v1',
      models: [],
    };
    expect(findKeyDraftIssue(draft, undefined)).toEqual({
      key: 'settings.remoteApiKeyRequired',
    });
    expect(findKeyDraftIssue({ ...draft, localService: true }, undefined)).toBeNull();
    const saved = draftToKey({ ...draft, localService: true }, 'key_009');
    expect(saved.localService).toBe(true);
    expect(saved.apiKey).toBe('');
  });

  it('never renders or serializes localService for non-HTTP-compatible protocols', () => {
    const onChange = vi.fn();
    const nonLocalProtocols: ModelProtocol[] = [
      'google-generative-ai',
      'google-studio',
      'google-vertex',
      'openai-chatgpt',
      'codex-cli',
      'antigravity-cli',
      'claude-code-cli',
    ];
    for (const protocol of nonLocalProtocols) {
      const { container, unmount } = render(
        <LocalServiceSetting
          draft={{ ...emptyKeyDraft(), protocol, localService: true }}
          onChange={onChange}
          t={tFake}
        />,
      );
      expect(container).toBeEmptyDOMElement();
      unmount();
      const saved = draftToKey({ ...keyToDraft(baseKey), protocol, localService: true }, 'key_001');
      expect(saved).not.toHaveProperty('localService');
    }
  });

  it('round-trips localService through the key draft and detects it as dirty', () => {
    const draft = keyToDraft(baseKey);
    expect(draft.localService).toBe(false);
    expect(isKeyDirty(draft, baseKey)).toBe(false);
    expect(isKeyDirty({ ...draft, localService: true }, baseKey)).toBe(true);

    const saved: ApiKeyEntry = { ...baseKey, localService: true };
    expect(keyToDraft(saved).localService).toBe(true);
    expect(draftToKey(keyToDraft(saved), saved.id).localService).toBe(true);
  });

  it('allows refreshModels for keyless LAN openai-compatible and anthropic-compatible drafts with localService: true', async () => {
    const listRemoteModels = vi
      .fn()
      .mockResolvedValueOnce([{ id: 'qwen2.5:14b', capability: 'text', alias: 'Qwen 2.5 14B' }])
      .mockResolvedValueOnce([
        { id: 'claude-local-proxy', capability: 'text', alias: 'Claude Local Proxy' },
      ]);
    (window as any).closureDesktop.models.listRemoteModels = listRemoteModels;

    const { result } = renderHook(() =>
      useModelLibrary({
        modelConfig: { keys: [] },
        setModelConfig: vi.fn().mockResolvedValue(undefined),
        t: tFake,
      }),
    );

    act(() => {
      result.current.startNewKey('openai-compatible');
      result.current.updateDraft({
        name: 'LAN Ollama',
        baseUrl: 'http://192.168.1.50:11434/v1',
        apiKey: '',
        localService: true,
      });
    });

    await act(async () => {
      await result.current.refreshModels();
    });

    expect(result.current.refreshError).toBeNull();
    expect(listRemoteModels).toHaveBeenNthCalledWith(1, {
      protocol: 'openai-compatible',
      apiKey: '',
      baseUrl: 'http://192.168.1.50:11434/v1',
      localService: true,
    });
    expect(result.current.draft.models.map((m) => m.id)).toEqual(['qwen2.5:14b']);

    act(() => {
      result.current.startNewKey('anthropic-compatible');
      result.current.updateDraft({
        name: 'LAN Anthropic',
        baseUrl: 'http://192.168.1.50:11434',
        apiKey: '',
        localService: true,
      });
    });

    await act(async () => {
      await result.current.refreshModels();
    });

    expect(result.current.refreshError).toBeNull();
    expect(listRemoteModels).toHaveBeenNthCalledWith(2, {
      protocol: 'anthropic-compatible',
      apiKey: '',
      baseUrl: 'http://192.168.1.50:11434',
      localService: true,
    });
    expect(result.current.draft.models.map((m) => m.id)).toEqual(['claude-local-proxy']);
  });

  it('rejects keyless cloud refreshModels when localService is false and clears the error once enabled', async () => {
    const listRemoteModels = vi
      .fn()
      .mockResolvedValue([{ id: 'llama3.2:latest', capability: 'text', alias: 'Llama 3.2' }]);
    (window as any).closureDesktop.models.listRemoteModels = listRemoteModels;

    const { result } = renderHook(() =>
      useModelLibrary({
        modelConfig: { keys: [] },
        setModelConfig: vi.fn().mockResolvedValue(undefined),
        t: tFake,
      }),
    );

    act(() => {
      result.current.startNewKey('openai-compatible');
      result.current.updateDraft({
        name: 'Cloud Without Key',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: '',
        localService: false,
      });
    });

    await act(async () => {
      await result.current.refreshModels();
    });

    expect(result.current.refreshError).toBe('settings.missingUrlOrKey');
    expect(listRemoteModels).not.toHaveBeenCalled();

    act(() => {
      result.current.updateDraft({
        baseUrl: 'http://192.168.1.50:11434/v1',
        localService: true,
      });
    });
    expect(result.current.refreshError).toBeNull();

    await act(async () => {
      await result.current.refreshModels();
    });
    expect(listRemoteModels).toHaveBeenCalledTimes(1);
    expect(result.current.refreshError).toBeNull();
  });

  it('forwards localService overrides on keyId refreshModels when editing a saved LAN provider', async () => {
    const listRemoteModels = vi
      .fn()
      .mockResolvedValue([{ id: 'qwen2.5:14b', capability: 'text', alias: 'Qwen 2.5 14B' }]);
    (window as any).closureDesktop.models.listRemoteModels = listRemoteModels;

    const savedLanKey: ApiKeyEntry = {
      id: 'key_lan',
      name: 'LAN Ollama',
      protocol: 'openai-compatible',
      baseUrl: 'http://192.168.1.50:11434/v1',
      apiKey: '',
      localService: true,
      models: [{ id: 'qwen2.5:14b', alias: 'Qwen 2.5 14B', capability: 'text', enabled: true }],
    };

    const { result } = renderHook(() =>
      useModelLibrary({
        modelConfig: { keys: [savedLanKey] },
        setModelConfig: vi.fn().mockResolvedValue(undefined),
        t: tFake,
      }),
    );

    act(() => {
      result.current.selectKey(savedLanKey);
    });
    await act(async () => {
      await result.current.refreshModels();
    });
    expect(listRemoteModels).toHaveBeenNthCalledWith(1, {
      keyId: 'key_lan',
      protocol: 'openai-compatible',
      baseUrl: 'http://192.168.1.50:11434/v1',
      customHeaders: {},
      verifySsl: false,
      localService: true,
    });

    act(() => {
      result.current.updateDraft({ localService: false });
    });
    await act(async () => {
      await result.current.refreshModels();
    });
    expect(listRemoteModels).toHaveBeenNthCalledWith(2, {
      keyId: 'key_lan',
      protocol: 'openai-compatible',
      baseUrl: 'http://192.168.1.50:11434/v1',
      customHeaders: {},
      verifySsl: false,
      localService: false,
    });
  });
});

describe('ProviderDetail manual custom model ID entry (Issue #9)', () => {
  it('adds a custom model after /models refresh fails, defaults to enabled, and preserves it on later refresh', async () => {
    const listRemoteModels = vi
      .fn()
      .mockRejectedValueOnce(new Error('404 Not Found'))
      .mockResolvedValueOnce([{ id: 'remote-model-1', capability: 'text', alias: 'Remote 1' }]);
    (window as any).closureDesktop.models.listRemoteModels = listRemoteModels;

    const emptyHttpKey: ApiKeyEntry = {
      id: 'key_custom',
      name: 'Custom Relay',
      protocol: 'openai-compatible',
      baseUrl: 'https://relay.example.com/v1',
      apiKey: '',
      models: [],
    };
    const setModelConfig = vi.fn().mockResolvedValue(undefined);
    render(
      <ModelSettingsPage
        t={tZh}
        modelConfig={{ keys: [emptyHttpKey] }}
        setModelConfig={setModelConfig}
      />,
    );

    await userEvent.click(providerCard('Custom Relay'));
    await userEvent.click(screen.getByRole('button', { name: tZh('settings.refreshModels') }));

    const banner = await screen.findByRole('alert');
    expect(banner.textContent).toContain('404 Not Found');
    expect(banner.textContent).toContain(tZh('settings.refreshFailedManualHint'));
    await userEvent.click(
      within(banner).getByRole('button', { name: tZh('settings.manualAddModelAction') }),
    );

    const capSelect = screen.getByLabelText(
      tZh('settings.manualModelCapabilityLabel'),
    ) as HTMLSelectElement;
    expect(Array.from(capSelect.options).map((opt) => opt.value)).toEqual([
      'text',
      'image',
      'video',
      'embedding',
      'rerank',
    ]);

    await userEvent.type(
      screen.getByLabelText(tZh('settings.decisionModelIdLabel')),
      '  custom-embed-v1  ',
    );
    await userEvent.type(
      screen.getByLabelText(tZh('settings.decisionModelAliasLabel')),
      'Custom Embed',
    );
    await userEvent.selectOptions(capSelect, 'embedding');
    await userEvent.click(
      screen.getByRole('button', { name: tZh('settings.manualModelSubmitAction') }),
    );

    const row = document.querySelector('[data-model-id="custom-embed-v1"]') as HTMLElement;
    expect(row).toBeTruthy();
    expect(within(row).getByText('Custom Embed')).toBeInTheDocument();
    expect(within(row).getByText(tZh('settings.capabilityEmbedding'))).toBeInTheDocument();
    expect((row.querySelector('input[type="checkbox"]') as HTMLInputElement).checked).toBe(true);

    // Later refresh preserves manually entered model entries.
    await userEvent.click(screen.getByRole('button', { name: tZh('settings.refreshModels') }));
    await waitFor(() => expect(screen.getByText('remote-model-1')).toBeInTheDocument());
    expect(document.querySelector('[data-model-id="custom-embed-v1"]')).toBeTruthy();

    await userEvent.click(screen.getByRole('button', { name: tZh('settings.applyChanges') }));
    await waitFor(() => expect(setModelConfig).toHaveBeenCalledTimes(1));
    const saved = (setModelConfig.mock.calls[0]![0] as ModelConfig).keys[0]!;
    expect(saved.models).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'custom-embed-v1',
          alias: 'Custom Embed',
          capability: 'embedding',
          enabled: true,
        }),
      ]),
    );
  });

  it('blocks duplicate trimmed IDs and submits on non-IME Enter with ID fallback alias', async () => {
    render(
      <ModelSettingsPage
        t={tZh}
        modelConfig={{ keys: [baseKey] }}
        setModelConfig={vi.fn().mockResolvedValue(undefined)}
      />,
    );
    await userEvent.click(providerCard('GPT-4o'));
    await userEvent.click(
      screen.getByRole('button', { name: tZh('settings.manualAddModelAction') }),
    );

    const idInput = screen.getByLabelText(tZh('settings.decisionModelIdLabel'));
    await userEvent.type(idInput, ' gpt-4o ');
    await userEvent.click(
      screen.getByRole('button', { name: tZh('settings.manualModelSubmitAction') }),
    );
    expect(
      await screen.findByText(tZh('settings.decisionDuplicateModel', { id: 'gpt-4o' })),
    ).toBeInTheDocument();

    await userEvent.clear(idInput);
    await userEvent.type(idInput, 'my-enter-model');
    fireEvent.keyDown(idInput, { key: 'Enter', isComposing: true });
    expect(document.querySelector('[data-model-id="my-enter-model"]')).toBeNull();

    fireEvent.keyDown(idInput, { key: 'Enter', isComposing: false });
    const row = document.querySelector('[data-model-id="my-enter-model"]') as HTMLElement;
    expect(row).toBeTruthy();
    expect(within(row).getByText('my-enter-model')).toBeInTheDocument();
    expect(within(row).getByText(tZh('settings.capabilityText'))).toBeInTheDocument();
    expect((row.querySelector('input[type="checkbox"]') as HTMLInputElement).checked).toBe(true);
  });

  it('hides manual add for CLI and openai-chatgpt, and limits Google native capabilities to text', async () => {
    const cliKey: ApiKeyEntry = {
      id: 'key_cli',
      name: 'Claude CLI',
      protocol: 'claude-code-cli',
      models: [],
    };
    const chatgptKey: ApiKeyEntry = {
      id: 'key_gpt',
      name: 'ChatGPT Plan',
      protocol: 'openai-chatgpt',
      models: [],
    };
    const googleKey: ApiKeyEntry = {
      id: 'key_google',
      name: 'Google Studio',
      protocol: 'google-studio',
      baseUrl: 'https://aistudio.google.com',
      apiKey: '',
      google: { channel: 'studio-web', identity: 'default' },
      models: [],
    };
    render(
      <ModelSettingsPage
        t={tZh}
        modelConfig={{ keys: [cliKey, chatgptKey, googleKey] }}
        setModelConfig={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    await userEvent.click(providerCard('Claude CLI'));
    expect(screen.queryByRole('button', { name: tZh('settings.manualAddModelAction') })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: tZh('settings.modelConfig') }));

    await userEvent.click(providerCard('ChatGPT Plan'));
    expect(screen.queryByRole('button', { name: tZh('settings.manualAddModelAction') })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: tZh('settings.modelConfig') }));

    await userEvent.click(providerCard('Google Studio'));
    const emptyCard = document.querySelector('.provider-models-empty') as HTMLElement;
    await userEvent.click(
      within(emptyCard).getByRole('button', { name: tZh('settings.manualAddModelAction') }),
    );
    const capSelect = screen.getByLabelText(
      tZh('settings.manualModelCapabilityLabel'),
    ) as HTMLSelectElement;
    expect(Array.from(capSelect.options).map((opt) => opt.value)).toEqual(['text']);
  });
});
