import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ModelConfig,
  RerankerResourceSnapshot,
  RerankerResourcesDesktopApi,
} from '@closure/shared-contracts';

vi.mock('../src/features/model-settings/useModelLibrary', () => ({
  useModelLibrary: () => ({
    editorMode: 'list',
    startNewKey: vi.fn(),
    selectKey: vi.fn(),
    dirty: false,
    draft: { name: '', id: '' },
    applyDraft: vi.fn(),
    backToList: vi.fn(),
    pendingDeleteId: null,
    pendingDeleteKey: null,
    confirmDelete: vi.fn(),
    cancelDelete: vi.fn(),
  }),
}));
vi.mock('../src/features/model-settings/ChatGPTConnectionSection', () => ({
  ChatGPTConnectionSection: () => <div>ChatGPT connection fixture</div>,
}));
vi.mock('../src/features/model-settings/EmbeddingSettingsSection', () => ({
  EmbeddingSettingsSection: () => <div>Embedding settings fixture</div>,
}));
vi.mock('../src/features/model-settings/ProviderList', () => ({
  ProviderList: () => <div>Provider list fixture</div>,
}));
vi.mock('../src/features/model-settings/ProviderDetail', () => ({
  ProviderDetail: () => <div>Provider detail fixture</div>,
}));
vi.mock('../src/features/model-settings/DeleteConfirmDialog', () => ({
  DeleteConfirmDialog: () => null,
}));
vi.mock('../src/features/model-settings/AgyBridgeSection', () => ({
  AgyBridgeSection: () => <div>Bridge fixture</div>,
}));
vi.mock('../src/features/model-settings/AgyTextAgentSection', () => ({
  AgyTextAgentSection: () => <div>Text agent fixture</div>,
}));
vi.mock('../src/features/model-settings/CliConsentSection', () => ({
  CliConsentSection: () => <div>CLI consent fixture</div>,
}));

import { ModelSettingsPage } from '../src/features/model-settings/ModelSettingsPage';
import { useAppStore } from '../src/shared/store/appStore';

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
  'rerankerResource.openAssignments': 'Go to Model assignments',
  'rerankerResource.details': 'Resource details',
  'rerankerResource.revision': 'Model revision',
  'rerankerResource.fileCount': 'Files in manifest',
  'rerankerResource.totalBytes': 'Total bytes in manifest',
  'rerankerResource.manifestHint': 'Size is shown only from recorded metadata.',
  'rerankerResource.assignmentSummary': 'Current assignment: {target}',
  'rerankerResource.roleTag': 'Retrieval Reranker',
  'rerankerResource.lifecycleLine': 'Auto-ready on startup',
  'rerankerResource.openAssignmentsShort': 'Model roles →',
  'settings.modelConfig': 'Models',
  'settings.modelSubtitle': 'Configure providers.',
  'settings.addProvider': 'Add provider',
  'settings.chatgpt.advanced': 'Advanced',
  'settings.chatgpt.advancedHint': 'CLI providers',
  'settings.chatgpt.addCli': 'Add CLI provider',
  'settings.agyToolsGroup': 'Tools',
  'settings.agyToolsGroupDesc': 'Tool settings',
  'settings.rerankModelAuto': 'Auto (by capability)',
};

const t = (key: string, vars?: Record<string, string | number>) => {
  const base = translations[key] ?? key;
  return vars ? base.replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? `{${k}}`)) : base;
};
const modelConfig: ModelConfig = { keys: [] } as ModelConfig;
const snapshot: RerankerResourceSnapshot = {
  state: 'missing',
  model: 'gte-multilingual-reranker',
  revision: 'revision-1',
  runtimeAvailable: true,
  files: 'missing',
  offline: false,
  totalBytes: 1024,
  fileCount: 2,
  operationId: null,
  receivedBytes: null,
};

let bridge: RerankerResourcesDesktopApi;

beforeEach(() => {
  bridge = {
    read: vi.fn(async () => snapshot),
    command: vi.fn(async () => ({ ok: true as const, status: snapshot })),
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
  useAppStore.setState({
    rerankerResourceSnapshot: snapshot,
    rerankerResourceReading: false,
    rerankerResourcePendingAction: null,
    rerankerResourceError: null,
  });
});

afterEach(() => cleanup());

describe('ModelSettingsPage reranker mount', () => {
  it('mounts the checked resource card only when production navigation is supplied', async () => {
    const { unmount } = render(
      <ModelSettingsPage
        t={t}
        modelConfig={modelConfig}
        setModelConfig={vi.fn(async () => {})}
        onOpenAssignments={vi.fn()}
        initialTab="local"
      />,
    );
    expect(await screen.findByText('gte-multilingual-reranker')).toBeTruthy();
    expect(screen.getByText('Current assignment: Auto (by capability)')).toBeTruthy();
    unmount();

    render(
      <ModelSettingsPage
        t={t}
        modelConfig={modelConfig}
        setModelConfig={vi.fn(async () => {})}
        initialTab="local"
      />,
    );
    expect(screen.queryByText('gte-multilingual-reranker')).toBeNull();
  });
});
