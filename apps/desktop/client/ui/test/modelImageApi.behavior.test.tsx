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
import type { ApiKeyEntry, ModelConfig, RemoteModel } from '@closure/shared-contracts';
import { ModelSettingsPage } from '../src/features/model-settings/ModelSettingsPage';
import { useModelLibrary } from '../src/features/model-settings/useModelLibrary';
import {
  draftToKey,
  findKeyDraftIssue,
  isKeyDirty,
  keyToDraft,
} from '../src/features/model-settings/utils';
import { useAppStore } from '../src/shared/store/appStore';
import { translate } from '../src/shared/i18n/useI18n';

const t = (key: string) => key;
const image = {
  id: 'selected-image',
  alias: 'Selected image',
  capability: 'image' as const,
  enabled: true,
};
const text = {
  id: 'existing-text',
  alias: 'Existing text',
  capability: 'text' as const,
  enabled: true,
  defaults: { temperature: 0.7 },
};
const key: ApiKeyEntry = {
  id: 'selected-provider',
  name: 'Selected provider',
  protocol: 'openai-compatible',
  baseUrl: 'https://selected.invalid/v1',
  apiKey: 'synthetic-key',
  customHeaders: { 'X-Route-Tag': 'existing' },
  timeoutSeconds: 90,
  streamingDisabled: true,
  verifySsl: true,
  clientIdentity: 'closure',
  models: [image, text],
};

function open(keyValue: ApiKeyEntry = key) {
  const save = vi.fn<(config: ModelConfig) => Promise<void>>().mockResolvedValue(undefined);
  render(<ModelSettingsPage t={t} modelConfig={{ keys: [keyValue] }} setModelConfig={save} />);
  fireEvent.click(screen.getByRole('button', { name: /^Selected provider/ }));
  return save;
}

function expand(alias: string) {
  fireEvent.click(screen.getByRole('button', { name: alias, expanded: false }));
}

describe('per-model image API format', () => {
  beforeEach(() => {
    useAppStore.setState({ appendOutputEntry: vi.fn() });
    window.closureDesktop = {
      models: { listRemoteModels: vi.fn().mockResolvedValue([]) },
    } as unknown as typeof window.closureDesktop;
  });
  afterEach(cleanup);

  it('provides every selector and validation label in both existing locales', () => {
    for (const locale of ['zh-CN', 'en-US']) {
      for (const name of [
        'modelImageApi',
        'modelImageApiDefault',
        'modelImageApiNovelAI',
        'modelImageApiInvalid',
      ]) {
        const messageKey = `settings.${name}`;
        expect(translate(locale, messageKey)).not.toBe(messageKey);
      }
    }
  });

  it('loads saved NovelAI and preserves it through the existing Save action', async () => {
    const saved: ApiKeyEntry = { ...key, models: [{ ...image, imageApi: 'novelai' }, text] };
    const save = open(saved);
    expand(image.alias);
    expect(screen.getByRole('combobox', { name: 'settings.modelImageApi' })).toHaveValue('novelai');
    expect(screen.getByRole('button', { name: 'settings.applyChanges' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('settings.profileName'), {
      target: { value: 'Renamed provider' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'settings.applyChanges' }));
    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(save.mock.calls[0]![0].keys[0]).toEqual({
      ...saved,
      localService: false,
      name: 'Renamed provider',
    });
  });

  it('sets NovelAI only on the selected image model without changing connection or text settings', async () => {
    const save = open();
    expand(image.alias);
    const selector = screen.getByRole('combobox', { name: 'settings.modelImageApi' });
    expect(selector).toHaveValue('');
    expect(
      within(selector)
        .getAllByRole('option')
        .map((option) => (option as HTMLOptionElement).value),
    ).toEqual(['', 'novelai']);
    fireEvent.change(selector, { target: { value: 'novelai' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.applyChanges' }));
    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(save.mock.calls[0]![0].keys[0]).toEqual({
      ...key,
      localService: false,
      models: [{ ...image, imageApi: 'novelai' }, text],
    });
  });

  it('clears to absence and discards back to the saved format honestly', async () => {
    const save = open({ ...key, models: [{ ...image, imageApi: 'novelai' }, text] });
    expand(image.alias);
    fireEvent.change(screen.getByLabelText('settings.modelImageApi'), { target: { value: '' } });
    expect(screen.getByRole('button', { name: 'settings.applyChanges' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'settings.discardChanges' }));
    expect(screen.getByLabelText('settings.modelImageApi')).toHaveValue('novelai');
    fireEvent.change(screen.getByLabelText('settings.modelImageApi'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.applyChanges' }));
    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(save.mock.calls[0]![0].keys[0]).toEqual({ ...key, localService: false });
    expect(save.mock.calls[0]![0].keys[0]!.models[0]).not.toHaveProperty('imageApi');
  });

  it('offers no image format selector for text, Google or CLI connections and preserves Google config', () => {
    open();
    expand(text.alias);
    expect(screen.queryByLabelText('settings.modelImageApi')).toBeNull();
    cleanup();
    const google: ApiKeyEntry = {
      ...key,
      protocol: 'google-generative-ai',
      google: { channel: 'gemini-developer', identity: 'selected-google' },
      baseUrl: undefined,
      models: [{ ...image, id: 'gemini-image' }],
    };
    open(google);
    expand(image.alias);
    expect(screen.queryByLabelText('settings.modelImageApi')).toBeNull();
    const googleDraft = keyToDraft(google);
    expect(isKeyDirty(googleDraft, google)).toBe(false);
    expect(draftToKey(googleDraft, google.id)).toMatchObject({
      protocol: google.protocol,
      google: google.google,
      apiKey: key.apiKey,
      models: google.models,
    });
    cleanup();
    render(
      <ModelSettingsPage
        t={t}
        modelConfig={{
          keys: [{ id: key.id, name: key.name, protocol: 'claude-code-cli', models: [image] }],
        }}
        setModelConfig={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /^Selected provider/ }));
    expand(image.alias);
    expect(screen.queryByLabelText('settings.modelImageApi')).toBeNull();
  });

  it('clears the authored format when the protocol changes and does not restore it on return', async () => {
    const save = open({ ...key, models: [{ ...image, imageApi: 'novelai' }, text] });
    expand(image.alias);
    fireEvent.change(screen.getByLabelText('settings.modelProtocol'), {
      target: { value: 'anthropic-compatible' },
    });
    expect(screen.queryByLabelText('settings.modelImageApi')).toBeNull();
    fireEvent.change(screen.getByLabelText('settings.modelProtocol'), {
      target: { value: 'openai-compatible' },
    });
    expect(screen.getByLabelText('settings.modelImageApi')).toHaveValue('');
    fireEvent.click(screen.getByRole('button', { name: 'settings.applyChanges' }));
    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(save.mock.calls[0]![0].keys[0]).toEqual({ ...key, localService: false });
  });

  it('clears the format on refreshed capability changes and preserves unchanged image choices', async () => {
    const remote = vi.fn<() => Promise<RemoteModel[]>>().mockResolvedValue([{ ...image }]);
    window.closureDesktop = {
      models: { listRemoteModels: remote },
    } as unknown as typeof window.closureDesktop;
    const save = open({ ...key, models: [{ ...image, imageApi: 'novelai' }, text] });
    expand(image.alias);
    fireEvent.click(screen.getByRole('button', { name: 'settings.refreshModels' }));
    await waitFor(() => expect(remote).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'settings.refreshModels' })).toBeEnabled(),
    );
    expect(screen.getByLabelText('settings.modelImageApi')).toHaveValue('novelai');
    remote.mockResolvedValue([{ ...image, capability: 'text' }]);
    fireEvent.click(screen.getByRole('button', { name: 'settings.refreshModels' }));
    await waitFor(() => expect(screen.queryByLabelText('settings.modelImageApi')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'settings.applyChanges' }));
    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(save.mock.calls[0]![0].keys[0]!.models[0]).toEqual({ ...image, capability: 'text' });
  });

  it('clears direct capability edits and rejects unknown formats before the save boundary', () => {
    const saved: ApiKeyEntry = { ...key, models: [{ ...image, imageApi: 'novelai' }] };
    const { result } = renderHook(() =>
      useModelLibrary({ modelConfig: { keys: [saved] }, setModelConfig: vi.fn(), t }),
    );
    act(() => result.current.selectKey(saved));
    act(() => result.current.updateModelEntry(0, { capability: 'text' }));
    expect(result.current.draft.models[0]!.imageApi).toBeUndefined();
    const draft = keyToDraft(saved);
    Object.assign(draft.models[0]!, { imageApi: 'unknown-format' });
    expect(findKeyDraftIssue(draft)).toEqual({
      key: 'settings.modelImageApiInvalid',
      vars: { model: image.id },
    });
  });
});
