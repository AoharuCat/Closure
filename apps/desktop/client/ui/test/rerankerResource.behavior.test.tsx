/** UI-4: explicit resource actions never install, assign or synthesize completion. */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import type {
  ModelConfig,
  RerankerResourceSnapshot as ContractRerankerSnapshot,
} from '@closure/shared-contracts';
import {
  RerankerResourceCard,
  type RerankerResourceCardProps,
} from '../src/features/model-settings/RerankerResourceCard';
import { RerankerResourceSection } from '../src/features/model-settings/RerankerResourceSection';
import { translate } from '../src/shared/i18n/useI18n';
import type { RerankerResourceSnapshot } from '../src/shared/rerank/presentation';
import { useAppStore } from '../src/shared/store/appStore';
import { useRerankerResourceStore } from '../src/shared/store/rerankerResourceStore';

const t: RerankerResourceCardProps['t'] = (key, vars) => translate('en-US', key, vars);
const ready: RerankerResourceSnapshot = Object.freeze({
  state: 'ready',
  model: 'Captured reranker',
  revision: 'model-r1',
  runtimeAvailable: true,
  files: 'retained',
  offline: false,
});
function props(snapshot: RerankerResourceSnapshot = ready): RerankerResourceCardProps {
  return {
    t,
    snapshot,
    assignmentLabel: 'Configured online reranker',
    onInspect: vi.fn(),
    onDownload: vi.fn(),
    onCancelDownload: vi.fn(),
    onLoad: vi.fn(),
    onUnload: vi.fn(),
    onRetry: vi.fn(),
    onOpenAssignments: vi.fn(),
  };
}
function view(input: RerankerResourceCardProps) {
  return (
    <FluentProvider theme={webLightTheme}>
      <RerankerResourceCard {...input} />
    </FluentProvider>
  );
}
afterEach(cleanup);

it('mounting loading and navigation keep resource receipts and assignment independent', () => {
  const input = props();
  render(view(input));
  for (const action of [
    input.onInspect,
    input.onDownload,
    input.onCancelDownload,
    input.onLoad,
    input.onUnload,
    input.onRetry,
    input.onOpenAssignments,
  ])
    expect(action).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Load now' }));
  expect(input.onLoad).toHaveBeenCalledOnce();
  expect(screen.getByText('Ready · Standby')).toBeInTheDocument();
  expect(screen.queryByText('Running')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Model roles →' }));
  expect(input.onOpenAssignments).toHaveBeenCalledOnce();
  expect(screen.getByText('Current assignment: Configured online reranker')).toBeInTheDocument();
  expect(ready.state).toBe('ready');
});

it('reports missing model and unavailable runtime honestly with only explicit inspection', () => {
  const input = props({
    ...ready,
    state: 'missing',
    model: null,
    revision: null,
    files: 'missing',
    runtimeAvailable: false,
    runtimeReason: 'Runtime package is not present',
    offline: true,
  });
  render(view(input));
  expect(screen.getByText('Model not ready')).toBeInTheDocument();
  expect(screen.getByText('Not downloaded')).toBeInTheDocument();
  expect(
    screen.getByText('Offline. Connect to the network to download model files.'),
  ).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Load now' })).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Download model files' })).toBeDisabled();
  expect(input.onDownload).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Advanced diagnostics & details' }));
  expect(screen.getByText('Local files not downloaded')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Inspect resources' }));
  expect(input.onInspect).toHaveBeenCalledOnce();
});

it('does not load while runtime availability is unavailable or unrecorded', () => {
  const input = props({ ...ready, runtimeAvailable: false });
  const mounted = render(view(input));
  expect(screen.getByRole('button', { name: 'Load now' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Load now' }));
  expect(input.onLoad).not.toHaveBeenCalled();
  mounted.rerender(view({ ...input, snapshot: { ...ready, runtimeAvailable: null } }));
  expect(screen.getByRole('button', { name: 'Load now' })).toBeDisabled();
  expect(screen.getByText('Runtime status pending check.')).toBeInTheDocument();
});

it('releasing memory offline keeps recorded files and assignment until a new receipt arrives', () => {
  const input = props({ ...ready, state: 'loaded', offline: true });
  render(view(input));
  fireEvent.click(screen.getByRole('button', { name: 'Release VRAM' }));
  expect(input.onUnload).toHaveBeenCalledOnce();
  expect(input.onOpenAssignments).not.toHaveBeenCalled();
  expect(screen.getByText('Current assignment: Configured online reranker')).toBeInTheDocument();
  expect(
    screen.getByText(/Offline\. Downloaded local model files remain available\./),
  ).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Advanced diagnostics & details' }));
  expect(screen.getByText('Local files ready')).toBeInTheDocument();
});

it('keeps checking and loading host driven without fake progress or automatic commands', () => {
  const input = props({ ...ready, state: 'checking' });
  const mounted = render(view(input));
  expect(screen.getByText('Verifying')).toBeInTheDocument();
  const checkingBar = screen.getByRole('progressbar', { name: 'Verifying' });
  expect(checkingBar).not.toHaveAttribute('aria-valuenow');
  expect(screen.queryByText(/\d+%/)).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Advanced diagnostics & details' }));
  expect(screen.getByRole('button', { name: 'Inspect resources' })).toBeDisabled();
  mounted.rerender(view({ ...input, snapshot: { ...ready, state: 'loading' } }));
  expect(screen.getByText('Loading')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Inspect resources' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Model roles →' })).toBeEnabled();
  const loadingBar = screen.getByRole('progressbar', { name: 'Loading' });
  expect(loadingBar).not.toHaveAttribute('aria-valuenow');
  expect(screen.queryByText(/\d+%/)).not.toBeInTheDocument();
  expect(input.onLoad).not.toHaveBeenCalled();
  expect(input.onInspect).not.toHaveBeenCalled();
});

it('retries a resource error explicitly and honors the hosts pending action', () => {
  const input = props({ ...ready, state: 'error', error: 'Verified manifest mismatch' });
  const mounted = render(view(input));
  expect(screen.getByText('Verified manifest mismatch')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(input.onRetry).toHaveBeenCalledOnce();
  mounted.rerender(view({ ...input, pendingAction: 'retry' }));
  expect(screen.getByRole('button', { name: 'Retry' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Advanced diagnostics & details' }));
  expect(screen.getByRole('button', { name: 'Inspect resources' })).toBeDisabled();
  expect(screen.getByText('Error')).toBeInTheDocument();
});

it('preserves zero manifest counts and unknown bytes without RAM or model defaults', () => {
  const input = props({ ...ready, model: null, revision: null, fileCount: 0 });
  render(view(input));
  fireEvent.click(screen.getByRole('button', { name: 'Advanced diagnostics & details' }));
  const details = screen.getByRole('group', { name: 'Advanced diagnostics & details' });
  expect(within(details).getByText('0')).toBeInTheDocument();
  expect(within(details).getAllByText('Not recorded')).toHaveLength(2);
  expect(screen.queryByText(/\d+\s*(GB|MB|GiB|MiB)/)).not.toBeInTheDocument();
});

it('downloads missing pinned files only on an explicit action and blocks offline or busy starts', () => {
  const missing: RerankerResourceSnapshot = Object.freeze({
    ...ready,
    state: 'missing',
    files: 'missing',
  });
  const input = props(missing);
  const mounted = render(view(input));
  expect(input.onDownload).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Download model files' }));
  expect(input.onDownload).toHaveBeenCalledOnce();
  expect(input.onLoad).not.toHaveBeenCalled();
  expect(input.onOpenAssignments).not.toHaveBeenCalled();
  expect(screen.getByText('Not downloaded')).toBeInTheDocument();
  expect(missing.files).toBe('missing');
  mounted.rerender(view({ ...input, pendingAction: 'download' }));
  expect(screen.getByRole('button', { name: 'Download model files' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Download model files' }));
  expect(input.onDownload).toHaveBeenCalledOnce();
  mounted.rerender(view({ ...input, snapshot: { ...missing, offline: true } }));
  expect(screen.getByRole('button', { name: 'Download model files' })).toBeDisabled();
  expect(screen.getByText('Current assignment: Configured online reranker')).toBeInTheDocument();
});

it('shows host driven downloading with explicit cancellation and no fabricated progress', () => {
  const downloading: RerankerResourceSnapshot = Object.freeze({
    ...ready,
    state: 'downloading',
    files: 'missing',
  });
  const input = { ...props(downloading), pendingAction: 'download' as const };
  const mounted = render(view(input));
  expect(screen.getByText('Downloading')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Advanced diagnostics & details' }));
  expect(screen.getByRole('button', { name: 'Inspect resources' })).toBeDisabled();
  expect(screen.queryByRole('button', { name: 'Download model files' })).not.toBeInTheDocument();
  const downloadBar = screen.getByRole('progressbar', { name: 'Downloading' });
  expect(downloadBar).not.toHaveAttribute('aria-valuenow');
  expect(screen.queryByText(/\d+%/)).not.toBeInTheDocument();
  expect(input.onCancelDownload).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Cancel download' }));
  expect(input.onCancelDownload).toHaveBeenCalledOnce();
  expect(input.onDownload).not.toHaveBeenCalled();
  expect(input.onLoad).not.toHaveBeenCalled();
  expect(input.onOpenAssignments).not.toHaveBeenCalled();
  expect(screen.getByText('Downloading')).toBeInTheDocument();
  expect(downloading.files).toBe('missing');
  expect(screen.getByText('Current assignment: Configured online reranker')).toBeInTheDocument();
  mounted.rerender(view({ ...input, pendingAction: 'cancel-download' }));
  expect(screen.getByRole('button', { name: 'Cancel download' })).toBeDisabled();
});

it('localizes artifact-range-corrupt and suppresses duplicate topError when snapshot.error matches', () => {
  const failed = { ...ready, state: 'error' as const, error: 'artifact-range-corrupt' };
  const { container } = render(view({ ...props(failed), topError: 'artifact-range-corrupt' }));
  expect(
    screen.getByText(
      'Resumable download range check failed and temporary partial data was cleared. Please retry.',
    ),
  ).toBeInTheDocument();
  expect(screen.queryByText(/artifact-range-corrupt/)).not.toBeInTheDocument();
  expect(container.querySelectorAll('.local-model-card__alerts .fui-MessageBar')).toHaveLength(1);
});

it('renders unified local-model-progress with percent, bytes, verified files, and live speed during downloading', () => {
  const mb = 1024 * 1024;
  const downloading: RerankerResourceSnapshot = Object.freeze({
    ...ready,
    state: 'downloading',
    files: 'missing',
    receivedBytes: 50 * mb,
    totalBytes: 100 * mb,
    verifiedFiles: 2,
    fileCount: 5,
    speedBytesPerSec: 12.5 * mb,
  });
  const { container } = render(view(props(downloading)));
  const box = container.querySelector('.local-model-progress');
  expect(box).not.toBeNull();
  const bar = screen.getByRole('progressbar', { name: 'Downloading' });
  expect(bar).toHaveAttribute('aria-valuenow', '0.5');
  expect(screen.getByText('Downloading 50%')).toBeInTheDocument();
  expect(screen.getByText('50% downloaded')).toBeInTheDocument();
  expect(screen.getByText('50.0 MB / 100.0 MB')).toBeInTheDocument();
  expect(screen.getByText('2 / 5 files verified')).toBeInTheDocument();
  expect(box!.querySelector('.local-model-progress__speed')).toHaveTextContent('12.5 MB/s');
});

it('syncs modelConfig once when reranker becomes ready/loaded under an unconfigured profile', async () => {
  const origLoadModelConfig = useAppStore.getState().loadModelConfig;
  const origWatch = useRerankerResourceStore.getState().watchRerankerResources;
  const loadModelConfig = vi.fn(async () => undefined);
  const readySnap: ContractRerankerSnapshot = {
    state: 'ready',
    model: 'onnx-community/gte-multilingual-reranker-base',
    revision: 'rev-1',
    runtimeAvailable: true,
    files: 'retained',
    offline: false,
    operationId: null,
  };
  useRerankerResourceStore.setState({
    rerankerResourceSnapshot: readySnap,
    rerankerResourceSubscribed: true,
    rerankerResourceReading: false,
    rerankerResourcePendingAction: null,
    rerankerResourceError: null,
    watchRerankerResources: () => () => {},
  });
  useAppStore.setState({ loadModelConfig });
  try {
    const unconfigured: ModelConfig = { keys: [] };
    const { rerender } = render(
      <FluentProvider theme={webLightTheme}>
        <RerankerResourceSection t={t} modelConfig={unconfigured} onOpenAssignments={vi.fn()} />
      </FluentProvider>,
    );
    await waitFor(() => expect(loadModelConfig).toHaveBeenCalledTimes(1));

    // Repeated snapshot updates while still ready/loaded must not re-enter loadModelConfig.
    useRerankerResourceStore.setState({
      rerankerResourceSnapshot: { ...readySnap, state: 'loaded' },
    });
    rerender(
      <FluentProvider theme={webLightTheme}>
        <RerankerResourceSection t={t} modelConfig={unconfigured} onOpenAssignments={vi.fn()} />
      </FluentProvider>,
    );
    expect(loadModelConfig).toHaveBeenCalledTimes(1);

    // Explicit remote backend must never trigger auto-sync.
    loadModelConfig.mockClear();
    rerender(
      <FluentProvider theme={webLightTheme}>
        <RerankerResourceSection
          t={t}
          modelConfig={{ keys: [], rerankBackend: 'remote' }}
          onOpenAssignments={vi.fn()}
        />
      </FluentProvider>,
    );
    expect(loadModelConfig).not.toHaveBeenCalled();
  } finally {
    useAppStore.setState({ loadModelConfig: origLoadModelConfig });
    useRerankerResourceStore.setState({
      watchRerankerResources: origWatch,
      rerankerResourceSnapshot: null,
      rerankerResourceSubscribed: false,
    });
  }
});
