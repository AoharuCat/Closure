import { useState } from 'react';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EmbeddingSettingsDesktopApi, ModelConfig } from '@closure/shared-contracts';
import { EmbeddingSettingsSection } from '../src/features/model-settings/EmbeddingSettingsSection';
import { useAppStore } from '../src/shared/store/appStore';
import { useKbIndexStore } from '../src/shared/store/kbIndexStore';
import { useLocalEmbeddingStore } from '../src/shared/store/localEmbeddingStore';
import { translate } from '../src/shared/i18n/useI18n';
import {
  embeddingStatus,
  unconfiguredGlobalBudget,
  uninitializedGlobalBudgetUpdate,
} from './localEmbeddingFixtures';
const t = (key: string, vars?: Record<string, string | number>) => translate('en-US', key, vars);
const config: ModelConfig = {
  keys: [],
  embeddingModel: { keyId: 'cloud-key', modelId: 'cloud-embedding' },
};
let bridge: EmbeddingSettingsDesktopApi;
const orig = useLocalEmbeddingStore.getState();
const real = useAppStore.getState();
function mount(
  persist: typeof real.setModelConfig = vi.fn(async (_value: ModelConfig) => {}),
  options: { local?: boolean; onOpenIndex?: () => void; onOpenAssignments?: () => void } = {},
) {
  function Host() {
    const [value, setValue] = useState<ModelConfig>({
      ...config,
      ...(options.local ? { embeddingBackend: 'local' as const } : {}),
    });
    return (
      <EmbeddingSettingsSection
        t={t}
        modelConfig={value}
        setModelConfig={async (
          next: ModelConfig,
          intent?: Parameters<typeof real.setModelConfig>[1],
        ) => {
          await persist(next, intent);
          setValue(next);
        }}
        onOpenIndex={options.onOpenIndex}
        onOpenAssignments={options.onOpenAssignments}
      />
    );
  }
  return render(<Host />);
}
async function openDetails() {
  await userEvent.click(screen.getByRole('button', { name: 'Advanced diagnostics & details' }));
}
beforeEach(() => {
  useAppStore.setState({ currentProject: null });
  const { readLocalEmbedding, watchLocalEmbedding, runLocalEmbeddingCommand } = orig;
  useLocalEmbeddingStore.setState({
    localEmbeddingStatus: null,
    localEmbeddingError: null,
    localEmbeddingAction: null,
    localEmbeddingReading: false,
    readLocalEmbedding,
    watchLocalEmbedding,
    runLocalEmbeddingCommand,
  });
  useKbIndexStore.setState({ indexStatus: null, fetchIndexStatus: vi.fn(async () => {}) });
  bridge = {
    read: vi.fn(async () => embeddingStatus()),
    command: vi.fn(async () => ({ ok: true as const, status: embeddingStatus() })),
    onChanged: vi.fn(() => vi.fn()),
    readGlobalBudget: vi.fn(async () => unconfiguredGlobalBudget()),
    updateGlobalBudget: vi.fn(async () => uninitializedGlobalBudgetUpdate()),
  };
  Object.assign(window, {
    closureDesktop: {
      localMl: {
        embeddingRead: bridge.read,
        embeddingCommand: bridge.command,
        embeddingReadGlobalBudget: bridge.readGlobalBudget,
        embeddingUpdateGlobalBudget: bridge.updateGlobalBudget,
        embeddingOnChanged: bridge.onChanged,
      },
    },
  });
});
afterEach(() => cleanup());

describe('approved UI4-A retrieval settings', () => {
  it('requires explicit confirmation and decline keeps the persisted backend', async () => {
    const save = vi.fn(async (_value: ModelConfig) => {});
    mount(save);
    await userEvent.click(screen.getByRole('radio', { name: 'Local' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText(/Other projects can be inspected when opened/)).toBeTruthy();
    expect(save).not.toHaveBeenCalled();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Keep current backend' }));
    expect(screen.getByRole('radio', { name: 'Cloud' })).toBeChecked();
    expect(save).not.toHaveBeenCalled();
  });
  it('confirmed switch preserves the cloud assignment and never loads or downloads implicitly', async () => {
    const save = vi.fn(async (_value: ModelConfig) => {});
    mount(save);
    await userEvent.click(screen.getByRole('radio', { name: 'Local' }));
    await userEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Switch retrieval backend' }),
    );
    await waitFor(() =>
      expect(save).toHaveBeenCalledExactlyOnceWith(
        { ...config, embeddingBackend: 'local' },
        { embeddingBackend: true },
      ),
    );
    expect(screen.getByRole('radio', { name: 'Local' })).toBeChecked();
    expect(bridge.command).not.toHaveBeenCalled();
  });
  it('save failure keeps the existing backend and the target selection for retry', async () => {
    const save = vi.fn(async (_value: ModelConfig) => {
      throw new Error('disk-full');
    });
    mount(save);
    await userEvent.click(screen.getByRole('radio', { name: 'Local' }));
    await userEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Switch retrieval backend' }),
    );
    await screen.findByText(/Could not save the backend: disk-full/);
    expect(screen.getByRole('dialog')).toHaveTextContent('Switch retrieval to Local?');
    expect(screen.getByRole('radio', { name: 'Cloud', hidden: true })).toBeChecked();
    expect(bridge.command).not.toHaveBeenCalled();
  });
  it('verified local files remain unloaded after download, with no automatic selection', async () => {
    const status = embeddingStatus();
    vi.mocked(bridge.command).mockResolvedValue({
      ok: true,
      status: {
        ...status,
        artifacts: { ...status.artifacts, phase: 'downloaded', verifiedFiles: 12 },
      },
    });
    mount();
    await userEvent.click(await screen.findByRole('button', { name: 'Download files' }));
    await screen.findByText('Ready · Standby');
    await openDetails();
    expect(screen.getByText('Not loaded')).toBeTruthy();
    expect(screen.getByRole('radio', { name: 'Cloud' })).toBeChecked();
    expect(bridge.command).toHaveBeenCalledOnce();
    expect(screen.queryByText(/index.*complete$/i)).toBeNull();
  });
  it('unknown byte and file progress stays indeterminate and cancel uses the operation id', async () => {
    const status = embeddingStatus();
    status.artifacts = {
      ...status.artifacts,
      phase: 'downloading',
      operationId: 'download-owned',
      receivedBytes: null,
      verifiedFiles: null,
    };
    vi.mocked(bridge.read).mockResolvedValue(status);
    mount();
    const progress = await screen.findByRole('progressbar', { name: 'Local model files' });
    expect(progress).not.toHaveAttribute('aria-valuenow');
    expect(screen.queryByText(/bytes received/)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel download' }));
    expect(bridge.command).toHaveBeenCalledWith({
      action: 'cancel-download',
      catalogId: status.catalog.id,
      selectionRevision: status.selectionRevision,
      operationId: 'download-owned',
    });
  });
  it('unsupported local CPU does not block explicit cloud Connect', async () => {
    const status = embeddingStatus();
    status.catalog.supported = false;
    vi.mocked(bridge.read).mockResolvedValue(status);
    mount();
    const connect = await screen.findByRole('button', { name: 'Connect cloud retrieval' });
    expect(screen.getByRole('radio', { name: 'Local' })).toBeDisabled();
    await userEvent.click(connect);
    expect(bridge.command).toHaveBeenCalledWith({
      action: 'load',
      catalogId: status.catalog.id,
      selectionRevision: status.selectionRevision,
    });
  });
  it('local Load and unload are explicit and runtime admission does not claim index completion', async () => {
    const status = embeddingStatus({ backend: 'local' });
    status.artifacts.phase = 'downloaded';
    vi.mocked(bridge.read).mockResolvedValue(status);
    vi.mocked(bridge.command).mockResolvedValue({
      ok: true,
      status: {
        ...status,
        runtime: { phase: 'ready', errorCode: null },
        vectorAdmission: true,
        activeBackend: 'local',
        activeSelectionRevision: status.selectionRevision,
        activation: { phase: 'active', errorCode: null },
      },
    });
    mount(undefined, { local: true });
    await userEvent.click(await screen.findByRole('button', { name: 'Load now' }));
    await screen.findByText('Running');
    await openDetails();
    expect(screen.getByText('Active')).toBeTruthy();
    expect(screen.getByText('Ready')).toBeTruthy();
    expect(screen.queryByText(/runtime admit|runtime is not admit|runtime admission/i)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Release VRAM' }));
    expect(bridge.command).toHaveBeenLastCalledWith({
      action: 'unload',
      catalogId: status.catalog.id,
      selectionRevision: status.selectionRevision,
    });
  });
  it('separates status read failure from missing files and supports both original settings entries', async () => {
    vi.mocked(bridge.read).mockRejectedValue(new Error('no-access'));
    const index = vi.fn();
    const assignments = vi.fn();
    mount(undefined, { onOpenIndex: index, onOpenAssignments: assignments });
    await screen.findByText(/Could not complete the request: no-access/);
    expect(screen.queryByText('Not downloaded')).toBeNull();
    expect(screen.queryByText('Not loaded')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'View Knowledge Base Index' }));
    await userEvent.click(screen.getByRole('button', { name: 'Model roles →' }));
    expect(index).toHaveBeenCalledOnce();
    expect(assignments).toHaveBeenCalledOnce();
  });
  it('cleans the status listener when leaving the page', async () => {
    const cleanupListener = vi.fn();
    vi.mocked(bridge.onChanged).mockReturnValue(cleanupListener);
    const view = mount();
    await act(async () => {});
    view.unmount();
    expect(cleanupListener).toHaveBeenCalledOnce();
  });
});

it('pending and failed targets retain the actual original provider identity', async () => {
  const status = embeddingStatus({
    backend: 'local',
    activeBackend: 'remote',
    activeSelectionRevision: 'original-selection',
    activation: { phase: 'pending', errorCode: null },
    runtime: { phase: 'ready', errorCode: null },
    vectorAdmission: true,
  });
  status.artifacts.phase = 'downloaded';
  vi.mocked(bridge.read).mockResolvedValue(status);
  mount(undefined, { local: true });
  await openDetails();
  await screen.findByText('Pending connection');
  expect(screen.getByText('Current backend').parentElement).toHaveTextContent('Cloud');
  expect(screen.getByRole('button', { name: 'Load now' })).toBeTruthy();
  act(() => {
    useLocalEmbeddingStore.setState({
      localEmbeddingStatus: {
        ...status,
        activation: { phase: 'failed', errorCode: 'target-build-failed' },
      },
    });
  });
  expect(screen.getByText('Not ready')).toBeTruthy();
  expect(screen.getByText('Current backend').parentElement).toHaveTextContent('Cloud');
  expect(screen.queryByText('Active')).toBeNull();
  expect(screen.getByRole('button', { name: 'Release VRAM' })).toBeEnabled();
});

it('ready runtime and target building stay distinct and Stop can interrupt the pending load', async () => {
  const status = embeddingStatus({
    backend: 'local',
    activeBackend: 'remote',
    activeSelectionRevision: 'original-cloud-selection',
    vectorAdmission: true,
  });
  status.artifacts.phase = 'downloaded';
  vi.mocked(bridge.read).mockResolvedValue(status);
  let changed!: (value: ReturnType<typeof embeddingStatus>) => void;
  vi.mocked(bridge.onChanged).mockImplementation((listener) => {
    changed = listener;
    return vi.fn();
  });
  let finish!: (value: Awaited<ReturnType<EmbeddingSettingsDesktopApi['command']>>) => void;
  const pending = new Promise<Awaited<ReturnType<EmbeddingSettingsDesktopApi['command']>>>(
    (resolve) => {
      finish = resolve;
    },
  );
  vi.mocked(bridge.command)
    .mockReturnValueOnce(pending)
    .mockResolvedValueOnce({ ok: true, status });
  mount(undefined, { local: true });
  await openDetails();
  await userEvent.click(await screen.findByRole('button', { name: 'Load now' }));
  const building = {
    ...status,
    runtime: { phase: 'ready' as const, errorCode: null },
    activation: { phase: 'building' as const, errorCode: null },
  };
  act(() => {
    changed(building);
  });
  expect(screen.getByText('Ready')).toBeTruthy();
  expect(screen.getByText('Preparing index')).toBeTruthy();
  expect(screen.getByText('Current backend').parentElement).toHaveTextContent('Cloud');
  expect(screen.queryByText('Active')).toBeNull();
  expect(screen.queryByText(/runtime admit|runtime is not admit|runtime admission/i)).toBeNull();
  expect(screen.queryByRole('progressbar', { name: 'Runtime status' })).toBeNull();
  expect(screen.getByRole('progressbar', { name: 'Activation status' })).toBeTruthy();
  await userEvent.click(screen.getByRole('button', { name: 'Stop and unload' }));
  expect(bridge.command).toHaveBeenLastCalledWith({
    action: 'unload',
    catalogId: status.catalog.id,
    selectionRevision: status.selectionRevision,
  });
  await act(async () => {
    finish({ ok: true, status: building });
    await pending;
  });
  expect(screen.getByText('Not loaded')).toBeTruthy();
  expect(screen.getByText('Ready · Standby')).toBeTruthy();
});

// Regression: a desired-backend change leaves the original owner resident.
// Its unload control must use current transport selection, never the old owner revision.
it.each([
  {
    label: 'remote desired / local active',
    desired: 'remote',
    selected: 'remote',
    active: 'local',
    phase: 'pending',
    runtime: 'unloaded',
  },
  {
    label: 'local desired / remote active',
    desired: 'local',
    selected: 'local',
    active: 'remote',
    phase: 'failed',
    runtime: 'ready',
  },
  {
    label: 'remote current',
    desired: 'remote',
    selected: 'remote',
    active: 'remote',
    phase: 'active',
    runtime: 'ready',
  },
  {
    label: 'remote desired / older local snapshot',
    desired: 'remote',
    selected: 'local',
    active: 'local',
    phase: 'provider-active',
    runtime: 'ready',
  },
] as const)(
  'retains unload for $label using the current selection revision',
  async ({ desired, selected, active, phase, runtime }) => {
    const status = embeddingStatus({
      backend: selected,
      selectionRevision: 'current-request-selection',
      activeBackend: active,
      activeSelectionRevision: 'retained-owner-selection',
      activation: { phase, errorCode: null },
      runtime: { phase: runtime, errorCode: null },
    });
    status.artifacts.phase = 'downloaded';
    vi.mocked(bridge.read).mockResolvedValue(status);
    const save = vi.fn(async (_value: ModelConfig) => {});
    mount(save, { local: desired === 'local' });
    const unload = await screen.findByRole('button', { name: 'Release VRAM' });
    expect(unload).toBeEnabled();
    await openDetails();
    expect(screen.getByText('Current backend').parentElement).toHaveTextContent(
      active === 'local' ? 'Local' : 'Cloud',
    );
    expect(
      screen.getByRole('radio', { name: desired === 'local' ? 'Local' : 'Cloud' }),
    ).toBeChecked();
    expect(bridge.command).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    await userEvent.click(unload);
    expect(bridge.command).toHaveBeenCalledExactlyOnceWith({
      action: 'unload',
      catalogId: status.catalog.id,
      selectionRevision: 'current-request-selection',
    });
    expect(save).not.toHaveBeenCalled();
  },
);

it('Stop unloads a retained local owner and an in-flight remote target with the current selection', async () => {
  const status = embeddingStatus({
    backend: 'remote',
    selectionRevision: 'current-remote-selection',
    activeBackend: 'local',
    activeSelectionRevision: 'old-local-selection',
    activation: { phase: 'pending', errorCode: null },
  });
  vi.mocked(bridge.read).mockResolvedValue(status);
  let changed!: (value: ReturnType<typeof embeddingStatus>) => void;
  vi.mocked(bridge.onChanged).mockImplementation((listener) => {
    changed = listener;
    return vi.fn();
  });
  let finish!: (value: Awaited<ReturnType<EmbeddingSettingsDesktopApi['command']>>) => void;
  const pending = new Promise<Awaited<ReturnType<EmbeddingSettingsDesktopApi['command']>>>(
    (resolve) => {
      finish = resolve;
    },
  );
  const unloaded = embeddingStatus({
    backend: 'remote',
    selectionRevision: status.selectionRevision,
  });
  vi.mocked(bridge.command)
    .mockReturnValueOnce(pending)
    .mockResolvedValueOnce({ ok: true, status: unloaded });
  mount();
  await userEvent.click(await screen.findByRole('button', { name: 'Connect cloud retrieval' }));
  const building = {
    ...status,
    runtime: { phase: 'loading' as const, errorCode: null },
    activation: { phase: 'building' as const, errorCode: null },
  };
  act(() => {
    changed(building);
  });
  const stop = screen.getByRole('button', { name: 'Stop and unload' });
  expect(stop).toBeEnabled();
  await userEvent.click(stop);
  expect(bridge.command).toHaveBeenCalledTimes(2);
  expect(bridge.command).toHaveBeenNthCalledWith(1, {
    action: 'load',
    catalogId: status.catalog.id,
    selectionRevision: status.selectionRevision,
  });
  expect(bridge.command).toHaveBeenNthCalledWith(2, {
    action: 'unload',
    catalogId: status.catalog.id,
    selectionRevision: status.selectionRevision,
  });
  await act(async () => {
    finish({ ok: true, status: { ...building, runtime: { phase: 'ready', errorCode: null } } });
    await pending;
  });
  await openDetails();
  expect(screen.getByText('Not loaded')).toBeTruthy();
  expect(useLocalEmbeddingStore.getState().localEmbeddingStatus?.activeBackend).toBeNull();
});

it('verified files without a current owner or runtime do not expose unload', async () => {
  const status = embeddingStatus();
  status.artifacts.phase = 'downloaded';
  vi.mocked(bridge.read).mockResolvedValue(status);
  mount();
  await screen.findByText('Ready · Standby');
  expect(screen.queryByRole('button', { name: 'Release VRAM' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Stop and unload' })).toBeNull();
  expect(bridge.command).not.toHaveBeenCalled();
});

it('renders a single localized error MessageBar when download fails with identical files.errorCode and localEmbeddingError', async () => {
  const initial = embeddingStatus();
  const failed = {
    ...initial,
    artifacts: {
      ...initial.artifacts,
      phase: 'failed' as const,
      errorCode: 'artifact-source-invalid',
      canRetry: true,
    },
  };
  vi.mocked(bridge.read).mockResolvedValue(initial);
  vi.mocked(bridge.command).mockResolvedValue({
    ok: false,
    error: 'artifact-source-invalid',
    status: failed,
  });

  const tZh = (key: string, vars?: Record<string, string | number>) =>
    translate('zh-CN', key, vars);
  const { container } = render(
    <EmbeddingSettingsSection
      t={tZh}
      modelConfig={config}
      setModelConfig={vi.fn(async () => {})}
    />,
  );

  await userEvent.click(await screen.findByRole('button', { name: '一键下载' }));

  await screen.findByText('文件准备失败：模型下载地址或重定向来源校验未通过');
  expect(useLocalEmbeddingStore.getState().localEmbeddingError).toBe('artifact-source-invalid');
  expect(screen.queryByText(/artifact-source-invalid/)).toBeNull();
  expect(screen.queryByText(/请求未完成/)).toBeNull();
  const alertsContainer = container.querySelector('.local-model-card__alerts');
  expect(alertsContainer).not.toBeNull();
  expect(alertsContainer!.querySelectorAll('.fui-MessageBar')).toHaveLength(1);
});

it('localizes independent transport errors via formatEmbeddingErrorCode and deduplicates identical activation/runtime errors', async () => {
  const initial = embeddingStatus();
  vi.mocked(bridge.read).mockResolvedValue(initial);
  vi.mocked(bridge.command).mockResolvedValue({
    ok: false,
    error: 'artifact-source-invalid',
    status: initial,
  });

  const { container } = mount();
  await userEvent.click(await screen.findByRole('button', { name: 'Download files' }));

  await screen.findByText(
    'Could not complete the request: Model download URL or redirect source validation failed. Read status before retrying.',
  );
  expect(screen.queryByText(/artifact-source-invalid/)).toBeNull();
  expect(container.querySelectorAll('.local-model-card__alerts .fui-MessageBar')).toHaveLength(1);

  act(() => {
    useLocalEmbeddingStore.setState({
      localEmbeddingStatus: {
        ...initial,
        runtime: { phase: 'failed', errorCode: 'fresh-process-required' },
        activation: { phase: 'failed', errorCode: 'fresh-process-required' },
      },
      localEmbeddingError: 'fresh-process-required',
    });
  });

  expect(container.querySelectorAll('.local-model-card__alerts .fui-MessageBar')).toHaveLength(1);
  expect(screen.queryByText(/fresh-process-required/)).toBeNull();
});

it('suppresses no-embedding-model red alert while loading or running local backend', async () => {
  const loadingLocal = embeddingStatus({
    backend: 'local',
    runtime: { phase: 'loading', errorCode: null },
    activation: { phase: 'failed', errorCode: 'no-embedding-model' },
  });
  loadingLocal.artifacts.phase = 'downloaded';
  vi.mocked(bridge.read).mockResolvedValue(loadingLocal);

  const { container } = render(
    <EmbeddingSettingsSection
      t={t}
      modelConfig={{ keys: [] }}
      setModelConfig={vi.fn(async () => {})}
    />,
  );

  const bar = await screen.findByRole('progressbar', { name: 'Runtime status' });
  expect(bar).not.toHaveAttribute('aria-valuenow');
  expect(container.querySelector('.local-model-progress')).not.toBeNull();
  expect(container.querySelector('.local-model-card__alerts')).toBeNull();
  expect(screen.queryByText(/No cloud retrieval model is assigned/)).toBeNull();
  expect(screen.queryByText('Error')).toBeNull();

  // Even under cloud backend while runtime is still loading, no-embedding-model stays suppressed.
  act(() => {
    useLocalEmbeddingStore.setState({
      localEmbeddingStatus: embeddingStatus({
        backend: 'remote',
        runtime: { phase: 'loading', errorCode: null },
        activation: { phase: 'failed', errorCode: 'no-embedding-model' },
      }),
    });
  });
  expect(container.querySelector('.local-model-card__alerts')).toBeNull();
  expect(screen.queryByText(/No cloud retrieval model is assigned/)).toBeNull();
});

it('follows local status and triggers loadModelConfig once when embeddingBackend is unset without cloud override', async () => {
  const origLoadModelConfig = useAppStore.getState().loadModelConfig;
  const loadModelConfig = vi.fn(async () => undefined);
  useAppStore.setState({ loadModelConfig });
  const localReady = embeddingStatus({ backend: 'local' });
  localReady.artifacts.phase = 'downloaded';
  vi.mocked(bridge.read).mockResolvedValue(localReady);

  try {
    render(
      <EmbeddingSettingsSection
        t={t}
        modelConfig={{ keys: [] }}
        setModelConfig={vi.fn(async () => {})}
      />,
    );
    await waitFor(() => expect(loadModelConfig).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('radio', { name: 'Local' })).toBeChecked();

    // Repeated status pushes must not re-trigger loadModelConfig.
    act(() => {
      useLocalEmbeddingStore.setState({
        localEmbeddingStatus: { ...localReady, runtime: { phase: 'ready', errorCode: null } },
      });
    });
    expect(loadModelConfig).toHaveBeenCalledTimes(1);
  } finally {
    useAppStore.setState({ loadModelConfig: origLoadModelConfig });
  }
});

it('renders unified local-model-progress with percent, bytes, verified files, and speed during embedding download', async () => {
  const mb = 1024 * 1024;
  const downloading = embeddingStatus({ backend: 'local' });
  downloading.artifacts = {
    ...downloading.artifacts,
    phase: 'downloading',
    operationId: 'dl-embed-1',
    receivedBytes: 256 * mb,
    totalBytes: 512 * mb,
    verifiedFiles: 4,
    totalFiles: 12,
    speedBytesPerSec: 18.5 * mb,
  };
  vi.mocked(bridge.read).mockResolvedValue(downloading);

  const { container } = render(
    <EmbeddingSettingsSection
      t={t}
      modelConfig={{ keys: [], embeddingBackend: 'local' }}
      setModelConfig={vi.fn(async () => {})}
    />,
  );

  const bar = await screen.findByRole('progressbar', { name: 'Local model files' });
  expect(bar).toHaveAttribute('aria-valuenow', '0.5');
  const box = container.querySelector('.local-model-progress');
  expect(box).not.toBeNull();
  expect(screen.getByText('50% downloaded')).toBeInTheDocument();
  expect(screen.getByText('256.0 MB / 512.0 MB')).toBeInTheDocument();
  expect(screen.getByText('4 / 12 files verified')).toBeInTheDocument();
  expect(box!.querySelector('.local-model-progress__speed')).toHaveTextContent('18.5 MB/s');
});
