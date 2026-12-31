import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type {
  EmbeddingSettingsDesktopApi,
  EmbeddingSettingsStatus,
  IndexStatus,
} from '@closure/shared-contracts';
import { EmbeddingSettingsSection } from '../src/features/model-settings/EmbeddingSettingsSection';
import { KbIndexSettingsPage } from '../src/features/kb-index/KbIndexSettingsPage';
import { useAppStore } from '../src/shared/store/appStore';
import { useKbIndexStore } from '../src/shared/store/kbIndexStore';
import { useLocalEmbeddingStore } from '../src/shared/store/localEmbeddingStore';
import { translate } from '../src/shared/i18n/useI18n';
import {
  embeddingStatus,
  unconfiguredGlobalBudget,
  uninitializedGlobalBudgetUpdate,
} from './localEmbeddingFixtures';

const originalKb = useKbIndexStore.getState();
const originalLocal = useLocalEmbeddingStore.getState();
const t = (key: string, vars?: Record<string, string | number>) => translate('en-US', key, vars);
const oldIndex: IndexStatus = {
  embeddingConfiguredModelId: 'target-model',
  craft: { count: 4, pending: 0, model: 'original-cloud-model', degraded: false },
  story: {
    projectId: null,
    projectAssets: 0,
    assetCards: 0,
    settingMd: 0,
    chapterChunks: 0,
    chapterSummaries: 0,
    pending: 0,
    model: null,
    degraded: false,
  },
};
let status: EmbeddingSettingsStatus;
let index: IndexStatus;
let changed: (value: EmbeddingSettingsStatus) => void;
let bridge: EmbeddingSettingsDesktopApi;
let getIndex: ReturnType<typeof vi.fn<() => Promise<IndexStatus>>>;
beforeEach(() => {
  useAppStore.setState({ currentProject: null });
  useLocalEmbeddingStore.setState({
    localEmbeddingStatus: null,
    localEmbeddingReading: false,
    localEmbeddingAction: null,
    localEmbeddingError: null,
    readLocalEmbedding: originalLocal.readLocalEmbedding,
    watchLocalEmbedding: originalLocal.watchLocalEmbedding,
    runLocalEmbeddingCommand: originalLocal.runLocalEmbeddingCommand,
  });
  useKbIndexStore.setState({
    indexStatus: null,
    indexLoading: false,
    indexError: null,
    indexRebuilding: null,
    fetchIndexStatus: originalKb.fetchIndexStatus,
  });
  status = embeddingStatus({
    backend: 'local',
    activeBackend: 'remote',
    activeSelectionRevision: 'cloud-selection-1',
    runtime: { phase: 'ready', errorCode: null },
    activation: { phase: 'building', errorCode: null },
    vectorAdmission: true,
  });
  status.artifacts.phase = 'downloaded';
  status.artifacts.verifiedFiles = 12;
  index = oldIndex;
  getIndex = vi.fn(async () => index);
  bridge = {
    read: vi.fn(async () => status),
    command: vi.fn(async () => ({ ok: true as const, status })),
    onChanged: vi.fn((listener) => {
      changed = listener;
      return vi.fn();
    }),
    readGlobalBudget: vi.fn(async () => unconfiguredGlobalBudget()),
    updateGlobalBudget: vi.fn(async () => uninitializedGlobalBudgetUpdate()),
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
      chapter: { getIndexStatus: getIndex },
    },
  });
});
afterEach(() => cleanup());

it.each(['model', 'index'] as const)(
  '%s keeps committed owner visible through retirement and refreshes real index snapshots',
  async (page) => {
    render(
      page === 'model' ? (
        <EmbeddingSettingsSection
          t={t}
          modelConfig={{ keys: [], embeddingBackend: 'local' }}
          setModelConfig={vi.fn(async () => {})}
        />
      ) : (
        <KbIndexSettingsPage t={t} />
      ),
    );
    if (page === 'model')
      await userEvent.click(screen.getByRole('button', { name: 'Advanced diagnostics & details' }));
    await screen.findByText(/original-cloud-model/);
    await waitFor(() => expect(useKbIndexStore.getState().indexLoading).toBe(false));
    const initialReads = getIndex.mock.calls.length;
    index = {
      ...oldIndex,
      craft: { count: 9, pending: 0, model: 'committed-model-2', degraded: false },
    };
    status = {
      ...status,
      activeBackend: 'local',
      activeSelectionRevision: 'committed-selection-2',
      activation: { phase: 'retiring', errorCode: null },
    };
    act(() => {
      changed(status);
    });
    await screen.findByText('Switching runtime');
    await screen.findByText(/committed-model-2/);
    const revisionLocator = (rev: string) =>
      page === 'model'
        ? screen.getByText(`Configuration revision: ${rev}`)
        : screen.getByTitle(`Configuration revision: ${rev}`);
    expect(revisionLocator('committed-selection-2')).toBeTruthy();
    expect(screen.queryByText('Not ready')).toBeNull();
    expect(getIndex).toHaveBeenCalledTimes(initialReads + 1);
    const retiringReads = getIndex.mock.calls.length;
    act(() => {
      changed({ ...status, artifacts: { ...status.artifacts, receivedBytes: 541822049 } });
    });
    expect(getIndex).toHaveBeenCalledTimes(retiringReads);
    if (page === 'model') {
      expect(screen.getByRole('progressbar', { name: 'Previous runtime cleanup' })).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Load now' })).toBeNull();
      expect(screen.getByRole('button', { name: 'Release VRAM' })).toBeTruthy();
    }
    index = { ...index, craft: { ...index.craft, pending: 2, degraded: true } };
    status = {
      ...status,
      activation: { phase: 'cleanup-failed', errorCode: 'previous-exit-unconfirmed' },
      vectorAdmission: false,
    };
    act(() => {
      changed(status);
    });
    await screen.findByText('Previous runtime cleanup failed');
    await waitFor(() => expect(useKbIndexStore.getState().indexStatus?.craft.pending).toBe(2));
    expect(getIndex).toHaveBeenCalledTimes(retiringReads + 1);
    expect(
      screen.getByText(
        /The new index is active, but the previous runtime could not finish cleanup/,
      ),
    ).toBeTruthy();
    expect(revisionLocator('committed-selection-2')).toBeTruthy();
    expect(screen.queryByText('Not ready')).toBeNull();
    expect(useLocalEmbeddingStore.getState().localEmbeddingStatus?.activeBackend).toBe('local');
    expect(useKbIndexStore.getState().indexStatus?.craft.model).toBe('committed-model-2');
    if (page === 'model') expect(screen.queryByRole('button', { name: 'Load now' })).toBeNull();

    // Pushes are best effort: a later observed commit can have the same phase.
    status = { ...status, activation: { phase: 'active', errorCode: null }, vectorAdmission: true };
    act(() => {
      changed(status);
    });
    await waitFor(() => expect(getIndex).toHaveBeenCalledTimes(retiringReads + 2));
    index = {
      ...index,
      craft: { count: 3, pending: 1, model: 'committed-model-3', degraded: true },
    };
    status = { ...status, activeSelectionRevision: 'committed-selection-3' };
    act(() => {
      changed(status);
    });
    await screen.findByText(/committed-model-3/);
    expect(getIndex).toHaveBeenCalledTimes(retiringReads + 3);
    expect(bridge.command).not.toHaveBeenCalled();
  },
);

it.each(['model', 'index'] as const)(
  '%s distinguishes an active provider from an activated index generation',
  async (page) => {
    status = {
      ...status,
      activeBackend: 'local',
      activeSelectionRevision: 'bootstrap-selection',
      activation: { phase: 'provider-active', errorCode: null },
      runtime: { phase: 'ready', errorCode: null },
      vectorAdmission: true,
    };
    // The empty source snapshot has no published indexed model. Provider evidence
    // must not turn either zero counts or a still-unknown index into activation.
    index = { ...oldIndex, craft: { count: 0, pending: 0, model: null, degraded: false } };
    let resolveIndex!: (value: IndexStatus) => void;
    const pending = new Promise<IndexStatus>((resolve) => {
      resolveIndex = resolve;
    });
    getIndex.mockReturnValue(pending);
    render(
      page === 'model' ? (
        <EmbeddingSettingsSection
          t={t}
          modelConfig={{ keys: [], embeddingBackend: 'local' }}
          setModelConfig={vi.fn(async () => {})}
        />
      ) : (
        <KbIndexSettingsPage t={t} />
      ),
    );
    if (page === 'model')
      await userEvent.click(screen.getByRole('button', { name: 'Advanced diagnostics & details' }));
    await screen.findByText('Backend active');
    expect(screen.getByText(/Retrieval backend is ready\./)).toBeTruthy();
    expect(
      page === 'model'
        ? screen.getByText('Configuration revision: bootstrap-selection')
        : screen.getByTitle('Configuration revision: bootstrap-selection'),
    ).toBeTruthy();
    expect(useKbIndexStore.getState().indexStatus).toBeNull();
    if (page === 'model') {
      expect(screen.getByText(/Global craft library: Pending read/)).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Load now' })).toBeNull();
      expect(screen.getByRole('button', { name: 'Release VRAM' })).toBeTruthy();
    }
    act(() => {
      resolveIndex(index);
    });
    await waitFor(() => expect(useKbIndexStore.getState().indexStatus?.craft.count).toBe(0));
    expect(useKbIndexStore.getState().indexStatus?.craft.model).toBeNull();
    expect(screen.getByText('Backend active')).toBeTruthy();
    if (page === 'model')
      expect(
        screen.getByText(/Indexed model: No indexed vector model; pending vectors: 0/),
      ).toBeTruthy();
    else expect(screen.getByText(t('kbIndex.modelNone'))).toBeTruthy();
    expect(screen.queryByText('Active')).toBeNull();
    expect(screen.queryByText(/New index active/)).toBeNull();
    expect(screen.queryByText(/Index complete/i)).toBeNull();
    expect(bridge.command).not.toHaveBeenCalled();
  },
);
