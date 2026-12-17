import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiKeyEntry, ModelConfig, ModelProtocol } from '@closure/shared-contracts';
import { ModelSettingsPage } from '../src/features/model-settings/ModelSettingsPage';
import { LocalServiceSetting } from '../src/features/model-settings/LocalServiceSetting';
import {
  draftToKey,
  emptyKeyDraft,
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
    expect(arg.keys[0]).not.toHaveProperty('localService');
    expect(arg.keys[0]!.models).toEqual(anthropicKey.models);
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
});
