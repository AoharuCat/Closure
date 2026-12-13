/** Automatic CLI discovery must remain status, rather than pinning a replaceable installation path. */
import { useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  modelConfigSaveSchema,
  modelConfigSchema,
  type CliDiscoveryInput,
  type CliDiscoveryResult,
  type CliProtocol,
  type ModelConfig,
} from '@closure/shared-contracts';
import { ModelSettingsPage } from '../src/features/model-settings/ModelSettingsPage';
import { __resetAgyBridgeStoreForTest } from '../src/shared/store/agyBridgeStore';
import { useAppStore } from '../src/shared/store/appStore';

const protocols: CliProtocol[] = ['antigravity-cli', 'claude-code-cli'];
const t = (key: string, vars?: Record<string, string | number>) =>
  vars ? `${key}|${JSON.stringify(vars)}` : key;
const configFor = (protocol: CliProtocol, executable?: string): ModelConfig => ({
  keys: [
    {
      id: 'cli',
      name: 'CLI fixture',
      protocol,
      ...(executable ? { cliExecutable: executable } : {}),
      cliConfigRef: 'C:/fixture/selected-config',
      models: [{ id: 'fixture-model', alias: 'Fixture model', capability: 'text', enabled: true }],
    },
  ],
  taskModels: {
    dialogue: { keyId: 'cli', modelId: 'fixture-model' },
    'writer-draft': { keyId: 'cli', modelId: 'fixture-model' },
  },
  pools: { council: [{ keyId: 'cli', modelId: 'fixture-model' }] },
});
const resultFor = (input: CliDiscoveryInput, executable: string): CliDiscoveryResult => ({
  protocol: input.protocol,
  executable,
  version: 'fixture-version',
  status: 'catalog',
  checkedAt: 1,
  models: [{ id: 'fixture-model', name: 'Fixture model', availability: 'catalog' }],
});

function mount(config: ModelConfig) {
  const saved = vi.fn();
  function Harness() {
    const [current, setCurrent] = useState(config);
    return (
      <ModelSettingsPage
        t={t}
        modelConfig={current}
        setModelConfig={async (next) => {
          const parsed = modelConfigSaveSchema.parse(next);
          // Model the existing CLI redaction removal and serialization boundary, without real disk or IPC writes.
          const persisted = modelConfigSchema.parse(
            JSON.parse(
              JSON.stringify({
                ...parsed,
                keys: parsed.keys.map(({ apiKey: _apiKey, ...key }) => key),
              }),
            ),
          );
          saved(persisted);
          setCurrent(persisted);
        }}
      />
    );
  }
  const view = render(<Harness />);
  const adv = screen.queryByRole('button', { name: 'settings.chatgpt.advanced' });
  if (adv?.getAttribute('aria-expanded') === 'false') fireEvent.click(adv);
  fireEvent.click(screen.getByRole('button', { name: /^CLI fixture/ }));
  return { saved, ...view };
}
function input() {
  return screen.getByLabelText('settings.cliExecutable');
}
function detected(path: string) {
  return `settings.cliDetectedExecutable|${JSON.stringify({ path })}`;
}
async function save() {
  fireEvent.click(screen.getByRole('button', { name: 'settings.applyChanges' }));
  await screen.findByText('settings.saved');
}

beforeEach(() => {
  __resetAgyBridgeStoreForTest();
  useAppStore.setState({ appendOutputEntry: vi.fn() });
  (window as any).closureDesktop = {
    models: {
      discoverCliProvider: vi.fn(async (input: CliDiscoveryInput) =>
        resultFor(input, input.executable ?? 'C:/fixture/version-new/cli.exe'),
      ),
      getCliBridgeConsent: vi.fn(async (protocol: CliProtocol) => ({
        protocol,
        state: 'missing-consent',
        conflicts: [],
      })),
    },
  };
});
afterEach(cleanup);

describe('CLI executable selection intent', () => {
  it.each(protocols)(
    '%s clearing a stored override saves auto and reopens with a fresh detected installation',
    async (protocol) => {
      const original = configFor(protocol, 'C:/fixture/version-old/cli.exe');
      const first = mount(original);
      await screen.findByText(detected('C:/fixture/version-old/cli.exe'));
      expect(input()).toHaveValue('C:/fixture/version-old/cli.exe');
      fireEvent.change(input(), { target: { value: '' } });
      await screen.findByText(detected('C:/fixture/version-new/cli.exe'));
      expect(input()).toHaveValue('');
      expect(window.closureDesktop.models.discoverCliProvider).toHaveBeenLastCalledWith({
        protocol,
        configRef: original.keys[0]!.cliConfigRef,
      });
      expect(screen.getByText('settings.cliStatus.catalog')).toBeInTheDocument();
      expect(screen.queryByText('settings.cliStatus.ready')).toBeNull();
      await save();
      expect(first.saved).toHaveBeenCalledTimes(1);
      const persisted = first.saved.mock.calls[0]![0] as ModelConfig;
      expect(persisted.keys[0]).not.toHaveProperty('cliExecutable');
      expect(persisted.keys[0]!.cliConfigRef).toBe(original.keys[0]!.cliConfigRef);
      expect(persisted.keys[0]!.models).toEqual(original.keys[0]!.models);
      expect(persisted.taskModels).toEqual(original.taskModels);
      expect(persisted.pools).toEqual(original.pools);
      first.unmount();
      const probe = vi.mocked(window.closureDesktop.models.discoverCliProvider);
      probe.mockImplementation(async (next) => resultFor(next, 'C:/fixture/version-next/cli.exe'));
      const reopened = mount(persisted);
      await screen.findByText(detected('C:/fixture/version-next/cli.exe'));
      expect(input()).toHaveValue('');
      expect(probe).toHaveBeenLastCalledWith({
        protocol,
        configRef: original.keys[0]!.cliConfigRef,
      });
      expect(screen.getByRole('button', { name: 'settings.applyChanges' })).toBeDisabled();
      fireEvent.change(screen.getByLabelText('settings.profileName'), {
        target: { value: 'Renamed CLI fixture' },
      });
      await save();
      expect(reopened.saved.mock.calls[0]![0].keys[0]).not.toHaveProperty('cliExecutable');
    },
  );

  it.each(protocols)(
    '%s retains an explicit override despite a different detection result, and shows its later missing-path failure',
    async (protocol) => {
      const override = 'D:/fixture/custom/cli.exe';
      vi.mocked(window.closureDesktop.models.discoverCliProvider).mockImplementation(async (next) =>
        resultFor(next, 'D:/fixture/canonical/cli.exe'),
      );
      const first = mount(configFor(protocol));
      await screen.findByText(detected('D:/fixture/canonical/cli.exe'));
      fireEvent.change(input(), { target: { value: override } });
      await waitFor(() =>
        expect(window.closureDesktop.models.discoverCliProvider).toHaveBeenLastCalledWith({
          protocol,
          executable: override,
          configRef: 'C:/fixture/selected-config',
        }),
      );
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'settings.refreshModels' })).not.toBeDisabled(),
      );
      expect(input()).toHaveValue(override);
      await save();
      const persisted = first.saved.mock.calls[0]![0] as ModelConfig;
      expect(persisted.keys[0]!.cliExecutable).toBe(override);
      first.unmount();
      vi.mocked(window.closureDesktop.models.discoverCliProvider).mockImplementation(
        async (next) => ({
          protocol: next.protocol,
          status: 'not-installed',
          checkedAt: 2,
          models: [],
        }),
      );
      const reopened = mount(persisted);
      await screen.findByText('settings.cliStatus.not-installed');
      expect(input()).toHaveValue(override);
      expect(screen.getByRole('alert')).toHaveTextContent('settings.cliExecutableNotFound');
      expect(window.closureDesktop.models.discoverCliProvider).toHaveBeenLastCalledWith({
        protocol,
        executable: override,
        configRef: 'C:/fixture/selected-config',
      });
      fireEvent.change(screen.getByLabelText('settings.profileName'), {
        target: { value: 'Still explicit' },
      });
      await save();
      expect(reopened.saved.mock.calls[0]![0].keys[0]!.cliExecutable).toBe(override);
    },
  );

  it('a late automatic discovery cannot overwrite a newly entered explicit path or its current catalog', async () => {
    let resolveAuto!: (result: CliDiscoveryResult) => void;
    const pending = new Promise<CliDiscoveryResult>((resolve) => {
      resolveAuto = resolve;
    });
    const probe = vi.mocked(window.closureDesktop.models.discoverCliProvider);
    probe.mockImplementation((next) =>
      next.executable ? Promise.resolve(resultFor(next, next.executable)) : pending,
    );
    const { saved } = mount(configFor('antigravity-cli'));
    await waitFor(() =>
      expect(probe).toHaveBeenCalledWith({
        protocol: 'antigravity-cli',
        configRef: 'C:/fixture/selected-config',
      }),
    );
    fireEvent.change(input(), { target: { value: 'D:/fixture/custom.exe' } });
    await screen.findByText(detected('D:/fixture/custom.exe'));
    await act(async () => {
      resolveAuto({
        ...resultFor({ protocol: 'antigravity-cli' }, 'C:/fixture/obsolete.exe'),
        status: 'not-installed',
        models: [],
      });
    });
    expect(input()).toHaveValue('D:/fixture/custom.exe');
    expect(screen.queryByText(detected('C:/fixture/obsolete.exe'))).toBeNull();
    expect(screen.getByText('settings.cliStatus.catalog')).toBeInTheDocument();
    await save();
    expect(saved.mock.calls[0]![0].keys[0]!.cliExecutable).toBe('D:/fixture/custom.exe');
  });
});
