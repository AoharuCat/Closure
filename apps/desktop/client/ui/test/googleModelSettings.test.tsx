import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  ApiKeyEntry,
  ModelConfig,
  GoogleDesktopApi,
  GoogleCredentialView,
} from '@closure/shared-contracts';
import { ModelSettingsPage } from '../src/features/model-settings/ModelSettingsPage';
import { GoogleConnectionSection } from '../src/features/model-settings/GoogleConnectionSection';
import {
  emptyKeyDraft,
  keyToDraft,
  draftToKey,
  isKeyDirty,
} from '../src/features/model-settings/utils';

afterEach(cleanup);
const model = { id: 'gemini-2.5-pro', alias: 'Gemini', capability: 'text' as const, enabled: true };
const vertex: ApiKeyEntry = {
  id: 'google-selected',
  name: 'Selected Vertex',
  protocol: 'google-vertex',
  google: {
    channel: 'vertex',
    identity: 'selected@example.invalid',
    project: 'selected-project',
    location: 'global',
    credentialRef: 'google-selected:00000000-0000-0000-0000-000000000001',
  },
  models: [model],
};
const t = (key: string) => key;

describe('D4 deferred ADC import draft ownership', () => {
  function pendingImport() {
    let finish!: (value: GoogleCredentialView) => void;
    const pending = new Promise<GoogleCredentialView>((done) => {
      finish = done;
    });
    const select = vi.fn(() => pending);
    window.closureDesktop = {
      settings: { selectGoogleCredential: select },
    } as unknown as typeof window.closureDesktop & GoogleDesktopApi;
    const view: GoogleCredentialView = {
      credentialRef: 'google-selected:00000000-0000-0000-0000-000000000002',
      identity: 'selected@example.invalid',
      project: 'selected-project',
      location: 'global',
      sourceType: 'authorized_user',
      principal: 'unknown',
      quotaProject: 'unknown',
      billingProject: 'unknown',
    };
    return {
      select,
      complete: () =>
        act(async () => {
          finish(view);
          await pending;
        }),
    };
  }
  it('repairs an absent malformed Google selection through the existing picker and Save path', async () => {
    const pending = pendingImport();
    const save = vi.fn().mockResolvedValue(undefined);
    render(
      <ModelSettingsPage
        t={t}
        modelConfig={{ keys: [{ ...vertex, google: undefined }] }}
        setModelConfig={save}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /^Selected Vertex/ }));
    expect(screen.getByRole('button', { name: 'settings.googleImportCredential' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('settings.googleIdentity'), {
      target: { value: 'selected@example.invalid' },
    });
    fireEvent.change(screen.getByLabelText('settings.googleProject'), {
      target: { value: 'selected-project' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'settings.googleImportCredential' }));
    await waitFor(() => expect(pending.select).toHaveBeenCalledOnce());
    await pending.complete();
    fireEvent.click(screen.getByRole('button', { name: 'settings.applyChanges' }));
    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(save.mock.calls[0][0].keys[0]).toMatchObject({
      protocol: 'google-vertex',
      google: {
        channel: 'vertex',
        identity: 'selected@example.invalid',
        project: 'selected-project',
        location: 'global',
        credentialRef: 'google-selected:00000000-0000-0000-0000-000000000002',
      },
    });
    expect(save.mock.calls[0][0].keys[0]).not.toHaveProperty('apiKey');
  });
  it.each(['identity', 'project', 'location', 'safety'] as const)(
    'does not overwrite edited %s after a deferred import and saves the newer draft',
    async (field) => {
      const pending = pendingImport();
      const save = vi.fn().mockResolvedValue(undefined);
      render(<ModelSettingsPage t={t} modelConfig={{ keys: [vertex] }} setModelConfig={save} />);
      fireEvent.click(screen.getByRole('button', { name: /^Selected Vertex/ }));
      fireEvent.click(screen.getByRole('button', { name: 'settings.googleImportCredential' }));
      await waitFor(() => expect(pending.select).toHaveBeenCalledOnce());
      if (field === 'safety') {
        fireEvent.change(screen.getByLabelText('settings.googleSafety'), {
          target: { value: 'explicit' },
        });
        fireEvent.change(
          screen.getByLabelText('settings.googleCategory.HARM_CATEGORY_HARASSMENT'),
          { target: { value: 'OFF' } },
        );
      } else {
        fireEvent.change(
          screen.getByLabelText(
            {
              identity: 'settings.googleIdentity',
              project: 'settings.googleProject',
              location: 'settings.googleLocation',
            }[field],
          ),
          { target: { value: field === 'location' ? 'us-central1' : `new-${field}` } },
        );
      }
      await pending.complete();
      await waitFor(() =>
        expect(
          screen.getByRole('button', { name: 'settings.googleImportCredential' }),
        ).not.toBeDisabled(),
      );
      expect(
        screen.queryByText('google-selected:00000000-0000-0000-0000-000000000002'),
      ).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'settings.applyChanges' }));
      await waitFor(() => expect(save).toHaveBeenCalledOnce());
      const key = save.mock.calls[0][0].keys[0] as ApiKeyEntry;
      expect(key.google).toMatchObject({
        credentialRef: vertex.google!.channel === 'vertex' ? vertex.google!.credentialRef : '',
      });
      expect(key).not.toHaveProperty('apiKey');
      expect(key.google).toMatchObject(
        field === 'safety'
          ? { safety: { HARM_CATEGORY_HARASSMENT: 'OFF' } }
          : { [field]: field === 'location' ? 'us-central1' : `new-${field}` },
      );
    },
  );
  it('does not restore Vertex after a provider protocol switch and saves the selected Developer draft', async () => {
    const pending = pendingImport();
    const save = vi.fn().mockResolvedValue(undefined);
    render(<ModelSettingsPage t={t} modelConfig={{ keys: [vertex] }} setModelConfig={save} />);
    fireEvent.click(screen.getByRole('button', { name: /^Selected Vertex/ }));
    fireEvent.click(screen.getByRole('button', { name: 'settings.googleImportCredential' }));
    await waitFor(() => expect(pending.select).toHaveBeenCalledOnce());
    fireEvent.change(screen.getByLabelText('settings.modelProtocol'), {
      target: { value: 'google-generative-ai' },
    });
    fireEvent.change(screen.getByLabelText('settings.googleIdentity'), {
      target: { value: 'new-developer' },
    });
    fireEvent.change(screen.getByLabelText('settings.apiKey'), {
      target: { value: 'synthetic-new-developer-key' },
    });
    fireEvent.change(screen.getByLabelText('settings.googleModelId'), {
      target: { value: model.id },
    });
    fireEvent.click(screen.getByRole('button', { name: 'settings.googleAddModel' }));
    await pending.complete();
    fireEvent.click(screen.getByRole('button', { name: 'settings.applyChanges' }));
    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(save.mock.calls[0][0].keys[0]).toMatchObject({
      protocol: 'google-generative-ai',
      apiKey: 'synthetic-new-developer-key',
      google: { channel: 'gemini-developer', identity: 'new-developer' },
    });
    expect(save.mock.calls[0][0].keys[0].google).not.toHaveProperty('credentialRef');
  });
  it.each(['provider', 'unmount'] as const)(
    'does not call onChange after a pending request loses its %s owner',
    async (action) => {
      const pending = pendingImport();
      const onChange = vi.fn();
      const draft = keyToDraft(vertex);
      const view = render(<GoogleConnectionSection draft={draft} onChange={onChange} t={t} />);
      fireEvent.click(screen.getByRole('button', { name: 'settings.googleImportCredential' }));
      await waitFor(() => expect(pending.select).toHaveBeenCalledOnce());
      if (action === 'unmount') view.unmount();
      else
        view.rerender(
          <GoogleConnectionSection
            draft={{ ...draft, id: 'other-provider' }}
            onChange={onChange}
            t={t}
          />,
        );
      await pending.complete();
      expect(onChange).not.toHaveBeenCalled();
    },
  );
});
describe('Google settings existing Save path', () => {
  it('roundtrips explicit channel/auth references and detects identity changes without tokens', () => {
    const draft = keyToDraft(vertex);
    expect(draftToKey(draft, vertex.id)).toMatchObject(vertex);
    expect(isKeyDirty(draft, vertex)).toBe(false);
    expect(
      isKeyDirty(
        { ...draft, google: { ...vertex.google!, identity: 'other@example.invalid' } },
        vertex,
      ),
    ).toBe(true);
    expect(emptyKeyDraft()).not.toHaveProperty('google');
  });
  it('saves per-category filters on the selected Vertex connection without any API-key field', async () => {
    const save = vi.fn<(config: ModelConfig) => Promise<void>>().mockResolvedValue();
    render(<ModelSettingsPage t={t} modelConfig={{ keys: [vertex] }} setModelConfig={save} />);
    fireEvent.click(screen.getByRole('button', { name: /^Selected Vertex/ }));
    fireEvent.change(screen.getByLabelText('settings.googleSafety'), {
      target: { value: 'explicit' },
    });
    fireEvent.change(screen.getByLabelText('settings.googleCategory.HARM_CATEGORY_HARASSMENT'), {
      target: { value: 'OFF' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'settings.applyChanges' }));
    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    const key = save.mock.calls[0][0].keys[0];
    expect(key).not.toHaveProperty('apiKey');
    expect(key.google).toMatchObject({
      channel: 'vertex',
      identity: vertex.google!.identity,
      safety: { HARM_CATEGORY_HARASSMENT: 'OFF' },
    });
  });
  it('imports credentials through the main-only picker and saves its nonsecret selected reference', async () => {
    const select = vi.fn().mockResolvedValue({
      credentialRef: 'google-selected:00000000-0000-0000-0000-000000000002',
      identity: 'new@example.invalid',
      project: 'selected-project',
      location: 'us-central1',
      sourceType: 'authorized_user',
      principal: 'unknown',
      quotaProject: 'unknown',
      billingProject: 'unknown',
    });
    window.closureDesktop = {
      settings: { selectGoogleCredential: select },
    } as unknown as typeof window.closureDesktop & GoogleDesktopApi;
    const save = vi.fn().mockResolvedValue(undefined);
    render(<ModelSettingsPage t={t} modelConfig={{ keys: [vertex] }} setModelConfig={save} />);
    fireEvent.click(screen.getByRole('button', { name: /^Selected Vertex/ }));
    fireEvent.change(screen.getByLabelText('settings.googleIdentity'), {
      target: { value: 'new@example.invalid' },
    });
    fireEvent.change(screen.getByLabelText('settings.googleLocation'), {
      target: { value: 'us-central1' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'settings.googleImportCredential' }));
    await waitFor(() =>
      expect(select).toHaveBeenCalledWith({
        identity: 'new@example.invalid',
        project: 'selected-project',
        location: 'us-central1',
      }),
    );
    await waitFor(() =>
      expect(
        screen.getByText('google-selected:00000000-0000-0000-0000-000000000002'),
      ).toBeInTheDocument(),
    );
    fireEvent.click(screen.getByRole('button', { name: 'settings.applyChanges' }));
    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(save.mock.calls[0][0].keys[0].google).toMatchObject({
      identity: 'new@example.invalid',
      location: 'us-central1',
    });
    expect(save.mock.calls[0][0].keys[0].google).not.toHaveProperty('expiresAt');
  });
});
