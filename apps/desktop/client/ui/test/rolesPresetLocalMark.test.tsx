import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RolesPresetCard } from '../src/features/model-settings/RolesPresetCard';
import { translate } from '../src/shared/i18n/useI18n';

const t = (key: string, vars?: Record<string, string | number>): string =>
  translate('en-US', key, vars);

function setBridge(overrides: Record<string, unknown> = {}) {
  const bridge = {
    settings: {
      listTaskPresets: vi.fn().mockResolvedValue([]),
      saveTaskPreset: vi.fn().mockResolvedValue({ ok: true }),
      applyTaskPreset: vi.fn().mockResolvedValue({ ok: true }),
      deleteTaskPreset: vi.fn().mockResolvedValue({ ok: true }),
      setTaskPresetLocal: vi.fn().mockResolvedValue({ ok: true }),
      ...overrides,
    },
  };
  (window as any).closureDesktop = bridge;
  return bridge;
}

function renderCard(reloadConfig = vi.fn().mockResolvedValue(undefined)) {
  render(<RolesPresetCard t={t} activePreset={undefined} reloadConfig={reloadConfig} />);
  return reloadConfig;
}

async function openSaveAs() {
  await userEvent.click(screen.getByRole('button', { name: t('modelRoles.presetSaveAs') }));
}

afterEach(() => {
  cleanup();
  delete (window as any).closureDesktop;
  vi.restoreAllMocks();
});

describe('RolesPresetCard local model groups', () => {
  it('shows local and invalid-local markers in the dropdown and an invalid hint', async () => {
    const bridge = setBridge({
      listTaskPresets: vi.fn().mockResolvedValue([
        { name: 'cloud-group', slotCount: 2, hasFallbacks: false },
        { name: 'local-group', slotCount: 3, hasFallbacks: true, local: true },
        { name: 'stale-group', slotCount: 1, hasFallbacks: false, localInvalid: true },
      ]),
    });
    renderCard();
    await waitFor(() => expect(bridge.settings.listTaskPresets).toHaveBeenCalled());

    const select = screen.getByRole('combobox', {
      name: t('modelRoles.presetSwitchLabel'),
    }) as HTMLSelectElement;
    await waitFor(() => expect(select.options).toHaveLength(4));
    const optionText = (name: string) =>
      Array.from(select.options).find((option) => option.value === name)?.textContent ?? '';

    expect(optionText('local-group')).toContain(t('modelRoles.presetLocalMark'));
    expect(optionText('cloud-group')).not.toContain(t('modelRoles.presetLocalMark'));
    expect(optionText('stale-group')).toContain(t('modelRoles.presetLocalInvalidMark'));
    expect(screen.getByRole('status').textContent).toContain('stale-group');
  });

  it('saves with the local flag when the local model group checkbox is checked', async () => {
    const bridge = setBridge();
    renderCard();
    await waitFor(() => expect(bridge.settings.listTaskPresets).toHaveBeenCalled());

    await openSaveAs();
    await userEvent.type(
      screen.getByPlaceholderText(t('settings.presetNamePlaceholder')),
      'my-local',
    );
    const checkbox = screen.getByRole('checkbox', {
      name: t('modelRoles.presetLocalGroupOption'),
    });
    await userEvent.click(checkbox);
    expect(checkbox).toBeChecked();
    await userEvent.click(screen.getByRole('button', { name: t('settings.presetSaveAction') }));

    await waitFor(() =>
      expect(bridge.settings.saveTaskPreset).toHaveBeenCalledWith({
        name: 'my-local',
        local: true,
      }),
    );
    await waitFor(() =>
      expect(
        screen.queryByPlaceholderText(t('settings.presetNamePlaceholder')),
      ).not.toBeInTheDocument(),
    );
  });

  it('shows local-invalid violations with slot path, connection, model and readable reason', async () => {
    const bridge = setBridge({
      saveTaskPreset: vi.fn().mockResolvedValue({
        ok: false,
        error: 'local-invalid',
        violations: [
          {
            path: 'taskModels.dialogue.fallbacks[0]',
            keyId: 'cloud-key',
            modelId: 'gpt-cloud',
            reason: 'endpoint-not-loopback',
          },
          {
            path: 'taskModels.writer-draft',
            keyId: 'missing-key',
            modelId: 'gone-model',
            reason: 'unknown-key',
          },
        ],
      }),
    });
    renderCard();
    await waitFor(() => expect(bridge.settings.listTaskPresets).toHaveBeenCalled());

    await openSaveAs();
    await userEvent.type(
      screen.getByPlaceholderText(t('settings.presetNamePlaceholder')),
      'broken-local',
    );
    await userEvent.click(
      screen.getByRole('checkbox', { name: t('modelRoles.presetLocalGroupOption') }),
    );
    await userEvent.click(screen.getByRole('button', { name: t('settings.presetSaveAction') }));

    await waitFor(() =>
      expect(bridge.settings.saveTaskPreset).toHaveBeenCalledWith({
        name: 'broken-local',
        local: true,
      }),
    );
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(t('modelRoles.presetLocalViolations'));
    const items = screen.getAllByRole('listitem').map((item) => item.textContent ?? '');
    expect(items.join('\n')).toContain('taskModels.dialogue.fallbacks[0]');
    expect(items.join('\n')).toContain('cloud-key / gpt-cloud');
    expect(items.join('\n')).toContain(t('modelRoles.presetLocalReasonEndpointNotLoopback'));
    expect(items.join('\n')).toContain('taskModels.writer-draft');
    expect(items.join('\n')).toContain('missing-key / gone-model');
    expect(items.join('\n')).toContain(t('modelRoles.presetLocalReasonUnknownKey'));
  });

  it('toggles the local mark from the manage menu and refreshes the preset list', async () => {
    const listTaskPresets = vi.fn().mockResolvedValue([
      { name: 'cloud-group', slotCount: 2, hasFallbacks: false },
      { name: 'local-group', slotCount: 3, hasFallbacks: true, local: true },
    ]);
    const bridge = setBridge({ listTaskPresets });
    renderCard();
    await waitFor(() => expect(listTaskPresets).toHaveBeenCalled());

    const manage = screen.getByRole('button', { name: t('modelRoles.presetManage') });
    await waitFor(() => expect(manage).not.toBeDisabled());
    await userEvent.click(manage);
    let items = await screen.findAllByRole('menuitem');
    const enableCloud = items.find((item) =>
      item.textContent?.includes(t('modelRoles.presetLocalEnable', { name: 'cloud-group' })),
    );
    expect(enableCloud).toBeTruthy();
    await userEvent.click(enableCloud!);

    await waitFor(() =>
      expect(bridge.settings.setTaskPresetLocal).toHaveBeenCalledWith({
        name: 'cloud-group',
        local: true,
      }),
    );
    await waitFor(() => expect(listTaskPresets).toHaveBeenCalledTimes(2));

    await userEvent.click(manage);
    items = await screen.findAllByRole('menuitem');
    const disableLocal = items.find((item) =>
      item.textContent?.includes(t('modelRoles.presetLocalDisable', { name: 'local-group' })),
    );
    expect(disableLocal).toBeTruthy();
    await userEvent.click(disableLocal!);
    await waitFor(() =>
      expect(bridge.settings.setTaskPresetLocal).toHaveBeenCalledWith({
        name: 'local-group',
        local: false,
      }),
    );
    await waitFor(() => expect(listTaskPresets).toHaveBeenCalledTimes(3));
  });

  it('offers turning a stale local-invalid preset off so it can be cleared', async () => {
    const listTaskPresets = vi
      .fn()
      .mockResolvedValue([
        { name: 'stale-group', slotCount: 1, hasFallbacks: false, localInvalid: true },
      ]);
    const bridge = setBridge({ listTaskPresets });
    renderCard();
    const manage = screen.getByRole('button', { name: t('modelRoles.presetManage') });
    await waitFor(() => expect(manage).not.toBeDisabled());
    await userEvent.click(manage);
    const items = await screen.findAllByRole('menuitem');
    const disableStale = items.find((item) =>
      item.textContent?.includes(t('modelRoles.presetLocalDisable', { name: 'stale-group' })),
    );
    expect(disableStale).toBeTruthy();
    await userEvent.click(disableStale!);
    await waitFor(() =>
      expect(bridge.settings.setTaskPresetLocal).toHaveBeenCalledWith({
        name: 'stale-group',
        local: false,
      }),
    );
  });
});
