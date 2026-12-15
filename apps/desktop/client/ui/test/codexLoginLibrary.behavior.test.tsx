import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ApiKeyEntry,
  CliDiscoveryResult,
  CliProtocol,
  ModelConfig,
} from '@closure/shared-contracts';
import { modelConfigSaveSchema } from '@closure/shared-contracts';
import { ModelSettingsPage } from '../src/features/model-settings/ModelSettingsPage';
import { useModelLibrary } from '../src/features/model-settings/useModelLibrary';
import { useRolesSave } from '../src/features/model-settings/useRolesSave';
import { useAppStore } from '../src/shared/store/appStore';
import { managedCodexErrorMessage } from '../src/shared/model/managedCodexError';
import { translate } from '../src/shared/i18n/useI18n';
import { buildTaskModelOptions } from '../src/features/model-settings/rolesModel';
import { groupEnabledModelsByCapability } from '../src/shared/model/novelModel';

const reference = 'codex-dedicated:v1:owned-login-reference-12345';
const key = (protocol: CliProtocol = 'codex-cli', cliConfigRef = ''): ApiKeyEntry => ({
  id: 'saved',
  name: 'Owned connection',
  protocol,
  apiKey: '',
  cliConfigRef,
  models: [
    {
      id: 'chosen-model',
      alias: 'Author choice',
      capability: protocol === 'codex-cli' ? 'image' : 'text',
      enabled: true,
    },
  ],
});
const t = (name: string) => name;
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
beforeEach(() => {
  useAppStore.setState({
    modelConfig: { keys: [key()] },
    outputEntries: [],
    appendOutputEntry: vi.fn(),
  });
  Object.assign(window, {
    closureDesktop: {
      models: {
        discoverCliProvider: vi.fn(async (input: { protocol: CliProtocol }) => ({
          protocol: input.protocol,
          checkedAt: 1,
          status: 'not-authenticated',
          models: [],
          detail: 'codex-dedicated-login-required',
        })),
        getCliBridgeConsent: vi.fn(async (protocol: CliProtocol) => ({
          protocol,
          state: 'missing-consent',
          conflicts: [],
        })),
        discoverCodexImageModels: vi.fn(async () => ({
          protocol: 'codex-cli',
          checkedAt: 1,
          status: 'not-authenticated',
          models: [],
          detail: 'codex-dedicated-login-required',
        })),
        startCodexImageLogin: vi.fn(),
      },
      settings: { saveModelConfig: vi.fn(async () => {}), loadModelConfig: vi.fn() },
    },
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

async function openPage(entry: ApiKeyEntry, localize = t) {
  render(
    <ModelSettingsPage
      modelConfig={{ keys: [entry] }}
      setModelConfig={vi.fn(async () => {})}
      t={localize}
    />,
  );
  fireEvent.click(await screen.findByRole('button', { name: /^Owned connection/ }));
  await waitFor(() =>
    expect(
      entry.protocol === 'codex-cli'
        ? window.closureDesktop.models.discoverCodexImageModels
        : window.closureDesktop.models.discoverCliProvider,
    ).toHaveBeenCalled(),
  );
}
function library() {
  return renderHook(() => {
    const config = useAppStore((state) => state.modelConfig);
    return useModelLibrary({
      modelConfig: config,
      setModelConfig: useAppStore.getState().setModelConfig,
      t,
    });
  });
}

describe('dedicated login ordinary Settings readback and guidance', () => {
  it('shows retired Codex text settings without discovery or login and preserves the saved role identity', async () => {
    const old: ApiKeyEntry = {
      ...key(),
      models: [{ id: 'old-text', alias: 'Original text', capability: 'text', enabled: true }],
    };
    const config: ModelConfig = {
      keys: [old],
      taskModels: { dialogue: { keyId: old.id, modelId: 'old-text' } },
    };
    const before = structuredClone(config);
    render(<ModelSettingsPage modelConfig={config} setModelConfig={vi.fn(async () => {})} t={t} />);
    fireEvent.click(await screen.findByRole('button', { name: /^Owned connection/ }));
    expect(screen.getByText('settings.codexRetiredTitle')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'settings.codexLogin.connect' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'settings.refreshModels' })).toBeNull();
    expect(buildTaskModelOptions(config, t, false)).toEqual([]);
    expect(groupEnabledModelsByCapability(config.keys, () => true)).toEqual({
      matching: [],
      others: [],
    });
    expect(window.closureDesktop.models.discoverCliProvider).not.toHaveBeenCalled();
    expect(window.closureDesktop.models.discoverCodexImageModels).not.toHaveBeenCalled();
    expect(window.closureDesktop.models.startCodexImageLogin).not.toHaveBeenCalled();
    expect(window.closureDesktop.settings.saveModelConfig).not.toHaveBeenCalled();
    expect(config).toEqual(before);
  });

  it('uses only the saved image catalog port and never retypes a retained text model during discovery', async () => {
    const old = key();
    const originalText: ApiKeyEntry['models'][number] = {
      id: 'chosen-model',
      alias: 'Keep text',
      capability: 'text',
      enabled: true,
    };
    const mixed: ApiKeyEntry = {
      ...old,
      models: [
        originalText,
        { id: 'image-existing', alias: 'Image', capability: 'image', enabled: true },
      ],
    };
    useAppStore.setState({ modelConfig: { keys: [mixed] } });
    vi.mocked(window.closureDesktop.models.discoverCodexImageModels).mockResolvedValue({
      protocol: 'codex-cli',
      status: 'catalog',
      checkedAt: 1,
      models: [
        { id: 'chosen-model', name: 'Same catalog ID', availability: 'catalog' },
        { id: 'new-image', name: 'New image target', availability: 'catalog' },
      ],
    });
    const hook = library();
    act(() => hook.result.current.selectKey(mixed));
    await waitFor(() =>
      expect(window.closureDesktop.models.discoverCodexImageModels).toHaveBeenCalledExactlyOnceWith(
        { providerId: mixed.id },
      ),
    );
    await waitFor(() =>
      expect(
        hook.result.current.draft.models.find((model) => model.id === 'new-image'),
      ).toMatchObject({ capability: 'image', enabled: false }),
    );
    expect(hook.result.current.draft.models[0]).toMatchObject(originalText);
    expect(window.closureDesktop.models.discoverCliProvider).not.toHaveBeenCalled();
    expect(window.closureDesktop.settings.saveModelConfig).not.toHaveBeenCalled();
  });

  // A fresh private profile has no catalog/auth yet; saved selection is still
  // required before the official login action can establish that authentication.
  it.each(['confirmed', 'rejected'] as const)(
    'makes fresh dedicated login reachable only after the empty connection save is %s',
    async (outcome) => {
      useAppStore.setState({ modelConfig: { keys: [] } });
      vi.mocked(window.closureDesktop.models.discoverCodexImageModels).mockResolvedValue({
        protocol: 'codex-cli',
        checkedAt: 1,
        status: 'unavailable',
        detail: 'codex-default-auth-file-unavailable',
        models: [],
      });
      vi.mocked(window.closureDesktop.settings.saveModelConfig).mockImplementation(
        async (config) => {
          expect(modelConfigSaveSchema.safeParse(config).success).toBe(true);
          if (outcome === 'rejected') throw new Error('codex-login-stale-selection');
        },
      );
      vi.mocked(window.closureDesktop.settings.loadModelConfig).mockResolvedValue({ keys: [] });
      function SavedSettings() {
        const config = useAppStore((state) => state.modelConfig);
        return (
          <ModelSettingsPage
            modelConfig={config}
            setModelConfig={useAppStore.getState().setModelConfig}
            t={t}
          />
        );
      }
      render(<SavedSettings />);
      fireEvent.click(screen.getByRole('button', { name: 'settings.emptyAction' }));
      fireEvent.change(screen.getByLabelText('settings.profileName'), {
        target: { value: 'Fresh Codex' },
      });
      fireEvent.change(screen.getByLabelText('settings.modelProtocol'), {
        target: { value: 'codex-cli' },
      });
      const connect = screen.getByRole('button', { name: 'settings.codexLogin.connect' });
      expect(connect).toBeDisabled();
      expect(window.closureDesktop.models.discoverCodexImageModels).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: 'settings.applyChanges' }));
      await waitFor(() =>
        expect(window.closureDesktop.settings.saveModelConfig).toHaveBeenCalledOnce(),
      );
      const saved = vi.mocked(window.closureDesktop.settings.saveModelConfig).mock.calls[0][0];
      expect(saved.keys).toHaveLength(1);
      expect(saved.keys[0]).toEqual({
        id: 'key_001',
        name: 'Fresh Codex',
        protocol: 'codex-cli',
        apiKey: '',
        models: [],
      });
      expect(saved.taskModels).toBeUndefined();
      if (outcome === 'confirmed') {
        await waitFor(() => expect(connect).toBeEnabled());
        expect(useAppStore.getState().modelConfig.keys[0]).toEqual(saved.keys[0]);
        expect(screen.getByRole('button', { name: 'settings.applyChanges' })).toBeDisabled();
      } else {
        await waitFor(() =>
          expect(screen.getByText('settings.modelSaveRejected')).toBeInTheDocument(),
        );
        expect(connect).toBeDisabled();
        expect(useAppStore.getState().modelConfig.keys).toHaveLength(0);
        expect(screen.getByRole('button', { name: 'settings.applyChanges' })).toBeEnabled();
      }
      expect(window.closureDesktop.models.startCodexImageLogin).not.toHaveBeenCalled();
    },
  );

  it('can save a changed executable on an unconfigured saved Codex connection without inventing models', async () => {
    const original = { ...key(), models: [] };
    useAppStore.setState({ modelConfig: { keys: [original] } });
    const hook = library();
    act(() => hook.result.current.selectKey(original));
    act(() => hook.result.current.updateDraft({ cliExecutable: 'C:/owned/codex.exe' }));
    await act(async () => {
      expect(await hook.result.current.applyDraft()).toBe(true);
    });
    expect(
      vi.mocked(window.closureDesktop.settings.saveModelConfig).mock.calls[0][0].keys[0],
    ).toEqual({
      id: 'saved',
      name: 'Owned connection',
      protocol: 'codex-cli',
      apiKey: '',
      models: [],
      cliExecutable: 'C:/owned/codex.exe',
    });
    expect(hook.result.current.dirty).toBe(false);
    expect(hook.result.current.draft.models).toHaveLength(0);
    expect(window.closureDesktop.models.startCodexImageLogin).not.toHaveBeenCalled();
  });

  it.each([
    { protocol: 'antigravity-cli', configRef: '' },
    { protocol: 'claude-code-cli', configRef: '' },
    { protocol: 'openai-compatible', configRef: '' },
    { protocol: 'codex-cli', configRef: 'C:/owned/api-config.json' },
    { protocol: 'codex-cli', configRef: reference },
  ] as const)(
    'keeps the empty-model refusal for $protocol with explicit reference $configRef',
    async ({ protocol, configRef }) => {
      const hook = library();
      act(() => hook.result.current.startNewKey());
      act(() =>
        hook.result.current.updateDraft({
          protocol,
          cliConfigRef: configRef,
          name: 'Unconfigured',
          ...(protocol === 'openai-compatible'
            ? { baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test' }
            : {}),
        }),
      );
      await act(async () => {
        expect(await hook.result.current.applyDraft()).toBe(false);
      });
      expect(hook.result.current.saveError).toBe('settings.noModelsWarning');
      expect(window.closureDesktop.settings.saveModelConfig).not.toHaveBeenCalled();
      expect(window.closureDesktop.models.startCodexImageLogin).not.toHaveBeenCalled();
    },
  );

  it.each([
    { obsolete: 'success', settles: 'before-current' },
    { obsolete: 'failure', settles: 'before-current' },
    { obsolete: 'success', settles: 'after-current' },
    { obsolete: 'failure', settles: 'after-current' },
  ] as const)(
    'debounces the newest CLI source without waiting for obsolete $obsolete $settles',
    async ({ obsolete, settles }) => {
      vi.useFakeTimers();
      const first = deferred<CliDiscoveryResult>(),
        latest = deferred<CliDiscoveryResult>();
      const discover = vi.mocked(window.closureDesktop.models.discoverCliProvider);
      discover.mockReturnValueOnce(first.promise).mockReturnValueOnce(latest.promise);
      const mounted = library();
      try {
        act(() => mounted.result.current.selectKey(key('antigravity-cli')));
        await act(async () => {
          await vi.advanceTimersByTimeAsync(250);
        });
        expect(discover).toHaveBeenCalledTimes(1);
        for (const executable of ['C:/edit-one.exe', 'C:/edit-two.exe']) {
          act(() => mounted.result.current.updateDraft({ cliExecutable: executable }));
          await act(async () => {
            await vi.advanceTimersByTimeAsync(100);
          });
          expect(discover).toHaveBeenCalledTimes(1);
        }
        act(() => mounted.result.current.updateDraft({ cliExecutable: 'C:/latest.exe' }));
        await act(async () => {
          await vi.advanceTimersByTimeAsync(249);
        });
        expect(discover).toHaveBeenCalledTimes(1);
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1);
        });
        // One current intent can run while the old non-cancellable IPC promise is outstanding.
        expect(discover).toHaveBeenCalledTimes(2);
        expect(discover).toHaveBeenLastCalledWith({
          protocol: 'antigravity-cli',
          executable: 'C:/latest.exe',
        });
        const settleObsolete = async () =>
          act(async () => {
            if (obsolete === 'failure') first.reject(new Error('obsolete discovery failed'));
            else
              first.resolve({
                protocol: 'antigravity-cli',
                status: 'catalog',
                checkedAt: 1,
                models: [{ id: 'obsolete-model', name: 'Obsolete', availability: 'catalog' }],
              });
          });
        if (settles === 'before-current') {
          await settleObsolete();
          expect(mounted.result.current.refreshing).toBe(true);
          expect(mounted.result.current.cliDiscovery).toBeNull();
          expect(mounted.result.current.draft.models.map((model) => model.id)).toEqual([
            'chosen-model',
          ]);
        }
        await act(async () => {
          latest.resolve({
            protocol: 'antigravity-cli',
            status: 'catalog',
            checkedAt: 2,
            executable: 'C:/latest.exe',
            models: [{ id: 'fresh-model', name: 'Fresh', availability: 'catalog' }],
          });
        });
        if (settles === 'after-current') await settleObsolete();
        expect(discover).toHaveBeenCalledTimes(2);
        expect(mounted.result.current.cliDiscovery?.checkedAt).toBe(2);
        expect(mounted.result.current.cliDiscovery?.executable).toBe('C:/latest.exe');
        expect(mounted.result.current.draft.models.map((model) => model.id)).toEqual([
          'chosen-model',
          'fresh-model',
        ]);
        expect(mounted.result.current.remoteModels.map((model) => model.id)).toEqual([
          'fresh-model',
        ]);
        expect(mounted.result.current.draft.cliExecutable).toBe('C:/latest.exe');
        expect(mounted.result.current.refreshing).toBe(false);
        expect(mounted.result.current.refreshError).toBeNull();
        expect(mounted.result.current.cliLoginHint).toBe(false);
        expect(useAppStore.getState().appendOutputEntry).not.toHaveBeenCalled();
        expect(window.closureDesktop.settings.saveModelConfig).not.toHaveBeenCalled();
      } finally {
        mounted.unmount();
        vi.useRealTimers();
      }
    },
  );

  it('discards pending CLI discovery on unmount without cancelling another owner or publishing late data', async () => {
    vi.useFakeTimers();
    const held = deferred<CliDiscoveryResult>();
    const discover = vi
      .mocked(window.closureDesktop.models.discoverCodexImageModels)
      .mockReturnValueOnce(held.promise);
    const mounted = library();
    try {
      act(() => mounted.result.current.selectKey(key()));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(250);
      });
      act(() => mounted.result.current.updateDraft({ cliConfigRef: 'C:/new-source.json' }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(249);
      });
      expect(discover).toHaveBeenCalledTimes(1);
      mounted.unmount();
      await act(async () => {
        held.resolve({ protocol: 'codex-cli', status: 'catalog', checkedAt: 3, models: [] });
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
      expect(discover).toHaveBeenCalledTimes(1);
      expect(window.closureDesktop.settings.saveModelConfig).not.toHaveBeenCalled();
    } finally {
      mounted.unmount();
      vi.useRealTimers();
    }
  });
  it.each(['en-US', 'zh-CN'] as const)(
    'shows dedicated sign-in guidance for not-authenticated Codex in %s',
    async (language) => {
      const localize = (name: string) => translate(language, name);
      await openPage(key(), localize);
      await waitFor(() =>
        expect(
          screen.getAllByText(localize('settings.codexLogin.required')).length,
        ).toBeGreaterThan(0),
      );
      expect(screen.queryByText(localize('settings.cliLoginProviderHint'))).toBeNull();
      expect(
        screen.getByRole('button', { name: localize('settings.codexLogin.connect') }),
      ).toBeEnabled();
      expect(window.closureDesktop.models.startCodexImageLogin).not.toHaveBeenCalled();
    },
  );

  it('keeps explicit API-config authentication guidance and selection intact', async () => {
    vi.mocked(window.closureDesktop.models.discoverCodexImageModels).mockResolvedValue({
      protocol: 'codex-cli',
      checkedAt: 1,
      status: 'not-authenticated',
      models: [],
      detail: 'codex-auth-reference-required',
    });
    await openPage(key('codex-cli', 'C:/owned-api/config.json'));
    await waitFor(() =>
      expect(screen.getByText('settings.cliLoginProviderHint')).toBeInTheDocument(),
    );
    expect(screen.queryByText('settings.codexLogin.required')).toBeNull();
    expect(screen.getByLabelText('settings.cliConfigRef')).toHaveValue('C:/owned-api/config.json');
    expect(window.closureDesktop.models.startCodexImageLogin).not.toHaveBeenCalled();
  });

  it.each(['antigravity-cli', 'claude-code-cli'] as const)(
    'keeps the existing %s login guidance',
    async (protocol) => {
      vi.mocked(window.closureDesktop.models.discoverCliProvider).mockResolvedValue({
        protocol,
        checkedAt: 1,
        status: 'not-authenticated',
        models: [],
      });
      await openPage(key(protocol));
      await waitFor(() =>
        expect(screen.getByText('settings.cliLoginProviderHint')).toBeInTheDocument(),
      );
      expect(screen.queryByText('settings.codexLogin.required')).toBeNull();
    },
  );

  it('merges only the committed opaque reference while retaining name and model edits made during readback', async () => {
    const pending = deferred<ModelConfig>();
    vi.mocked(window.closureDesktop.settings.loadModelConfig).mockReturnValue(pending.promise);
    const hook = library();
    act(() => hook.result.current.selectKey(key()));
    let completed!: Promise<void>;
    act(() => {
      completed = hook.result.current.completeCodexLogin('saved');
    });
    act(() => {
      hook.result.current.updateDraft({ name: 'Author edit' });
      hook.result.current.updateModelEntry(0, { alias: 'Edited model' });
    });
    await act(async () => {
      pending.resolve({ keys: [{ ...key(), cliConfigRef: reference }] });
      await completed;
    });
    expect(hook.result.current.draft).toMatchObject({
      name: 'Author edit',
      cliConfigRef: reference,
    });
    expect(hook.result.current.draft.models[0].alias).toBe('Edited model');
    expect(hook.result.current.dirty).toBe(true);
    expect(window.closureDesktop.settings.saveModelConfig).not.toHaveBeenCalled();
    await act(async () => {
      expect(await hook.result.current.applyDraft()).toBe(true);
    });
    expect(
      vi.mocked(window.closureDesktop.settings.saveModelConfig).mock.calls[0][0].keys[0],
    ).toMatchObject({ name: 'Author edit', cliConfigRef: reference });
  });

  it('preserves an explicitly changed connection source instead of replacing it after readback', async () => {
    const pending = deferred<ModelConfig>();
    vi.mocked(window.closureDesktop.settings.loadModelConfig).mockReturnValue(pending.promise);
    const hook = library();
    act(() => hook.result.current.selectKey(key()));
    let completed!: Promise<void>;
    act(() => {
      completed = hook.result.current.completeCodexLogin('saved');
    });
    act(() => hook.result.current.updateDraft({ cliConfigRef: 'C:/author-choice/config.json' }));
    await act(async () => {
      pending.resolve({ keys: [{ ...key(), cliConfigRef: reference }] });
      await completed;
    });
    expect(hook.result.current.draft.cliConfigRef).toBe('C:/author-choice/config.json');
    expect(window.closureDesktop.settings.saveModelConfig).not.toHaveBeenCalled();
  });

  it('uses the ordinary catalog refresh after readback without writing settings or replacing models and roles', async () => {
    const config: ModelConfig = {
      keys: [{ ...key(), cliConfigRef: reference }],
      taskModels: { dialogue: { keyId: 'saved', modelId: 'chosen-model' } },
    };
    vi.mocked(window.closureDesktop.settings.loadModelConfig).mockResolvedValue(config);
    vi.mocked(window.closureDesktop.models.discoverCodexImageModels).mockResolvedValue({
      protocol: 'codex-cli',
      checkedAt: 1,
      status: 'catalog',
      models: [],
    });
    const hook = library();
    act(() => hook.result.current.selectKey(key()));
    await act(async () => {
      await hook.result.current.completeCodexLogin('saved');
    });
    await waitFor(() =>
      expect(window.closureDesktop.models.discoverCodexImageModels).toHaveBeenCalledWith({
        providerId: 'saved',
      }),
    );
    expect(hook.result.current.draft.models[0]).toMatchObject({
      id: 'chosen-model',
      alias: 'Author choice',
      enabled: true,
    });
    expect(useAppStore.getState().modelConfig).toEqual(config);
    expect(window.closureDesktop.settings.saveModelConfig).not.toHaveBeenCalled();
  });

  it('keeps a Codex retirement rejection dirty and retryable against the actual saved baseline', async () => {
    useAppStore.setState({ modelConfig: { keys: [key('codex-cli', reference)] } });
    const before = useAppStore.getState().modelConfig;
    vi.mocked(window.closureDesktop.settings.loadModelConfig).mockResolvedValueOnce(before);
    vi.mocked(window.closureDesktop.settings.saveModelConfig).mockRejectedValueOnce(
      new Error('codex-login-write-unconfirmed'),
    );
    const hook = library();
    act(() => hook.result.current.selectKey(before.keys[0]));
    act(() => hook.result.current.updateDraft({ name: 'Retry this edit', cliConfigRef: '' }));
    await act(async () => {
      expect(await hook.result.current.applyDraft()).toBe(false);
    });
    expect(useAppStore.getState().modelConfig).toBe(before);
    expect(hook.result.current.draft.name).toBe('Retry this edit');
    expect(hook.result.current.dirty).toBe(true);
    expect(hook.result.current.saveError).toBe('settings.modelSaveRejected');
    expect(window.closureDesktop.settings.loadModelConfig).toHaveBeenCalledOnce();
    await act(async () => {
      expect(await hook.result.current.applyDraft()).toBe(true);
    });
    expect(useAppStore.getState().modelConfig.keys[0].name).toBe('Retry this edit');
    expect(hook.result.current.dirty).toBe(false);
    expect(window.closureDesktop.settings.saveModelConfig).toHaveBeenCalledTimes(2);
  });

  it.each(
    (['change', 'delete'] as const).flatMap((action) => [
      { action, message: 'codex-login-publication-uncertain', published: true },
      { action, message: 'codex-login-publication-unavailable', published: false },
      { action, message: 'codex-dedicated-publication-uncertain', published: false },
    ]),
  )(
    'retains actual $action readback and the recovery message for $message',
    async ({ action, message, published }) => {
      const original = key('codex-cli', reference),
        committed: ModelConfig = {
          keys: !published
            ? [original]
            : action === 'delete'
              ? []
              : [{ ...original, cliConfigRef: '' }],
        };
      useAppStore.setState({ modelConfig: { keys: [original] } });
      vi.mocked(window.closureDesktop.settings.saveModelConfig).mockRejectedValueOnce(
        new Error(message),
      );
      vi.mocked(window.closureDesktop.settings.loadModelConfig).mockResolvedValueOnce(committed);
      const hook = library();
      act(() => hook.result.current.selectKey(original));
      if (action === 'delete') {
        act(() => hook.result.current.requestDelete(original.id));
        await act(async () => {
          await hook.result.current.confirmDelete();
        });
      } else {
        act(() => hook.result.current.updateDraft({ cliConfigRef: '' }));
        await act(async () => {
          expect(await hook.result.current.applyDraft()).toBe(false);
        });
        expect(hook.result.current.draft.cliConfigRef).toBe('');
      }
      expect(useAppStore.getState().modelConfig).toEqual(committed);
      expect(hook.result.current.saveError).toBe(managedCodexErrorMessage(message, t));
      expect(window.closureDesktop.settings.loadModelConfig).toHaveBeenCalledOnce();
      expect(window.closureDesktop.settings.saveModelConfig).toHaveBeenCalledOnce();
    },
  );

  it.each(['rejected', 'confirmed'] as const)(
    'cannot replace a newer dedicated readback with a delayed %s save',
    async (outcome) => {
      const pending = deferred<void>();
      vi.mocked(window.closureDesktop.settings.saveModelConfig).mockReturnValueOnce(
        pending.promise,
      );
      const next: ModelConfig = { keys: [{ ...key(), name: 'Old pending edit' }] };
      const saving = useAppStore.getState().setModelConfig(next);
      const observed = saving.catch(() => undefined);
      expect(useAppStore.getState().modelConfig).toBe(next);
      const current: ModelConfig = { keys: [{ ...key(), cliConfigRef: reference }] };
      vi.mocked(window.closureDesktop.settings.loadModelConfig).mockResolvedValueOnce(current);
      await useAppStore.getState().loadModelConfig();
      if (outcome === 'rejected') pending.reject(new Error('codex-login-stale-selection'));
      else pending.resolve();
      await observed;
      expect(useAppStore.getState().modelConfig).toBe(current);
      expect(window.closureDesktop.settings.loadModelConfig).toHaveBeenCalledOnce();
    },
  );

  it('does not publish a stale refusal readback over a newer successful edit', async () => {
    const before = useAppStore.getState().modelConfig,
      readback = deferred<ModelConfig>();
    vi.mocked(window.closureDesktop.settings.loadModelConfig).mockReturnValueOnce(readback.promise);
    vi.mocked(window.closureDesktop.settings.saveModelConfig).mockRejectedValueOnce(
      new Error('codex-login-stale-selection'),
    );
    const first = useAppStore
      .getState()
      .setModelConfig({ keys: [{ ...key(), name: 'Refused edit' }] });
    const observed = first.catch(() => undefined);
    await waitFor(() =>
      expect(window.closureDesktop.settings.loadModelConfig).toHaveBeenCalledOnce(),
    );
    const newer: ModelConfig = {
      keys: [{ ...key(), cliConfigRef: reference, name: 'Newer saved edit' }],
    };
    await useAppStore.getState().setModelConfig(newer);
    readback.resolve(before);
    await observed;
    expect(useAppStore.getState().modelConfig).toBe(newer);
    expect(window.closureDesktop.settings.saveModelConfig).toHaveBeenCalledTimes(2);
  });

  it('retains the original Codex rejection if readback fails and restores only the prior visible snapshot', async () => {
    const before = useAppStore.getState().modelConfig,
      rejection = new Error('codex-login-write-unconfirmed');
    vi.mocked(window.closureDesktop.settings.saveModelConfig).mockRejectedValueOnce(rejection);
    vi.mocked(window.closureDesktop.settings.loadModelConfig).mockRejectedValueOnce(
      new Error('owned-readback-refusal'),
    );
    await expect(
      useAppStore.getState().setModelConfig({ keys: [{ ...key(), name: 'Refused edit' }] }),
    ).rejects.toBe(rejection);
    expect(useAppStore.getState().modelConfig).toBe(before);
  });

  it('preserves two rapid HTTP role edits and does not republish an older successful response', async () => {
    const before: ModelConfig = {
      keys: [
        { ...key(), protocol: 'openai-compatible', baseUrl: 'https://fixture.invalid', apiKey: '' },
      ],
    };
    useAppStore.setState({ modelConfig: before });
    const first = deferred<void>(),
      second = deferred<void>();
    vi.mocked(window.closureDesktop.settings.saveModelConfig)
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const hook = renderHook(() => ({
      config: useAppStore((state) => state.modelConfig),
      persist: useRolesSave(t, useAppStore.getState().setModelConfig),
    }));
    const ref = { keyId: 'saved', modelId: 'chosen-model' };
    const next: ModelConfig = { ...before, taskModels: { dialogue: ref } };
    let savingFirst!: Promise<boolean>;
    act(() => {
      savingFirst = hook.result.current.persist(next, before);
    });
    expect(hook.result.current.config).toBe(next);
    const newer: ModelConfig = {
      ...hook.result.current.config,
      taskModels: { ...hook.result.current.config.taskModels, dispatch: ref },
    };
    let savingSecond!: Promise<boolean>;
    act(() => {
      savingSecond = hook.result.current.persist(newer, next);
    });
    expect(hook.result.current.config).toBe(newer);
    expect(
      vi.mocked(window.closureDesktop.settings.saveModelConfig).mock.calls[1][0].taskModels,
    ).toEqual({ dialogue: ref, dispatch: ref });
    await act(async () => {
      second.resolve();
      expect(await savingSecond).toBe(true);
      first.resolve();
      expect(await savingFirst).toBe(true);
    });
    expect(useAppStore.getState().modelConfig).toBe(newer);
    expect(window.closureDesktop.settings.loadModelConfig).not.toHaveBeenCalled();
  });

  it('preserves the existing HTTP role rejection and caller-owned rollback', async () => {
    const before: ModelConfig = { keys: [{ ...key(), protocol: 'openai-compatible', apiKey: '' }] };
    useAppStore.setState({ modelConfig: before });
    const hook = renderHook(() => useRolesSave(t, useAppStore.getState().setModelConfig));
    const pending = deferred<void>();
    vi.mocked(window.closureDesktop.settings.saveModelConfig).mockReturnValueOnce(pending.promise);
    const next = {
      ...before,
      taskModels: { dialogue: { keyId: 'saved', modelId: 'chosen-model' } },
    };
    let saving!: Promise<boolean>;
    act(() => {
      saving = hook.result.current(next, before);
    });
    expect(useAppStore.getState().modelConfig).toBe(next);
    await act(async () => {
      pending.reject(new Error('owned-save-refusal'));
      expect(await saving).toBe(false);
    });
    expect(useAppStore.getState().modelConfig).toBe(before);
    expect(window.closureDesktop.settings.loadModelConfig).not.toHaveBeenCalled();
    vi.mocked(window.closureDesktop.settings.saveModelConfig).mockRejectedValueOnce(
      new Error('owned-save-refusal'),
    );
    await expect(useAppStore.getState().setModelConfig(next)).rejects.toThrow('owned-save-refusal');
    expect(useAppStore.getState().modelConfig).toBe(next);
  });

  it('keeps a newer dedicated reference and edits when an older saved-provider confirmation returns', async () => {
    const pending = deferred<void>();
    vi.mocked(window.closureDesktop.settings.saveModelConfig).mockReturnValueOnce(pending.promise);
    const hook = library();
    act(() => hook.result.current.selectKey(key()));
    act(() => hook.result.current.updateDraft({ name: 'Older saved edit' }));
    let saving!: Promise<boolean>;
    act(() => {
      saving = hook.result.current.applyDraft();
    });
    const current: ModelConfig = {
      keys: [{ ...key(), name: 'Older saved edit', cliConfigRef: reference }],
    };
    vi.mocked(window.closureDesktop.settings.loadModelConfig).mockResolvedValueOnce(current);
    await act(async () => {
      await hook.result.current.completeCodexLogin('saved');
    });
    act(() => hook.result.current.updateDraft({ name: 'Newer author edit' }));
    await act(async () => {
      pending.resolve();
      expect(await saving).toBe(true);
    });
    expect(hook.result.current.draft).toMatchObject({
      name: 'Newer author edit',
      cliConfigRef: reference,
    });
    expect(hook.result.current.dirty).toBe(true);
    expect(useAppStore.getState().modelConfig).toBe(current);
    expect(window.closureDesktop.settings.saveModelConfig).toHaveBeenCalledOnce();
  });
});
