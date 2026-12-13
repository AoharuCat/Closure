import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  EmbeddingSettingsDesktopApi,
  GlobalMaterialRunBudgetResult,
  GlobalMaterialRunBudgetSnapshot,
} from '@closure/shared-contracts';
import { KbIndexSettingsPage } from '../src/features/kb-index/KbIndexSettingsPage';
import { EmbeddingSettingsSection } from '../src/features/model-settings/EmbeddingSettingsSection';
import { useAppStore } from '../src/shared/store/appStore';
import { translate } from '../src/shared/i18n/useI18n';
import { embeddingStatus } from './localEmbeddingFixtures';

const t = (key: string, vars?: Record<string, string | number>) => translate('en-US', key, vars);
const real = useAppStore.getState();
let bridge: EmbeddingSettingsDesktopApi;
const scope = 'application-global-material-rebuild' as const;
const configured = (ceilingTokens: number, revision: string): GlobalMaterialRunBudgetSnapshot => ({
  scope,
  phase: 'configured',
  ceilingTokens,
  revision,
});
const unconfigured: GlobalMaterialRunBudgetSnapshot = {
  scope,
  phase: 'unconfigured',
  ceilingTokens: null,
  revision: 'missing',
};
const invalid: GlobalMaterialRunBudgetSnapshot = {
  scope,
  phase: 'invalid',
  ceilingTokens: null,
  revision: 'corrupt-digest',
};

function mount() {
  return render(<KbIndexSettingsPage t={t} />);
}
const field = () => screen.getByRole('textbox', { name: 'Tokens per global rebuild' });
const saveButton = () => screen.getByRole('button', { name: 'Save cap' });
async function enter(value: string) {
  await userEvent.clear(field());
  await userEvent.type(field(), value);
}

beforeEach(() => {
  useAppStore.setState({
    localEmbeddingStatus: null,
    localEmbeddingError: null,
    localEmbeddingAction: null,
    localEmbeddingReading: false,
    readLocalEmbedding: real.readLocalEmbedding,
    watchLocalEmbedding: real.watchLocalEmbedding,
    runLocalEmbeddingCommand: real.runLocalEmbeddingCommand,
    currentProject: null,
    indexStatus: null,
    fetchIndexStatus: vi.fn(async () => {}),
  });
  bridge = {
    read: vi.fn(async () => embeddingStatus()),
    command: vi.fn(async () => ({ ok: true as const, status: embeddingStatus() })),
    onChanged: vi.fn(() => vi.fn()),
    readGlobalBudget: vi.fn(async () => configured(8_000_000, 'rev-1')),
    updateGlobalBudget: vi.fn(async (input) => ({
      ok: true as const,
      status: configured(input.ceilingTokens, 'rev-2'),
    })),
  };
  Object.assign(window, {
    closureDesktop: {
      localMl: {
        ...(bridge?.read !== undefined ? { embeddingRead: bridge.read } : {}),
        ...(bridge?.command !== undefined ? { embeddingCommand: bridge.command } : {}),
        ...(bridge?.readGlobalBudget !== undefined
          ? { embeddingReadGlobalBudget: bridge.readGlobalBudget }
          : {}),
        ...(bridge?.updateGlobalBudget !== undefined
          ? { embeddingUpdateGlobalBudget: bridge.updateGlobalBudget }
          : {}),
        ...(bridge?.onChanged !== undefined ? { embeddingOnChanged: bridge.onChanged } : {}),
      },
    },
  });
});
afterEach(() => cleanup());

describe('global material rebuild budget settings', () => {
  it('unconfigured is read-only: explains first-rebuild initialization and never writes', async () => {
    vi.mocked(bridge.readGlobalBudget).mockResolvedValue(unconfigured);
    mount();
    await screen.findByText(
      /Default cap is 8,000,000 tokens; adjustable after your first global rebuild/,
    );
    expect(screen.queryByRole('textbox', { name: 'Tokens per global rebuild' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Save cap' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(bridge.readGlobalBudget).toHaveBeenCalledTimes(2));
    expect(bridge.updateGlobalBudget).not.toHaveBeenCalled();
    expect(bridge.command).not.toHaveBeenCalled();
  });

  it('configured save sends the displayed revision once, by keyboard, and shows the returned status', async () => {
    let finish!: (result: GlobalMaterialRunBudgetResult) => void;
    vi.mocked(bridge.updateGlobalBudget).mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    mount();
    await screen.findByText('Current cap: 8000000 tokens per global rebuild');
    expect(field()).toHaveValue('8000000');
    expect(saveButton()).toBeDisabled();
    await enter('12000000{Enter}');
    expect(bridge.updateGlobalBudget).toHaveBeenCalledExactlyOnceWith({
      ceilingTokens: 12_000_000,
      expectedRevision: 'rev-1',
    });
    expect(screen.getByRole('button', { name: 'Saving…' })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Saving…' }));
    expect(bridge.updateGlobalBudget).toHaveBeenCalledOnce();
    await act(async () => finish({ ok: true, status: configured(12_000_000, 'rev-2') }));
    await screen.findByText('Budget cap saved.');
    expect(screen.getByText('Current cap: 12000000 tokens per global rebuild')).toBeTruthy();
    expect(field()).toHaveValue('12000000');
    await enter('15000000');
    await userEvent.click(saveButton());
    expect(bridge.updateGlobalBudget).toHaveBeenLastCalledWith({
      ceilingTokens: 15_000_000,
      expectedRevision: 'rev-2',
    });
  });

  it('rejects non-positive, fractional, non-numeric and unsafe input without writing', async () => {
    mount();
    await screen.findByText('Current cap: 8000000 tokens per global rebuild');
    for (const value of ['0', '1.5', '-5', '12k', '9007199254740992']) {
      await enter(`${value}{Enter}`);
      expect(screen.getByText('Enter a positive whole number of tokens.')).toBeTruthy();
      expect(saveButton()).toBeDisabled();
    }
    await userEvent.clear(field());
    await userEvent.type(field(), '{Enter}');
    expect(bridge.updateGlobalBudget).not.toHaveBeenCalled();
  });

  it('stale revision shows the conflict and actual status, keeps the draft and retries only on explicit save', async () => {
    vi.mocked(bridge.updateGlobalBudget).mockResolvedValueOnce({
      ok: false,
      error: 'budget-changed',
      status: configured(9_000_000, 'rev-3'),
    });
    mount();
    await screen.findByText('Current cap: 8000000 tokens per global rebuild');
    await enter('12000000');
    await userEvent.click(saveButton());
    await screen.findByText(/The budget changed elsewhere; review the latest value and save again/);
    expect(screen.getByText('Current cap: 9000000 tokens per global rebuild')).toBeTruthy();
    expect(field()).toHaveValue('12000000');
    expect(bridge.updateGlobalBudget).toHaveBeenCalledOnce();
    await userEvent.click(saveButton());
    expect(bridge.updateGlobalBudget).toHaveBeenLastCalledWith({
      ceilingTokens: 12_000_000,
      expectedRevision: 'rev-3',
    });
    await screen.findByText('Current cap: 12000000 tokens per global rebuild');
  });

  it('an invalid policy result or read stays visible, editing is withdrawn and reading recovers', async () => {
    vi.mocked(bridge.updateGlobalBudget).mockResolvedValueOnce({
      ok: false,
      error: 'run-budget-plan-unresolvable',
      status: invalid,
    });
    mount();
    await screen.findByText('Current cap: 8000000 tokens per global rebuild');
    await enter('12000000');
    await userEvent.click(saveButton());
    await screen.findByText(/Could not resolve the saved budget policy\. Please reload\./);
    expect(screen.getByText(/The saved budget policy is invalid\. Please reload\./)).toBeTruthy();
    expect(screen.queryByRole('textbox', { name: 'Tokens per global rebuild' })).toBeNull();
    expect(screen.queryByText(/Current cap/)).toBeNull();
    vi.mocked(bridge.readGlobalBudget).mockResolvedValueOnce(configured(10_000_000, 'rev-4'));
    await userEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await screen.findByText('Current cap: 10000000 tokens per global rebuild');
    expect(screen.queryByText(/Could not resolve the saved budget policy/)).toBeNull();
    expect(bridge.updateGlobalBudget).toHaveBeenCalledOnce();
  });

  it('read and save transport failures are visible, fabricate no policy and stay recoverable', async () => {
    vi.mocked(bridge.readGlobalBudget).mockRejectedValueOnce(new Error('ipc-down'));
    mount();
    await screen.findByText('Could not read the budget: ipc-down');
    expect(screen.queryByText(/Current cap/)).toBeNull();
    expect(screen.queryByText(/8,000,000/)).toBeNull();
    expect(screen.queryByRole('textbox', { name: 'Tokens per global rebuild' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await screen.findByText('Current cap: 8000000 tokens per global rebuild');
    expect(screen.queryByText(/Could not read the budget/)).toBeNull();

    vi.mocked(bridge.updateGlobalBudget).mockRejectedValueOnce(new Error('ipc-lost'));
    await enter('12000000');
    await userEvent.click(saveButton());
    await screen.findByText(/Could not save the budget: ipc-lost/);
    expect(screen.getByText('Current cap: 8000000 tokens per global rebuild')).toBeTruthy();
    expect(screen.queryByText(/^Saved\./)).toBeNull();
    expect(field()).toHaveValue('12000000');
    await userEvent.click(saveButton());
    expect(bridge.updateGlobalBudget).toHaveBeenLastCalledWith({
      ceilingTokens: 12_000_000,
      expectedRevision: 'rev-1',
    });
    await screen.findByText('Current cap: 12000000 tokens per global rebuild');
  });

  it('late responses after unmount are ignored', async () => {
    let finishRead!: (snapshot: GlobalMaterialRunBudgetSnapshot) => void;
    vi.mocked(bridge.readGlobalBudget).mockImplementation(
      () =>
        new Promise((resolve) => {
          finishRead = resolve;
        }),
    );
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const view = mount();
    expect(screen.getByRole('button', { name: 'Reading…' })).toBeDisabled();
    view.unmount();
    await act(async () => finishRead(configured(8_000_000, 'rev-1')));
    expect(errors).not.toHaveBeenCalled();
    expect(bridge.updateGlobalBudget).not.toHaveBeenCalled();
    errors.mockRestore();
  });

  it('no longer mounts global material rebuild budget inside EmbeddingSettingsSection (relocated to KbIndexSettingsPage)', async () => {
    render(
      <EmbeddingSettingsSection
        t={t}
        modelConfig={{ keys: [] }}
        setModelConfig={vi.fn(async () => {})}
      />,
    );
    await act(async () => {});
    expect(screen.queryByText('Global material rebuild budget')).toBeNull();
    expect(bridge.readGlobalBudget).not.toHaveBeenCalled();
  });
});
