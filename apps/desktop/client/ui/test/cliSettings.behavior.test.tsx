/** CLI catalogs, login and consent are separate facts; late discovery must not rewrite another connection. */
import { useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ApiKeyEntry,
  CliBridgeConsentView,
  CliDiscoveryInput,
  CliDiscoveryResult,
  CliProtocol,
  ModelConfig,
} from '@closure/shared-contracts';
import { ModelSettingsPage } from '../src/features/model-settings/ModelSettingsPage';
import { CliConsentSection } from '../src/features/model-settings/CliConsentSection';
import { buildTaskModelOptions } from '../src/features/model-settings/rolesModel';
import {
  draftToKey,
  emptyKeyDraft,
  isKeyDirty,
  keyToDraft,
} from '../src/features/model-settings/utils';
import { listNovelTextModelRefs, resolveNovelModelRuntime } from '../src/shared/model/novelModel';
import { translate } from '../src/shared/i18n/useI18n';
import { useAppStore } from '../src/shared/store/appStore';
import { __resetAgyBridgeStoreForTest } from '../src/shared/store/agyBridgeStore';

const protocols: CliProtocol[] = ['antigravity-cli', 'codex-cli', 'claude-code-cli'];
const textCliProtocols: CliProtocol[] = ['antigravity-cli', 'claude-code-cli'];
const t = (key: string, vars?: Record<string, string | number>) =>
  vars ? `${key}|${JSON.stringify(vars)}` : key;
const discovery = (
  protocol: CliProtocol,
  overrides: Partial<CliDiscoveryResult> = {},
): CliDiscoveryResult => ({
  protocol,
  status: 'ready',
  executable: `C:/fixture/${protocol}.exe`,
  version: 'fixture-version',
  checkedAt: 10,
  models: [
    { id: 'fixture-a', name: 'Fixture A', availability: 'available' },
    { id: 'fixture-b', name: 'Fixture B', availability: 'available' },
  ],
  ...overrides,
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}
function row(id: string) {
  return document.querySelector(`[data-model-id="${id}"]`) as HTMLElement;
}
function enable(id: string) {
  fireEvent.click(within(row(id)).getByRole('switch'));
}
function mount(config: ModelConfig = { keys: [] }) {
  const saved = vi.fn();
  function SettingsHarness() {
    const [value, setValue] = useState(config);
    return (
      <ModelSettingsPage
        t={t}
        modelConfig={value}
        setModelConfig={async (next) => {
          saved(next);
          setValue(next);
        }}
      />
    );
  }
  render(<SettingsHarness />);
  return saved;
}
function choose(protocol: CliProtocol) {
  fireEvent.click(screen.getByRole('button', { name: 'settings.emptyAction' }));
  fireEvent.change(screen.getByLabelText('settings.modelProtocol'), {
    target: { value: protocol },
  });
}

beforeEach(() => {
  __resetAgyBridgeStoreForTest();
  useAppStore.setState({ appendOutputEntry: vi.fn() });
  (window as any).closureDesktop = {
    models: {
      discoverCliProvider: vi.fn(async (input: CliDiscoveryInput) => discovery(input.protocol)),
      discoverCodexImageModels: vi.fn(async () =>
        discovery('codex-cli', {
          models: [{ id: 'gpt-image-1', name: 'GPT Image 1', availability: 'available' }],
        }),
      ),
      getCliBridgeConsent: vi.fn(async (protocol: CliProtocol) => ({
        protocol,
        state: 'missing-consent',
        conflicts: [],
      })),
      setCliBridgeConsent: vi.fn(async (protocol: CliProtocol, value: string) => ({
        protocol,
        state: value === 'granted' ? 'ok' : value,
        conflicts: [],
      })),
      listRemoteModels: vi.fn(),
    },
  };
});
afterEach(cleanup);

describe('shared CLI connection settings', () => {
  it.each([
    ['encryption-unavailable', 'settings.cliManagedSecureStorageUnavailable'],
    ['source-changed', 'settings.cliManagedSourceChanged'],
    ['rotation-uncertain', 'settings.cliManagedRefreshUncertain'],
    ['deadline-exceeded', 'settings.cliManagedRequestEnded'],
  ])(
    'shows managed Codex recovery for %s without changing authentication or dispatching',
    async (reason, key) => {
      vi.mocked((window as any).closureDesktop.models.discoverCodexImageModels).mockResolvedValue(
        discovery('codex-cli', {
          status: 'unavailable',
          models: [],
          detail: `codex-managed-auth-${reason}`,
        }),
      );
      mount({ keys: [{ id: 'codex-1', name: 'Codex Image', protocol: 'codex-cli', models: [] }] });
      fireEvent.click(screen.getByRole('button', { name: /^Codex Image/ }));
      await screen.findByText('settings.cliStatus.unavailable');
      expect(screen.getByRole('alert')).toHaveTextContent(key);
      expect(screen.queryByText('settings.cliStatus.not-authenticated')).toBeNull();
      expect(screen.queryByText(`codex-managed-auth-${reason}`)).toBeNull();
      expect(window.closureDesktop.models.listRemoteModels).not.toHaveBeenCalled();
      expect(window.closureDesktop.models.setCliBridgeConsent).not.toHaveBeenCalled();
    },
  );

  it.each(textCliProtocols)(
    '%s detects automatically, saves actual catalog selections and reopens on the existing task-model path',
    async (protocol) => {
      const saved = mount();
      choose(protocol);
      await screen.findByText('Fixture A');
      expect(window.closureDesktop.models.discoverCliProvider).toHaveBeenCalledWith({ protocol });
      expect(screen.getByLabelText('settings.cliExecutable')).toHaveValue('');
      expect(
        screen.getByText(
          `settings.cliDetectedExecutable|${JSON.stringify({ path: `C:/fixture/${protocol}.exe` })}`,
        ),
      ).toBeInTheDocument();
      expect(screen.queryByLabelText('settings.baseUrl')).toBeNull();
      expect(screen.queryByLabelText('settings.apiKey')).toBeNull();
      expect(
        screen.getByText('settings.cliDetectedVersion|{"version":"fixture-version"}'),
      ).toBeInTheDocument();
      enable('fixture-a');
      enable('fixture-b');
      fireEvent.click(screen.getByRole('button', { name: 'settings.applyChanges' }));
      await waitFor(() => expect(saved).toHaveBeenCalledTimes(1));
      const config = saved.mock.calls[0]![0] as ModelConfig;
      expect(config.keys[0]).toMatchObject({
        protocol,
        apiKey: '',
        models: [
          expect.objectContaining({ id: 'fixture-a', enabled: true }),
          expect.objectContaining({ id: 'fixture-b', enabled: true }),
        ],
      });
      expect(config.keys[0]?.baseUrl).toBeUndefined();
      expect(config.keys[0]).not.toHaveProperty('cliExecutable');
      expect(buildTaskModelOptions(config, t, false).map((option) => option.value)).toEqual([
        'key_001::fixture-a',
        'key_001::fixture-b',
      ]);
      fireEvent.click(screen.getByRole('button', { name: 'settings.modelConfig' }));
      fireEvent.click(await screen.findByRole('button', { name: /^key_001/ }));
      expect(within(row('fixture-a')).getByRole('switch')).toBeChecked();
      expect(within(row('fixture-b')).getByRole('switch')).toBeChecked();
      expect(screen.getByLabelText('settings.cliExecutable')).toHaveValue('');
      expect(window.closureDesktop.models.listRemoteModels).not.toHaveBeenCalled();
      expect(window.closureDesktop.models.setCliBridgeConsent).not.toHaveBeenCalled();
    },
  );

  it.each(textCliProtocols)(
    '%s shows an unauthenticated catalog as a pending selectable configuration, without claiming availability',
    async (protocol) => {
      (window.closureDesktop.models.discoverCliProvider as any).mockResolvedValue(
        discovery(protocol, {
          status: 'not-authenticated',
          models: [{ id: 'fixture-a', name: 'Fixture A', availability: 'catalog' }],
        }),
      );
      const saved = mount();
      choose(protocol);
      await screen.findByText('Fixture A');
      expect(
        screen.getByText(
          protocol === 'antigravity-cli'
            ? 'settings.agyChannelPendingAuth'
            : 'settings.cliStatus.not-authenticated',
        ),
      ).toBeInTheDocument();
      expect(screen.getByText('settings.cliLoginProviderHint')).toBeInTheDocument();
      expect(within(row('fixture-a')).getByText('settings.cliModelCatalog')).toBeInTheDocument();
      expect(screen.queryByText('settings.cliModelAvailable')).toBeNull();
      expect(within(row('fixture-a')).getByRole('switch')).not.toBeDisabled();
      enable('fixture-a');
      fireEvent.click(screen.getByRole('button', { name: 'settings.applyChanges' }));
      await waitFor(() => expect(saved).toHaveBeenCalledTimes(1));
      expect(saved.mock.calls[0]![0].keys[0].models[0]).toMatchObject({
        id: 'fixture-a',
        enabled: true,
      });
      expect(screen.getByText('settings.cliSavedModelsNeedCheck')).toBeInTheDocument();
      expect(
        buildTaskModelOptions(saved.mock.calls[0]![0], t, false, {
          key_001: discovery(protocol, { status: 'not-authenticated' }),
        }),
      ).toEqual([]);
    },
  );

  it('refresh preserves a selected model and its task slot when the provider removes it', async () => {
    const config: ModelConfig = {
      keys: [
        {
          id: 'cli',
          name: 'Existing CLI',
          protocol: 'claude-code-cli',
          cliExecutable: 'C:/claude.exe',
          models: [{ id: 'fixture-a', alias: 'Fixture A', capability: 'text', enabled: true }],
        },
      ],
      taskModels: { dialogue: { keyId: 'cli', modelId: 'fixture-a' } },
    };
    const saved = mount(config);
    fireEvent.click(screen.getByRole('button', { name: /^Existing CLI/ }));
    await screen.findByText('settings.cliStatus.ready');
    (window.closureDesktop.models.discoverCliProvider as any).mockResolvedValue(
      discovery('claude-code-cli', { models: [] }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'settings.refreshModels' }));
    await waitFor(() =>
      expect(
        within(row('fixture-a')).getByText('settings.cliModelUnavailable'),
      ).toBeInTheDocument(),
    );
    expect(within(row('fixture-a')).getByRole('switch')).toBeChecked();
    expect(screen.getByText('settings.cliSavedModelsNeedCheck')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('settings.profileName'), {
      target: { value: 'Renamed CLI' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'settings.applyChanges' }));
    await waitFor(() => expect(saved).toHaveBeenCalledTimes(1));
    expect(saved.mock.calls[0]![0].taskModels).toEqual(config.taskModels);
    expect(saved.mock.calls[0]![0].keys[0].models[0]).toMatchObject({
      id: 'fixture-a',
      enabled: true,
    });
  });

  it('unavailable models cannot be newly enabled, and a failed refresh invalidates readiness', async () => {
    (window.closureDesktop.models.discoverCliProvider as any).mockResolvedValue(
      discovery('claude-code-cli', {
        models: [{ id: 'fixture-a', name: 'Fixture A', availability: 'unavailable' }],
      }),
    );
    mount();
    choose('claude-code-cli');
    await screen.findByText('Fixture A');
    expect(within(row('fixture-a')).getByRole('switch')).toBeDisabled();
    (window.closureDesktop.models.discoverCliProvider as any).mockRejectedValue(
      new Error('fixture failure'),
    );
    fireEvent.click(screen.getByRole('button', { name: 'settings.refreshModels' }));
    await screen.findByText('settings.cliNotChecked');
    expect(screen.getByRole('alert').textContent).toContain('settings.cliDiscoveryFailed');
    expect(within(row('fixture-a')).getByRole('switch')).toBeDisabled();
  });

  it.each(['not-installed', 'unsupported-version', 'unavailable'] as const)(
    'makes %s actionable without a provider fallback',
    async (status) => {
      (window.closureDesktop.models.discoverCliProvider as any).mockResolvedValue(
        discovery('claude-code-cli', { status, models: [] }),
      );
      mount();
      choose('claude-code-cli');
      await screen.findByText(`settings.cliStatus.${status}`);
      expect(screen.getByRole('alert')).toBeInTheDocument();
      expect(window.closureDesktop.models.listRemoteModels).not.toHaveBeenCalled();
    },
  );

  it('discards a late result after protocol/path/config edits and preserves input', async () => {
    const pending = deferred<CliDiscoveryResult>();
    const mock = window.closureDesktop.models.discoverCliProvider as any;
    mock.mockImplementation((input: CliDiscoveryInput) =>
      input.protocol === 'antigravity-cli'
        ? pending.promise
        : Promise.resolve(discovery(input.protocol)),
    );
    mount();
    choose('antigravity-cli');
    await waitFor(() => expect(mock).toHaveBeenCalledWith({ protocol: 'antigravity-cli' }));
    fireEvent.change(screen.getByLabelText('settings.modelProtocol'), {
      target: { value: 'claude-code-cli' },
    });
    fireEvent.change(screen.getByLabelText('settings.cliExecutable'), {
      target: { value: 'D:/selected.exe' },
    });
    fireEvent.change(screen.getByLabelText('settings.cliConfigRef'), {
      target: { value: 'fixture-config' },
    });
    await waitFor(() =>
      expect(mock).toHaveBeenCalledWith({
        protocol: 'claude-code-cli',
        executable: 'D:/selected.exe',
        configRef: 'fixture-config',
      }),
    );
    await screen.findByText('Fixture A');
    await act(async () => {
      pending.resolve(
        discovery('antigravity-cli', {
          models: [{ id: 'late-id', name: 'Late model', availability: 'available' }],
        }),
      );
    });
    expect(screen.queryByText('Late model')).toBeNull();
    expect(screen.getByLabelText('settings.cliExecutable')).toHaveValue('D:/selected.exe');
    expect(screen.getByLabelText('settings.cliConfigRef')).toHaveValue('fixture-config');
    expect(screen.getByLabelText('settings.modelProtocol')).toHaveValue('claude-code-cli');
  });

  it('changing protocol clears a roster instead of assigning old provider model IDs to a new provider', async () => {
    mount();
    choose('claude-code-cli');
    await screen.findByText('Fixture A');
    fireEvent.change(screen.getByLabelText('settings.modelProtocol'), {
      target: { value: 'anthropic-compatible' },
    });
    expect(screen.queryByText('Fixture A')).toBeNull();
    expect(screen.getByLabelText('settings.baseUrl')).toBeInTheDocument();
  });

  it('clicking settings.chatgpt.addCli preselects antigravity-cli and auto-discovers without HTTP fields', async () => {
    mount();
    expect(screen.queryByText(/agyBridgeClarificationHint/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'settings.chatgpt.addCli' }));
    expect(screen.getByLabelText('settings.modelProtocol')).toHaveValue('antigravity-cli');
    expect(screen.queryByLabelText('settings.baseUrl')).toBeNull();
    await waitFor(() =>
      expect(window.closureDesktop.models.discoverCliProvider).toHaveBeenCalledWith({
        protocol: 'antigravity-cli',
      }),
    );
  });
});

describe('provider-scoped consent', () => {
  it.each(protocols)(
    '%s can grant, revoke, decline and regrant independently of discovery',
    async (protocol) => {
      render(<CliConsentSection protocol={protocol} t={t} />);
      await screen.findByText('settings.cliConsentMissing');
      fireEvent.click(screen.getByRole('button', { name: 'settings.cliConsentGrant' }));
      await screen.findByText('settings.cliConsentOk');
      fireEvent.click(screen.getByRole('button', { name: 'settings.cliConsentRevoke' }));
      await screen.findByText('settings.cliConsentRevoked');
      fireEvent.click(screen.getByRole('button', { name: 'settings.cliConsentTextOnly' }));
      await screen.findByText('settings.cliConsentDeclined');
      fireEvent.click(screen.getByRole('button', { name: 'settings.cliConsentGrant' }));
      await screen.findByText('settings.cliConsentOk');
      expect((window.closureDesktop.models.setCliBridgeConsent as any).mock.calls).toEqual([
        [protocol, 'granted'],
        [protocol, 'revoked'],
        [protocol, 'declined'],
        [protocol, 'granted'],
      ]);
      expect(window.closureDesktop.models.discoverCliProvider).not.toHaveBeenCalled();
    },
  );

  it('shows real conflicts, permits revocation and recovers a consent-read failure', async () => {
    const get = window.closureDesktop.models.getCliBridgeConsent as any;
    get.mockRejectedValueOnce(new Error('fixture read failure'));
    render(<CliConsentSection protocol="codex-cli" t={t} />);
    await screen.findByText('settings.cliConsentFailed');
    const view: CliBridgeConsentView = {
      protocol: 'codex-cli',
      state: 'conflict',
      conflicts: ['fixture rule'],
    };
    get.mockResolvedValue(view);
    fireEvent.click(screen.getByRole('button', { name: 'settings.cliConsentRecheck' }));
    await screen.findByText('fixture rule');
    expect(screen.queryByRole('button', { name: 'settings.cliConsentGrant' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'settings.cliConsentRevoke' }));
    await screen.findByText('settings.cliConsentRevoked');
  });

  it('a recorded consent remains reachable after deleting the last connection', async () => {
    (window.closureDesktop.models.getCliBridgeConsent as any).mockImplementation(
      async (protocol: CliProtocol) => ({
        protocol,
        state: protocol === 'codex-cli' ? 'ok' : 'missing-consent',
        conflicts: [],
      }),
    );
    mount();
    await screen.findByText('settings.cliConsentOk');
    expect(screen.getByRole('button', { name: 'settings.cliConsentRevoke' })).toBeInTheDocument();
  });
});

describe('CLI form and localization contracts', () => {
  it('changing between existing HTTP protocols preserves the authored model roster', () => {
    mount({
      keys: [
        {
          id: 'http',
          name: 'HTTP fixture',
          protocol: 'openai-compatible',
          baseUrl: 'https://fixture.invalid',
          apiKey: '',
          models: [{ id: 'fixture-a', alias: 'A', capability: 'text', enabled: true }],
        },
      ],
    });
    fireEvent.click(screen.getByRole('button', { name: /^HTTP fixture/ }));
    fireEvent.change(screen.getByLabelText('settings.modelProtocol'), {
      target: { value: 'anthropic-compatible' },
    });
    expect(within(row('fixture-a')).getByRole('switch')).toBeChecked();
    expect(screen.getByLabelText('settings.baseUrl')).toHaveValue('https://fixture.invalid');
    expect(window.closureDesktop.models.discoverCliProvider).not.toHaveBeenCalled();
  });

  it.each(protocols)(
    '%s round-trips config refs, old settings and selected models without HTTP credentials',
    (protocol) => {
      const key: ApiKeyEntry = {
        id: 'cli',
        name: 'CLI',
        protocol,
        cliExecutable: 'C:/fixture.exe',
        cliConfigRef: 'fixture-ref',
        models: [
          {
            id: 'fixture-a',
            alias: 'A',
            capability: 'text',
            enabled: true,
            defaults: { contextWindow: 1024 },
          },
        ],
      };
      const draft = keyToDraft(key);
      expect(isKeyDirty(draft, key)).toBe(false);
      expect(draftToKey(draft, 'unused')).toEqual({ ...key, apiKey: '' });
      const http = draftToKey(
        {
          ...draft,
          protocol: 'openai-compatible',
          baseUrl: 'https://fixture.invalid',
          apiKey: 'synthetic',
        },
        'unused',
      );
      expect(http.cliConfigRef).toBeUndefined();
      expect(http.cliExecutable).toBeUndefined();
      expect(listNovelTextModelRefs([key])).toEqual([]);
      expect(listNovelTextModelRefs([key], { includeCli: true })).toHaveLength(
        protocol === 'codex-cli' ? 0 : 1,
      );
      expect(resolveNovelModelRuntime([key], { keyId: key.id, modelId: 'fixture-a' })).toBeNull();
      expect(isKeyDirty({ ...emptyKeyDraft(), protocol }, undefined)).toBe(true);
    },
  );

  it.each(['zh-CN', 'en-US'] as const)(
    '%s has all CLI status, availability, protocol and consent labels',
    (locale) => {
      for (const name of ['cliBudgetHint', 'cliConsentTextOnlyHint', 'cliConsentRetry']) {
        expect(translate(locale, `settings.${name}`)).not.toBe(`settings.${name}`);
      }
      const keys = [
        'protocolCodexCli',
        'protocolClaudeCodeCli',
        'cliAutoDetectHint',
        'cliExecutableAutoPlaceholder',
        'cliConfigRef',
        'cliConfigRefHint',
        'cliConfigRefPlaceholder',
        'cliConnectionStatus',
        'cliChecking',
        'cliNotChecked',
        'cliDetectedExecutable',
        'cliDetectedVersion',
        'cliLastChecked',
        'cliProjectDialogueHint',
        'cliLoginProviderHint',
        'cliUnsupportedVersion',
        'cliUnavailable',
        'cliSavedModelsNeedCheck',
        'cliModelAvailable',
        'cliModelCatalog',
        'cliModelUnavailable',
        'cliModelUnchecked',
        'cliToolsSection',
        'cliCatalogRefreshed',
        'cliConsentTitle',
        'cliConsentDisclosure',
        'cliConsentLoading',
        'cliConsentMissing',
        'cliConsentOk',
        'cliConsentDeclined',
        'cliConsentRevoked',
        'cliConsentConflict',
        'cliConsentConflictHint',
        'cliConsentFailed',
        'cliConsentGrant',
        'cliConsentTextOnly',
        'cliConsentRevoke',
        'cliConsentRecheck',
        ...[
          'ready',
          'not-installed',
          'not-authenticated',
          'unsupported-version',
          'unavailable',
        ].map((status) => `cliStatus.${status}`),
      ];
      for (const name of keys) {
        const key = `settings.${name}`;
        expect(translate(locale, key)).not.toBe(key);
      }
    },
  );
});
