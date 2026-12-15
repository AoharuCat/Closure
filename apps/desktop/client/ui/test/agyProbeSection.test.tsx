import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiKeyEntry, CliProtocol, ModelConfig } from '@closure/shared-contracts';
import { ModelSettingsPage } from '../src/features/model-settings/ModelSettingsPage';
import { providerSubtitle } from '../src/features/model-settings/ProviderList';
import { __resetAgyBridgeStoreForTest } from '../src/shared/store/agyBridgeStore';

const t = (key: string, vars?: Record<string, string | number>) =>
  vars ? `${key}|${JSON.stringify(vars)}` : key;
let desktop: {
  discoverCliProvider: ReturnType<typeof vi.fn>;
  listCliModels: ReturnType<typeof vi.fn>;
  cliProbeStatus: ReturnType<typeof vi.fn>;
  cliProbeRun: ReturnType<typeof vi.fn>;
  getCliBridgeConsent: ReturnType<typeof vi.fn>;
};
beforeEach(() => {
  __resetAgyBridgeStoreForTest();
  desktop = {
    discoverCliProvider: vi.fn(),
    listCliModels: vi.fn(() => {
      throw new Error('legacy catalog must not serve generic settings');
    }),
    cliProbeStatus: vi.fn(() => {
      throw new Error('retired probe must not run');
    }),
    cliProbeRun: vi.fn(() => {
      throw new Error('retired probe must not run');
    }),
    getCliBridgeConsent: vi.fn(async (protocol) => ({
      protocol,
      state: 'missing-consent',
      conflicts: [],
    })),
  };
  Object.assign(window, { closureDesktop: { models: desktop } });
});
afterEach(() => {
  cleanup();
  __resetAgyBridgeStoreForTest();
  delete (window as any).closureDesktop;
});
function noLegacyCalls() {
  expect(desktop.listCliModels).not.toHaveBeenCalled();
  expect(desktop.cliProbeStatus).not.toHaveBeenCalled();
  expect(desktop.cliProbeRun).not.toHaveBeenCalled();
}

function openSavedCli() {
  const adv = screen.queryByRole('button', { name: 'settings.chatgpt.advanced' });
  if (adv?.getAttribute('aria-expanded') === 'false') fireEvent.click(adv);
  fireEvent.click(screen.getByRole('button', { name: /^Saved CLI provider/ }));
}

describe('retired probe is absent from normal model settings', () => {
  it.each(['antigravity-cli', 'claude-code-cli'] as const)(
    '%s still discovers, selects, saves and reopens through the generic metadata endpoint',
    async (protocol: CliProtocol) => {
      const id = `${protocol}-fixture-model`;
      desktop.discoverCliProvider.mockResolvedValue({
        protocol,
        executable: 'C:/fixture/detected.exe',
        version: 'fixture-version',
        status: 'catalog',
        checkedAt: 12,
        configurationSource: 'cli-login',
        authenticationMethod: 'cli-session',
        models: [{ id, name: 'Fixture catalog model', availability: 'catalog' }],
      });
      let config: ModelConfig = {
        keys: [
          {
            id: 'saved-key',
            name: 'Saved CLI provider',
            protocol,
            models: [{ id, alias: 'Fixture catalog model', capability: 'text', enabled: false }],
          },
        ],
      };
      const save = vi.fn(async (next: ModelConfig) => {
        config = next;
      });
      const view = render(<ModelSettingsPage t={t} modelConfig={config} setModelConfig={save} />);
      expect(document.querySelector('.agy-probe-section')).toBeNull();
      openSavedCli();
      await waitFor(() => expect(desktop.discoverCliProvider).toHaveBeenCalledWith({ protocol }));
      await screen.findByText('settings.cliStatus.catalog');
      expect(screen.queryByText('settings.cliStatus.ready')).not.toBeInTheDocument();
      expect(screen.getByLabelText('settings.cliExecutable')).toHaveValue('');
      expect(
        screen.getByText(t('settings.cliDetectedExecutable', { path: 'C:/fixture/detected.exe' })),
      ).toBeInTheDocument();
      const enabled = await screen.findByRole('switch', {
        name: t('settings.enableModel', { id }),
      });
      expect(enabled).not.toBeChecked();
      expect(enabled).toBeEnabled();
      fireEvent.click(enabled);
      fireEvent.click(screen.getByRole('button', { name: 'settings.applyChanges' }));
      await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
      expect(config.keys[0].models).toEqual([expect.objectContaining({ id, enabled: true })]);
      expect(config.keys[0]).not.toHaveProperty('cliExecutable');
      expect(config.keys[0].protocol).toBe(protocol);
      noLegacyCalls();
      view.unmount();
      render(<ModelSettingsPage t={t} modelConfig={config} setModelConfig={save} />);
      openSavedCli();
      expect(
        await screen.findByRole('switch', { name: t('settings.enableModel', { id }) }),
      ).toBeChecked();
      expect(screen.getByLabelText('settings.cliExecutable')).toHaveValue('');
      noLegacyCalls();
    },
  );
  it('preserves HTTP configured-key copy without assigning a retired authentication verdict to a CLI card', () => {
    const model = {
      id: 'fixture-text',
      alias: 'Fixture text',
      capability: 'text' as const,
      enabled: true,
    };
    const http: ApiKeyEntry = {
      id: 'http',
      name: 'HTTP',
      protocol: 'openai-compatible',
      baseUrl: 'https://fixture.invalid',
      apiKey: '',
      models: [model],
    };
    expect(providerSubtitle(http, t)).toContain('settings.providerKeyConfigured');
    expect(
      providerSubtitle({ id: 'cli', name: 'CLI', protocol: 'antigravity-cli', models: [model] }, t),
    ).toBe('settings.protocolAntigravityCli · settings.providerEnabledCount|{"count":1}');
    noLegacyCalls();
  });
});
