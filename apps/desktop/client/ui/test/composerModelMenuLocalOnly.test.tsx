import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiKeyEntry, ModelConfig, TaskPresetSummary } from '@closure/shared-contracts';
import { ComposerModelMenu } from '../src/features/agent-panel/composer/ComposerModelMenu';
import { ComposerPresetSection } from '../src/features/agent-panel/composer/ComposerPresetSection';
import { evaluateLocalOnlySendReadiness } from '../src/features/agent-panel/composer/localOnly';
import { useToastStore } from '../src/shared/store/toastStore';

const cloudKey: ApiKeyEntry = {
  id: 'cloud-key',
  name: 'CloudBox',
  protocol: 'openai-compatible',
  baseUrl: 'https://api.example.com/v1',
  apiKey: 'secret',
  models: [{ id: 'cloud-model', alias: 'Cloud Model', capability: 'text', enabled: true }],
};
const localKey: ApiKeyEntry = {
  id: 'local-key',
  name: 'LocalBox',
  protocol: 'openai-compatible',
  baseUrl: 'http://127.0.0.1:11434/v1',
  apiKey: '',
  models: [{ id: 'local-model', alias: 'Local Model', capability: 'text', enabled: true }],
};

function localConfig(overrides: Partial<ModelConfig> = {}): ModelConfig {
  return {
    keys: [cloudKey, localKey],
    taskModels: { dialogue: { keyId: 'local-key', modelId: 'local-model' } },
    ...overrides,
  };
}

const defaultPresets: TaskPresetSummary[] = [
  { name: 'cloud-group', slotCount: 2, hasFallbacks: false },
  { name: 'local-group', slotCount: 3, hasFallbacks: true, local: true },
];

function renderMenu(
  options: {
    modelConfig?: ModelConfig;
    presets?: TaskPresetSummary[];
    projectLocalOnly?: boolean;
    onOpenSettingsPresets?: () => void;
  } = {},
) {
  const bridge = {
    settings: {
      listTaskPresets: vi.fn().mockResolvedValue(options.presets ?? defaultPresets),
      applyTaskPreset: vi.fn().mockResolvedValue({ ok: true }),
    },
  };
  (window as any).closureDesktop = bridge;
  const props = {
    modelConfig: options.modelConfig ?? localConfig(),
    agentMessages: [],
    disabled: false,
    onSetModelConfig: vi.fn(),
    onLoadModelConfig: vi.fn(),
    onOpenSettingsPresets: options.onOpenSettingsPresets ?? vi.fn(),
    onNewConversation: vi.fn(),
    projectLocalOnly: options.projectLocalOnly ?? true,
    onSetProjectLocalOnly: vi.fn(),
    t: (key: string) => key,
  };
  render(<ComposerModelMenu {...props} />);
  return { bridge, props };
}

async function openMenu(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: 'agent.composerModelMenuAria' }));
}

beforeEach(() => {
  useToastStore.setState({ toasts: [] });
});

afterEach(() => {
  cleanup();
  delete (window as any).closureDesktop;
  vi.restoreAllMocks();
});

describe('ComposerModelMenu local-only mode', () => {
  it('puts local presets first and disables non-local presets with a guard', async () => {
    const user = userEvent.setup();
    const { bridge } = renderMenu();

    await openMenu(user);
    const localItem = await screen.findByRole('menuitem', { name: /local-group/ });
    const cloudItem = await screen.findByRole('menuitem', { name: /cloud-group/ });
    expect(
      localItem.compareDocumentPosition(cloudItem) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(localItem.textContent).toContain('agent.composerPresetLocalBadge');
    expect(cloudItem.textContent).toContain('agent.composerPresetNotLocal');
    expect(cloudItem).toHaveAttribute('aria-disabled', 'true');

    fireEvent.click(cloudItem);
    expect(bridge.settings.applyTaskPreset).not.toHaveBeenCalled();

    await user.click(localItem);
    await waitFor(() =>
      expect(bridge.settings.applyTaskPreset).toHaveBeenCalledWith({ name: 'local-group' }),
    );
  });

  it('keeps normal preset order and labels when local-only mode is off', async () => {
    const user = userEvent.setup();
    const { bridge } = renderMenu({ projectLocalOnly: false });

    await openMenu(user);
    const cloudItem = await screen.findByRole('menuitem', { name: /cloud-group/ });
    const localItem = await screen.findByRole('menuitem', { name: /local-group/ });
    expect(
      cloudItem.compareDocumentPosition(localItem) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(cloudItem).not.toHaveAttribute('aria-disabled', 'true');
    expect(localItem.textContent).not.toContain('agent.composerPresetLocalBadge');

    await user.click(cloudItem);
    await waitFor(() =>
      expect(bridge.settings.applyTaskPreset).toHaveBeenCalledWith({ name: 'cloud-group' }),
    );
  });

  it('shows the local-preset notice and opens settings when no local group exists', async () => {
    const user = userEvent.setup();
    const onOpenSettingsPresets = vi.fn();
    renderMenu({
      presets: [{ name: 'cloud-only', slotCount: 2, hasFallbacks: false }],
      onOpenSettingsPresets,
    });

    await openMenu(user);
    expect(await screen.findByText('agent.composerLocalPresetRequired')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'agent.composerGoConfigureLocalPreset' }));
    expect(onOpenSettingsPresets).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
  });

  it('puts local single models first, disables non-local models and disables Auto', async () => {
    const user = userEvent.setup();
    const { props } = renderMenu();
    await openMenu(user);

    const autoItem = screen.getByRole('menuitem', { name: 'agent.modelAuto' });
    expect(autoItem).toHaveAttribute('aria-disabled', 'true');
    expect(autoItem).toHaveAttribute('title', 'agent.composerLocalAutoDisabled');
    fireEvent.click(autoItem);
    expect(props.onSetModelConfig).not.toHaveBeenCalled();

    const localModel = await screen.findByRole('menuitem', { name: /LocalBox - Local Model/ });
    const cloudModel = screen.getByRole('menuitem', { name: /CloudBox - Cloud Model/ });
    expect(
      localModel.compareDocumentPosition(cloudModel) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(cloudModel).toHaveAttribute('aria-disabled', 'true');
    expect(cloudModel.textContent).toContain('agent.composerPresetNotLocal');
    fireEvent.click(cloudModel);
    expect(props.onSetModelConfig).not.toHaveBeenCalled();

    await user.click(localModel);
    await waitFor(() => expect(props.onSetModelConfig).toHaveBeenCalled());
    const nextConfig = vi.mocked(props.onSetModelConfig).mock.calls[0]![0] as ModelConfig;
    expect(nextConfig.taskModels?.dialogue).toMatchObject({
      keyId: 'local-key',
      modelId: 'local-model',
    });
  });

  it('keeps global cloud fallbacks and drops a stale preset marker when a local model is picked', async () => {
    const user = userEvent.setup();
    const fallbacks = [{ keyId: 'cloud-key', modelId: 'cloud-model' }];
    const { props } = renderMenu({
      modelConfig: localConfig({
        activePreset: 'cloud-group',
        taskModels: { dialogue: { keyId: 'local-key', modelId: 'local-model', fallbacks } },
      }),
    });
    await openMenu(user);
    await user.click(await screen.findByRole('menuitem', { name: /LocalBox - Local Model/ }));
    await waitFor(() => expect(props.onSetModelConfig).toHaveBeenCalled());
    const nextConfig = vi.mocked(props.onSetModelConfig).mock.calls[0]![0] as ModelConfig;
    expect(nextConfig.taskModels?.dialogue?.fallbacks).toEqual(fallbacks);
    expect(nextConfig).not.toHaveProperty('activePreset');
  });

  it('allows dialogue send readiness after picking a local model even when a cloud image slot remains', async () => {
    const user = userEvent.setup();
    const cloudWithImage: ApiKeyEntry = {
      ...cloudKey,
      models: [
        ...cloudKey.models,
        { id: 'cloud-image', alias: 'Cloud Image', capability: 'image', enabled: true },
      ],
    };
    const { props } = renderMenu({
      modelConfig: {
        keys: [cloudWithImage, localKey],
        activePreset: 'cloud-group',
        visionModel: { keyId: 'cloud-key', modelId: 'cloud-image' },
        taskModels: {
          dialogue: { keyId: 'cloud-key', modelId: 'cloud-model' },
          'writer-draft': { keyId: 'cloud-key', modelId: 'cloud-model' },
          ...({ image: { keyId: 'cloud-key', modelId: 'cloud-image' } } as Record<string, unknown>),
        } as ModelConfig['taskModels'],
      },
    });
    await openMenu(user);
    await user.click(await screen.findByRole('menuitem', { name: /LocalBox - Local Model/ }));
    await waitFor(() => expect(props.onSetModelConfig).toHaveBeenCalled());
    const nextConfig = vi.mocked(props.onSetModelConfig).mock.calls[0]![0] as ModelConfig;
    expect(nextConfig.taskModels?.dialogue).toMatchObject({
      keyId: 'local-key',
      modelId: 'local-model',
    });
    expect(nextConfig.taskModels?.['writer-draft']).toMatchObject({
      keyId: 'cloud-key',
      modelId: 'cloud-model',
    });
    expect(await evaluateLocalOnlySendReadiness(nextConfig)).toEqual({ ok: true });
  });

  it('honors disabled on the project local-only switch', async () => {
    const user = userEvent.setup();
    const bridge = {
      settings: {
        listTaskPresets: vi.fn().mockResolvedValue(defaultPresets),
        applyTaskPreset: vi.fn(),
      },
    };
    (window as any).closureDesktop = bridge;
    const onSetProjectLocalOnly = vi.fn();
    render(
      <ComposerPresetSection
        t={(key: string) => key}
        presets={defaultPresets}
        presetsLoading={false}
        activePreset={undefined}
        disabled
        applyingPreset={null}
        projectLocalOnly
        onSetProjectLocalOnly={onSetProjectLocalOnly}
        onApplyPreset={vi.fn()}
        onManagePresets={vi.fn()}
      />,
    );
    const localSwitch = screen.getByRole('switch', { name: 'agent.composerProjectLocalOnly' });
    expect(localSwitch).toBeDisabled();
    await user.click(localSwitch);
    expect(onSetProjectLocalOnly).not.toHaveBeenCalled();
  });
});
