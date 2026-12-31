import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ModelConfig,
  RerankerResourceResult,
  RerankerResourceSnapshot,
  RerankerResourcesDesktopApi,
} from '@closure/shared-contracts';
import { RerankerResourceSection } from '../src/features/model-settings/RerankerResourceSection';
import { useRerankerResourceStore } from '../src/shared/store/rerankerResourceStore';

const translations: Record<string, string> = {
  'rerankerResource.title': 'Local text reranker',
  'rerankerResource.description': 'Prepare resources here.',
  'rerankerResource.modelUnknown': 'Model not recorded',
  'rerankerResource.unknown': 'Not recorded',
  'rerankerResource.state.missing': 'Model files missing',
  'rerankerResource.state.downloading': 'Downloading model files',
  'rerankerResource.state.checking': 'Checking resources',
  'rerankerResource.state.ready': 'Ready to load',
  'rerankerResource.state.loading': 'Loading',
  'rerankerResource.state.loaded': 'Loaded in memory',
  'rerankerResource.state.error': 'Resource error',
  'rerankerResource.files.missing': 'No local files',
  'rerankerResource.files.retained': 'Local files retained',
  'rerankerResource.files.unknown': 'Local files not checked',
  'rerankerResource.runtimeUnavailable': 'The local runtime is unavailable.',
  'rerankerResource.runtimeUnknown': 'Runtime availability has not been checked.',
  'rerankerResource.missingHint': 'Download the pinned model files.',
  'rerankerResource.errorUnknown': 'The operation failed without a recorded reason.',
  'rerankerResource.inspect': 'Inspect resources',
  'rerankerResource.download': 'Download pinned model files',
  'rerankerResource.cancelDownload': 'Cancel download',
  'rerankerResource.load': 'Load into memory',
  'rerankerResource.unload': 'Release memory',
  'rerankerResource.retry': 'Retry resource operation',
  'rerankerResource.resourceHint': 'Loading does not assign this model.',
  'rerankerResource.assignment': 'Current rerank assignment',
  'rerankerResource.assignmentSummary': 'Current assignment: {target}',
  'rerankerResource.roleTag': 'Retrieval Reranker',
  'rerankerResource.lifecycleLine': 'Auto-ready on startup',
  'rerankerResource.downloadingPercent': 'Downloading {percent}%',
  'rerankerResource.openAssignments': 'Go to Model assignments',
  'rerankerResource.openAssignmentsShort': 'Go to Model assignments',
  'rerankerResource.details': 'Resource details',
  'rerankerResource.revision': 'Model revision',
  'rerankerResource.fileCount': 'Files in manifest',
  'rerankerResource.totalBytes': 'Total bytes in manifest',
  'rerankerResource.manifestHint': 'Size is shown only from recorded metadata.',
  'settings.rerankModelAuto': 'Auto (by capability)',
};

const t = (key: string, vars?: Record<string, string | number>) => {
  const base = translations[key] ?? key;
  return vars ? base.replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? `{${k}}`)) : base;
};
const snapshot = (patch: Partial<RerankerResourceSnapshot> = {}): RerankerResourceSnapshot => ({
  state: 'missing',
  model: 'gte-multilingual-reranker',
  revision: 'revision-1',
  runtimeAvailable: true,
  files: 'missing',
  offline: false,
  totalBytes: 2048,
  fileCount: 2,
  operationId: null,
  receivedBytes: null,
  ...patch,
});
const modelConfig = (patch: Partial<ModelConfig> = {}): ModelConfig =>
  ({
    keys: [],
    ...patch,
  }) as ModelConfig;

let bridge: RerankerResourcesDesktopApi;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

beforeEach(() => {
  bridge = {
    read: vi.fn(async () => snapshot()),
    command: vi.fn(async () => ({ ok: true as const, status: snapshot() })),
    onChanged: vi.fn(() => vi.fn()),
  };
  Object.assign(window, {
    closureDesktop: {
      localMl: {
        ...(bridge?.read !== undefined ? { rerankerRead: bridge.read } : {}),
        ...(bridge?.command !== undefined ? { rerankerCommand: bridge.command } : {}),
        ...(bridge?.onChanged !== undefined ? { rerankerOnChanged: bridge.onChanged } : {}),
      },
    },
  });
  useRerankerResourceStore.setState({
    rerankerResourceSnapshot: snapshot(),
    rerankerResourceReading: false,
    rerankerResourceSubscribed: false,
    rerankerResourcePendingAction: null,
    rerankerResourceError: null,
  });
});

afterEach(() => cleanup());

describe('reranker resource settings section', () => {
  it('mounts the checked card and renders the actual local assignment without the stale remote ref', async () => {
    const staleRemote = {
      keys: [
        {
          id: 'remote-key',
          name: 'Remote provider',
          models: [{ id: 'remote-rerank', alias: 'Stale remote reranker' }],
        },
      ],
      rerankBackend: 'local' as const,
      rerankModel: { keyId: 'remote-key', modelId: 'remote-rerank' },
    } as ModelConfig;
    useRerankerResourceStore.setState({
      rerankerResourceSnapshot: snapshot({ state: 'ready', files: 'retained' }),
    });
    vi.mocked(bridge.read).mockResolvedValueOnce(snapshot({ state: 'ready', files: 'retained' }));
    const onOpenAssignments = vi.fn();

    render(
      <RerankerResourceSection
        t={t}
        modelConfig={staleRemote}
        onOpenAssignments={onOpenAssignments}
      />,
    );

    expect(await screen.findByText('gte-multilingual-reranker')).toBeTruthy();
    expect(screen.getByText('Current assignment: gte-multilingual-reranker')).toBeTruthy();
    expect(screen.queryByText(/Stale remote reranker/)).toBeNull();
    expect(screen.getByText('Ready to load')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Go to Model assignments' }));
    expect(onOpenAssignments).toHaveBeenCalledOnce();
  });

  it('uses the existing remote model label and automatic translation', async () => {
    const remote = {
      keys: [
        {
          id: 'remote-key',
          name: 'Remote provider',
          models: [{ id: 'remote-rerank', alias: 'Configured remote reranker' }],
        },
      ],
      rerankBackend: 'remote' as const,
      rerankModel: { keyId: 'remote-key', modelId: 'remote-rerank' },
    } as ModelConfig;
    const { rerender } = render(
      <RerankerResourceSection t={t} modelConfig={remote} onOpenAssignments={vi.fn()} />,
    );
    expect(await screen.findByText('Current assignment: Configured remote reranker')).toBeTruthy();
    rerender(
      <RerankerResourceSection t={t} modelConfig={modelConfig()} onOpenAssignments={vi.fn()} />,
    );
    expect(screen.getByText('Current assignment: Auto (by capability)')).toBeTruthy();
  });

  // CR32: the mounted section must receive the operationId through the real bridge subscription.
  it('downloads, receives live progress and cancels while the original command remains pending', async () => {
    const downloading = deferred<RerankerResourceResult>();
    const cancelling = deferred<RerankerResourceResult>();
    let changed!: (status: RerankerResourceSnapshot) => void;
    vi.mocked(bridge.onChanged).mockImplementation((listener) => {
      changed = listener;
      return vi.fn();
    });
    vi.mocked(bridge.command)
      .mockReturnValueOnce(downloading.promise)
      .mockReturnValueOnce(cancelling.promise);
    render(
      <RerankerResourceSection
        t={t}
        modelConfig={modelConfig({ rerankBackend: 'remote' })}
        onOpenAssignments={vi.fn()}
      />,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Download pinned model files' }));
    expect(bridge.command).toHaveBeenCalledExactlyOnceWith({ action: 'download' });
    expect(useRerankerResourceStore.getState().rerankerResourcePendingAction).toBe('download');
    act(() =>
      changed(
        snapshot({ state: 'downloading', operationId: 'download-current', receivedBytes: 64 }),
      ),
    );
    expect(screen.getByText('Downloading 3%')).toBeTruthy();
    const cancel = screen.getByRole('button', { name: 'Cancel download' });
    expect(cancel).toBeEnabled();
    fireEvent.click(cancel);
    expect(bridge.command).toHaveBeenLastCalledWith({
      action: 'cancel-download',
      operationId: 'download-current',
    });
    expect(cancel).toBeDisabled();
    await act(async () => {
      cancelling.resolve({ ok: true, status: snapshot() });
    });
    expect(screen.getByText('Model files missing')).toBeTruthy();
    await act(async () => {
      downloading.resolve({ ok: true, status: snapshot({ state: 'ready', files: 'retained' }) });
    });
    expect(screen.getByText('Model files missing')).toBeTruthy();
    expect(screen.queryByText('Ready to load')).toBeNull();
    expect(useRerankerResourceStore.getState().rerankerResourcePendingAction).toBeNull();
  });

  it('shows honest loading and read-error views before a first snapshot', async () => {
    const pending = new Promise<RerankerResourceSnapshot>(() => {});
    vi.mocked(bridge.read).mockReturnValueOnce(pending);
    useRerankerResourceStore.setState({
      rerankerResourceSnapshot: null,
      rerankerResourceReading: false,
    });
    const { unmount } = render(
      <RerankerResourceSection t={t} modelConfig={modelConfig()} onOpenAssignments={vi.fn()} />,
    );
    await waitFor(() => expect(screen.getByText('Checking resources')).toBeTruthy());
    expect(screen.queryByText('Current rerank assignment')).toBeNull();
    unmount();

    Object.assign(window, {
      closureDesktop: {
        localMl: {
          ...(bridge?.read !== undefined ? { rerankerRead: bridge.read } : {}),
          ...(bridge?.command !== undefined ? { rerankerCommand: bridge.command } : {}),
          ...(bridge?.onChanged !== undefined ? { rerankerOnChanged: bridge.onChanged } : {}),
          rerankerRead: vi.fn(async () => {
            throw new Error('read-failed');
          }),
        },
      },
    });
    render(
      <RerankerResourceSection t={t} modelConfig={modelConfig()} onOpenAssignments={vi.fn()} />,
    );
    expect(await screen.findByText('read-failed')).toBeTruthy();
    expect(screen.queryByText('Current rerank assignment')).toBeNull();
  });

  it('shows checking before effects start, without inventing an initial failure', () => {
    useRerankerResourceStore.setState({
      rerankerResourceSnapshot: null,
      rerankerResourceError: null,
    });
    const html = renderToString(
      <RerankerResourceSection t={t} modelConfig={modelConfig()} onOpenAssignments={vi.fn()} />,
    );
    expect(html).toContain('Checking resources');
    expect(html).not.toContain('The operation failed without a recorded reason.');
  });

  it('retries a failed initial read without leaving the mounted section', async () => {
    const firstOff = vi.fn();
    const secondOff = vi.fn();
    vi.mocked(bridge.onChanged).mockReturnValueOnce(firstOff).mockReturnValueOnce(secondOff);
    vi.mocked(bridge.read).mockRejectedValueOnce(new Error('read-failed'));
    useRerankerResourceStore.setState({ rerankerResourceSnapshot: null });
    const { unmount } = render(
      <RerankerResourceSection t={t} modelConfig={modelConfig()} onOpenAssignments={vi.fn()} />,
    );
    expect(await screen.findByText('read-failed')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Retry resource operation' }));
    expect(await screen.findByRole('button', { name: 'Download pinned model files' })).toBeTruthy();
    expect(screen.queryByText('read-failed')).toBeNull();
    expect(bridge.read).toHaveBeenCalledTimes(2);
    expect(bridge.onChanged).toHaveBeenCalledTimes(2);
    expect(firstOff).toHaveBeenCalledOnce();
    expect(secondOff).not.toHaveBeenCalled();
    unmount();
    expect(secondOff).toHaveBeenCalledOnce();
  });

  it('keeps failed subscriptions visible and withholds unsafe resource controls until retry succeeds', async () => {
    const unsubscribe = vi.fn();
    vi.mocked(bridge.onChanged)
      .mockImplementationOnce(() => {
        throw new Error('subscription-failed');
      })
      .mockReturnValueOnce(unsubscribe);
    const { unmount } = render(
      <RerankerResourceSection t={t} modelConfig={modelConfig()} onOpenAssignments={vi.fn()} />,
    );
    expect(await screen.findByText('subscription-failed')).toBeTruthy();
    expect(bridge.read).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Download pinned model files' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Cancel download' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry resource operation' }));
    expect(await screen.findByRole('button', { name: 'Download pinned model files' })).toBeTruthy();
    expect(bridge.read).toHaveBeenCalledOnce();
    expect(screen.queryByText('subscription-failed')).toBeNull();
    unmount();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it('shows command failures alongside an existing snapshot', async () => {
    vi.mocked(bridge.command)
      .mockResolvedValueOnce({ ok: false, error: 'download-denied', status: snapshot() })
      .mockRejectedValueOnce(new Error('ipc-command-failed'));
    render(
      <RerankerResourceSection t={t} modelConfig={modelConfig()} onOpenAssignments={vi.fn()} />,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Download pinned model files' }));
    expect(await screen.findByText('download-denied')).toBeTruthy();
    expect(screen.getByText('Model files missing')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Resource details' }));
    fireEvent.click(screen.getByRole('button', { name: 'Inspect resources' }));
    expect(await screen.findByText('ipc-command-failed')).toBeTruthy();
    expect(screen.getByText('Model files missing')).toBeTruthy();
  });

  it('routes retry and unload through exact typed commands', async () => {
    useRerankerResourceStore.setState({
      rerankerResourceSnapshot: snapshot({ state: 'loaded', files: 'retained' }),
    });
    const { rerender } = render(
      <RerankerResourceSection
        t={t}
        modelConfig={modelConfig({ rerankBackend: 'local' })}
        onOpenAssignments={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Release memory' }));
    await waitFor(() => expect(bridge.command).toHaveBeenCalledWith({ action: 'unload' }));

    useRerankerResourceStore.setState({
      rerankerResourceSnapshot: snapshot({ state: 'error', error: 'download failed' }),
    });
    rerender(
      <RerankerResourceSection
        t={t}
        modelConfig={modelConfig({ rerankBackend: 'local' })}
        onOpenAssignments={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Retry resource operation' }));
    await waitFor(() => expect(bridge.command).toHaveBeenCalledWith({ action: 'retry' }));
  });

  it('localizes known reranker error codes and avoids duplicating identical card and top errors', async () => {
    const tWithCodes = (key: string, vars?: Record<string, string | number>) => {
      const dict: Record<string, string> = {
        ...translations,
        'rerankerResource.errorCodes.reranker-resource-busy':
          'Another reranker operation is in progress.',
        'rerankerResource.errorCodes.artifact-timeout':
          'Download timed out. Check network and retry.',
      };
      const base = dict[key] ?? key;
      return vars ? base.replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? `{${k}}`)) : base;
    };

    vi.mocked(bridge.command)
      .mockResolvedValueOnce({ ok: false, error: 'reranker-resource-busy', status: snapshot() })
      .mockResolvedValueOnce({
        ok: false,
        error: 'artifact-timeout',
        status: snapshot({ state: 'error', error: 'artifact-timeout' }),
      });

    render(
      <RerankerResourceSection
        t={tWithCodes}
        modelConfig={modelConfig()}
        onOpenAssignments={vi.fn()}
      />,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Download pinned model files' }));
    expect(await screen.findByText('Another reranker operation is in progress.')).toBeTruthy();
    expect(screen.queryByText('reranker-resource-busy')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Download pinned model files' }));
    expect(await screen.findAllByText('Download timed out. Check network and retry.')).toHaveLength(
      1,
    );
    expect(screen.queryByText('artifact-timeout')).toBeNull();
  });
});
