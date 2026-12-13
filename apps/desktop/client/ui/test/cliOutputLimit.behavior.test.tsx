/** Qualified Claude output caps were hidden and stripped by the generic CLI form. Keep actual capability gating and per-request semantics. */
import { useState } from 'react';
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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  modelConfigSaveSchema,
  type ApiKeyEntry,
  type CliCapabilities,
  type CliDiscoveryInput,
  type CliDiscoveryResult,
  type CliProtocol,
  type ModelConfig,
} from '@closure/shared-contracts';
import { ModelSettingsPage } from '../src/features/model-settings/ModelSettingsPage';
import { useModelLibrary } from '../src/features/model-settings/useModelLibrary';
import { useAppStore } from '../src/shared/store/appStore';
import { __resetAgyBridgeStoreForTest } from '../src/shared/store/agyBridgeStore';
import { translate } from '../src/shared/i18n/useI18n';

const modelId = 'claude-opus-4-6';
const t = (key: string, vars?: Record<string, string | number>) =>
  vars ? `${key}|${JSON.stringify(vars)}` : key;
const capabilities: CliCapabilities = {
  text: true,
  closureTools: true,
  streaming: true,
  structuredOutput: true,
  vision: false,
  toolIsolation: 'verified',
  dynamicTools: 'rebuild',
  roundLimit: 'host-tool-boundary',
  usage: 'turn',
  exactResume: true,
  outputTokenLimit: true,
  thinkingLevels: ['low', 'high'],
};
function discovery(
  input: CliDiscoveryInput,
  outputTokenLimit: boolean | undefined = input.protocol === 'claude-code-cli',
): CliDiscoveryResult {
  return {
    protocol: input.protocol,
    executable: input.executable ?? `C:/fixture/${input.protocol}.exe`,
    version: 'fixture-version',
    status: 'catalog',
    checkedAt: 10,
    models: [
      {
        id: modelId,
        name: 'Fixture model',
        availability: 'catalog',
        capabilities: { ...capabilities, outputTokenLimit },
      },
    ],
  };
}
function cliKey(protocol: CliProtocol, output?: number): ApiKeyEntry {
  return {
    id: 'key-cli',
    name: 'Fixture connection',
    protocol,
    cliExecutable: `C:/fixture/${protocol}.exe`,
    models: [
      {
        id: modelId,
        alias: 'Fixture model',
        capability: 'text',
        enabled: true,
        ...(output === undefined
          ? {}
          : { defaults: { contextWindow: 10000, maxOutputTokens: output } }),
      },
    ],
  };
}
function mount(config: ModelConfig = { keys: [] }) {
  const saved = vi.fn();
  function Harness() {
    const [current, setCurrent] = useState(config);
    return (
      <ModelSettingsPage
        t={t}
        modelConfig={current}
        setModelConfig={async (next) => {
          modelConfigSaveSchema.parse(next);
          saved(next);
          setCurrent(next);
        }}
      />
    );
  }
  render(<Harness />);
  return saved;
}
function row() {
  return document.querySelector(`[data-model-id="${modelId}"]`) as HTMLElement;
}
function expand() {
  fireEvent.click(within(row()).getByRole('button', { name: 'Fixture model', expanded: false }));
}
function create(protocol: CliProtocol) {
  fireEvent.click(screen.getByRole('button', { name: 'settings.emptyAction' }));
  fireEvent.change(screen.getByLabelText('settings.modelProtocol'), {
    target: { value: protocol },
  });
}
async function editSaved() {
  const adv = screen.queryByRole('button', { name: 'settings.chatgpt.advanced' });
  if (adv?.getAttribute('aria-expanded') === 'false') fireEvent.click(adv);
  fireEvent.click(screen.getByRole('button', { name: /^Fixture connection/ }));
  await screen.findByText('settings.cliStatus.catalog');
  expand();
}

beforeEach(() => {
  __resetAgyBridgeStoreForTest();
  useAppStore.setState({ appendOutputEntry: vi.fn() });
  (window as any).closureDesktop = {
    models: {
      discoverCliProvider: vi.fn(async (input: CliDiscoveryInput) => discovery(input)),
      getCliBridgeConsent: vi.fn(async (protocol: CliProtocol) => ({
        protocol,
        state: 'missing-consent',
        conflicts: [],
      })),
    },
  };
});
afterEach(cleanup);

describe('CLI per-request output defaults', () => {
  it('qualified Claude catalog capability shows, saves and reopens the authored output cap through the normal save schema', async () => {
    const saved = mount();
    create('claude-code-cli');
    await screen.findByText('settings.cliStatus.catalog');
    expand();
    const input = screen.getByLabelText('settings.modelMaxOutputTokens');
    expect(input).not.toBeDisabled();
    expect(input.getAttribute('placeholder') ?? '').toBe('');
    expect(screen.getByText('settings.cliPerRequestOutputLimitHint')).toBeInTheDocument();
    expect(screen.queryByText('settings.cliStatus.ready')).toBeNull();
    fireEvent.change(input, { target: { value: '2048' } });
    fireEvent.click(within(row()).getByRole('switch'));
    fireEvent.click(screen.getByRole('button', { name: 'settings.applyChanges' }));
    await waitFor(() => expect(saved).toHaveBeenCalledTimes(1));
    const config = saved.mock.calls[0]![0] as ModelConfig;
    expect(config.keys[0]!.models[0]!.defaults).toEqual({ maxOutputTokens: 2048 });
    expect(config.keys[0]!.protocol).toBe('claude-code-cli');
    fireEvent.click(screen.getByRole('button', { name: 'settings.modelConfig' }));
    fireEvent.click(await screen.findByRole('button', { name: /^key_001/ }));
    await screen.findByText('settings.cliStatus.catalog');
    expand();
    expect(screen.getByLabelText('settings.modelMaxOutputTokens')).toHaveValue('2048');
    expect(screen.getByLabelText('settings.modelMaxOutputTokens')).not.toBeDisabled();
    fireEvent.change(screen.getByLabelText('settings.modelMaxOutputTokens'), {
      target: { value: '' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'settings.applyChanges' }));
    await waitFor(() => expect(saved).toHaveBeenCalledTimes(2));
    expect((saved.mock.calls[1]![0] as ModelConfig).keys[0]!.models[0]!.defaults).toBeUndefined();
  });

  it.each(['antigravity-cli'] as const)(
    '%s false capability hides a new output cap and keeps normal catalog saving',
    async (protocol) => {
      const saved = mount();
      create(protocol);
      await screen.findByText('settings.cliStatus.catalog');
      expand();
      expect(screen.queryByLabelText('settings.modelMaxOutputTokens')).toBeNull();
      expect(screen.getByText('settings.cliOutputLimitUnavailable')).toBeInTheDocument();
      fireEvent.click(within(row()).getByRole('switch'));
      fireEvent.click(screen.getByRole('button', { name: 'settings.applyChanges' }));
      await waitFor(() => expect(saved).toHaveBeenCalledTimes(1));
      expect((saved.mock.calls[0]![0] as ModelConfig).keys[0]!.models[0]!.defaults).toBeUndefined();
    },
  );

  it.each(['antigravity-cli'] as const)(
    '%s retains an unsupported saved cap visibly, rejects saving and allows explicit removal',
    async (protocol) => {
      const saved = mount({ keys: [cliKey(protocol, 2048)] });
      await editSaved();
      const input = screen.getByLabelText('settings.modelMaxOutputTokens');
      expect(input).toHaveValue('2048');
      expect(input).toBeDisabled();
      fireEvent.change(screen.getByLabelText('settings.profileName'), {
        target: { value: 'Edited connection' },
      });
      fireEvent.click(screen.getByRole('button', { name: 'settings.applyChanges' }));
      await screen.findByRole('alert');
      expect(saved).not.toHaveBeenCalled();
      expect(input).toHaveValue('2048');
      fireEvent.click(screen.getByRole('button', { name: 'settings.cliClearOutputLimit' }));
      fireEvent.click(screen.getByRole('button', { name: 'settings.applyChanges' }));
      await waitFor(() => expect(saved).toHaveBeenCalledTimes(1));
      expect((saved.mock.calls[0]![0] as ModelConfig).keys[0]!.models[0]!.defaults).toEqual({
        contextWindow: 10000,
      });
    },
  );

  it('Claude with unknown selected-model capabilities does not inherit an output control from its HTTP registry name', async () => {
    (window.closureDesktop.models.discoverCliProvider as any).mockImplementation(
      async (input: CliDiscoveryInput) => {
        const result = discovery(input);
        delete result.models[0]!.capabilities!.outputTokenLimit;
        result.models.push({
          id: 'another-qualified-model',
          name: 'Another model',
          availability: 'catalog',
          capabilities,
        });
        return result;
      },
    );
    mount();
    create('claude-code-cli');
    await screen.findByText('settings.cliStatus.catalog');
    expand();
    expect(screen.queryByLabelText('settings.modelMaxOutputTokens')).toBeNull();
  });

  it('a refreshed false capability disables the authored cap without dropping it and blocks its normal save', async () => {
    const saved = mount({ keys: [cliKey('claude-code-cli', 2048)] });
    await editSaved();
    expect(screen.getByLabelText('settings.modelMaxOutputTokens')).not.toBeDisabled();
    (window.closureDesktop.models.discoverCliProvider as any).mockImplementation(
      async (input: CliDiscoveryInput) => discovery(input, false),
    );
    fireEvent.click(screen.getByRole('button', { name: 'settings.refreshModels' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'settings.refreshModels' })).not.toBeDisabled(),
    );
    await waitFor(() =>
      expect(screen.getByLabelText('settings.modelMaxOutputTokens')).toBeDisabled(),
    );
    expect(screen.getByLabelText('settings.modelMaxOutputTokens')).toHaveValue('2048');
    fireEvent.change(screen.getByLabelText('settings.profileName'), {
      target: { value: 'Edited connection' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'settings.applyChanges' }));
    await screen.findByRole('alert');
    expect(saved).not.toHaveBeenCalled();
  });

  it('the library rejects forged output changes for a false capability', async () => {
    const key = cliKey('antigravity-cli');
    const saved = vi.fn(async (_config: ModelConfig) => {});
    const hook = renderHook(() =>
      useModelLibrary({ modelConfig: { keys: [key] }, setModelConfig: saved, t }),
    );
    act(() => {
      hook.result.current.selectKey(key);
    });
    await act(async () => {
      await hook.result.current.refreshModels();
    });
    act(() => {
      hook.result.current.updateModelEntry(0, {
        defaults: { ...hook.result.current.draft.models[0]!.defaults, maxOutputTokens: '2048' },
      });
    });
    expect(hook.result.current.draft.models[0]!.defaults.maxOutputTokens).toBe('');
    expect(saved).not.toHaveBeenCalled();
  });

  it.each(['en-US', 'zh-CN'] as const)(
    '%s explains the per-request cap separately from the observed conversation budget',
    (locale) => {
      for (const key of [
        'cliPerRequestOutputLimitHint',
        'cliOutputLimitNeedsSupport',
        'cliClearOutputLimit',
      ]) {
        expect(translate(locale, `settings.${key}`)).not.toBe(`settings.${key}`);
      }
      const hint = translate(locale, 'settings.cliPerRequestOutputLimitHint');
      expect(hint).toContain(locale === 'en-US' ? 'each model request' : '每次模型请求');
      expect(hint).toContain(locale === 'en-US' ? 'may exceed' : '超量');
    },
  );
});
