/** Actual Studio/editor mount (native zero-iframe React 19 workbench); only the Main wire is a fixture. */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ImageStudioRequest,
  ImageStudioView,
  StudioWireResult,
} from '@closure/shared-contracts/contracts/image-studio';
import type {
  ImageOperationStart,
  ImageOperationView,
} from '@closure/shared-contracts/contracts/image-operation';
import { ImageStudioEditor } from '../src/features/editor/visualAssets/studio/ImageStudioEditor';
import { useAppStore } from '../src/shared/store/appStore';
import { translate } from '../src/shared/i18n/useI18n';
import { discardCloseSaveParticipants } from '../src/shared/hooks/closeSaveParticipants';

const projectId = '60000000-0000-4000-8000-000000000001';
const handle = { operationId: '60000000-0000-4000-8000-000000000002', conversationId: '301' };
const t = (key: string) => translate('en-US', key);
const original: ImageOperationStart = {
  operationId: handle.operationId,
  workVersionId: 'saved-original-version',
  directionId: 'saved-original-direction',
  purpose: 'cover',
  samples: 3,
  maxImages: 6,
  source: {
    ref: {
      work: { namespace: 'project', workId: projectId, registryId: '00001' },
      domain: 'project-document',
      sourceId: 'project.yaml',
      contentHash: 'original-source-hash',
    },
    horizon: 'author-horizon',
    storyTime: null,
    viewpoint: null,
  },
  target: {
    carrier: 'http',
    connectionId: 'original-connection',
    modelId: 'original-model',
    configurationRevision: 'original-config',
    executionIdentity: 'original-execution',
  },
};
const restored: ImageOperationView = {
  handle,
  runId: 'original-native-run',
  revision: 7,
  source: {
    projectId,
    sourceId: 'project.yaml',
    sourceRevision: 'original-source-revision',
    qualificationId: 'original-qualification',
    horizon: 'author-horizon',
    storyTime: null,
    viewpoint: null,
  },
  target: original.target,
  purpose: original.purpose,
  phase: 'awaiting-selection',
  candidates: [],
  selectedCandidateId: null,
  manualDraftRevision: original.workVersionId,
  maxImages: original.maxImages,
  remainingImages: 3,
  requestedCount: 3,
  receivedCount: 0,
  importedCount: 0,
  attempts: [{ taskId: 'original-native-task', attemptId: 'original-attempt', state: 'unknown' }],
  usage: 'unknown',
};
let studio: ImageStudioView;
let request: ReturnType<typeof vi.fn<(input: ImageStudioRequest) => Promise<StudioWireResult>>>;
let events: string[];
let refuseSave: boolean;

beforeEach(() => {
  events = [];
  refuseSave = false;
  const scope = {
    novelId: projectId,
    expectedSourceRevision: '17',
    horizon: 'author-horizon',
    storyTime: null,
    viewpoint: null,
    referenceRoles: [],
  };
  studio = {
    binding: {
      closureProjectId: projectId,
      hostSessionId: 'main-studio-owner',
      documentId: 'pending-open',
    },
    revision: 4,
    projectRevision: 17,
    workbench: { version: 2, activeTabId: 'author-tab', tabs: [] },
    media: [],
    uses: [],
    context: {
      novelId: projectId,
      horizon: scope.horizon,
      storyTime: null,
      viewpoint: null,
      referenceRoles: [],
      sourceId: 'project.yaml:meta',
      sourceRevision: '17',
      sourceHash: 'main-context-hash',
      snapshot: '{"name":"Novel"}',
      prepared: true,
      inputsSent: false,
      sourceQualification: 'not-qualified-for-execution',
      returnTarget: { kind: 'image_gen' },
    },
    sourceEntries: [
      {
        kind: 'project',
        label: 'Novel',
        context: { ...scope, sourceId: 'project.yaml:meta', returnTarget: { kind: 'image_gen' } },
      },
      {
        kind: 'asset-card',
        label: 'Mira',
        cardType: 'character',
        context: {
          ...scope,
          sourceId: 'asset-card:canonical-mira',
          returnTarget: { kind: 'asset-card', cardId: 'canonical-mira' },
        },
      },
    ],
    operations: {
      entries: [{ handle, start: original, contextSourceId: 'project.yaml:meta' }],
      hasMore: true,
    },
  };
  useAppStore.setState({
    currentProject: { projectId, path: 'C:/Private-Fixture/Novel', name: 'Novel', type: 'novel' },
    resolvedLocale: 'en-US',
    modelConfig: { keys: [] },
    openSettingsSection: vi.fn(),
  });
  request = vi.fn(async (input: ImageStudioRequest): Promise<StudioWireResult> => {
    if (input.action === 'command' && input.name === 'workbench.commit') {
      events.push('saved-draft-handoff');
      if (refuseSave) {
        return {
          ok: false,
          error: { code: 'conflict', message: 'Draft conflict' },
          recovery: structuredClone(studio),
        };
      }
      return { ok: true, data: null, view: structuredClone(studio) };
    }
    events.push(input.action === 'operation' ? input.operation.method : input.action);
    if (input.action === 'close')
      return { ok: false, error: { code: 'unavailable', message: 'studio document closed' } };
    if (input.action === 'open') {
      studio = {
        ...studio,
        binding: {
          ...studio.binding,
          documentId: input.documentId,
          hostSessionId: input.documentId,
        },
      };
      if (input.context) {
        const { expectedSourceRevision, ...context } = input.context;
        studio.context = {
          ...context,
          sourceRevision: expectedSourceRevision,
          sourceHash: 'main-captured-card-hash',
          snapshot: '{"id":"canonical-mira","name":"Mira","type":"character"}',
          prepared: true,
          inputsSent: false,
          sourceQualification: 'not-qualified-for-execution',
        };
      }
    }
    return {
      ok: true,
      data: input.action === 'operation' ? structuredClone(restored) : null,
      view: structuredClone(studio),
    };
  });
  window.closureDesktop = { imageStudio: { request } } as unknown as typeof window.closureDesktop;
});

afterEach(async () => {
  cleanup();
  await new Promise((resolve) => setTimeout(resolve, 0));
  discardCloseSaveParticipants();
});

async function mount() {
  const ui = render(<ImageStudioEditor />);
  fireEvent.click(await screen.findByTestId('vs-cabin-tab-params'));
  fireEvent.click(await screen.findByTestId('vs-open-managed-ops-drawer'));
  await screen.findByRole('button', { name: t('imageStudio.operation.restore') });
  expect(ui.container.querySelectorAll('iframe')).toHaveLength(0);
  return ui;
}

describe('actual image operation discovery boundary', () => {
  it('discovers native originals without starting and explicitly restores the exact unknown original', async () => {
    await mount();
    expect(request.mock.calls.filter(([input]) => input.action === 'operation')).toHaveLength(0);
    expect(screen.getByText(t('imageStudio.operation.historyWindow'))).toBeVisible();
    fireEvent.change(screen.getByLabelText(t('imageStudio.operation.history')), {
      target: { value: JSON.stringify(handle) },
    });
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.restore') }));
    await screen.findByText(t('imageStudio.operation.unknown'));
    const starts = request.mock.calls
      .map(([input]) => input)
      .filter((input) => input.action === 'operation' && input.operation.method === 'start');
    expect(starts).toHaveLength(1);
    expect(
      (starts[0] as Extract<ImageStudioRequest, { action: 'operation' }>).operation.input,
    ).toEqual(original);
    expect(events.indexOf('saved-draft-handoff')).toBeLessThan(events.indexOf('start'));
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.refresh') }));
    await waitFor(() =>
      expect(
        request.mock.calls.filter(
          ([input]) => input.action === 'operation' && input.operation.method === 'reconcile',
        ),
      ).toHaveLength(1),
    );
    expect(
      request.mock.calls.filter(
        ([input]) => input.action === 'operation' && input.operation.method === 'start',
      ),
    ).toHaveLength(1);
  });

  it('opens the canonical Main source context after the existing manual save handoff', async () => {
    const ui = await mount();
    const context = structuredClone(studio.sourceEntries![1].context);
    expect(screen.getByRole('option', { name: 'Mira · Character' })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(t('imageStudio.operation.sourceContext')), {
      target: { value: context.sourceId },
    });
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.openSource') }));
    await waitFor(() =>
      expect(request.mock.calls.filter(([input]) => input.action === 'open')).toHaveLength(2),
    );
    const second = request.mock.calls
      .map(([input]) => input)
      .filter((input) => input.action === 'open')[1];
    expect((second as Extract<ImageStudioRequest, { action: 'open' }>).context).toEqual(context);
    expect(events.indexOf('saved-draft-handoff')).toBeLessThan(events.lastIndexOf('open'));
    expect(ui.container.querySelectorAll('iframe')).toHaveLength(0);
    expect(request.mock.calls.filter(([input]) => input.action === 'operation')).toHaveLength(0);
  });

  it('retains the current source and document when the manual save handoff is refused', async () => {
    const ui = await mount();
    refuseSave = true;
    fireEvent.change(screen.getByLabelText(t('imageStudio.operation.sourceContext')), {
      target: { value: studio.sourceEntries![1].context.sourceId },
    });
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.openSource') }));
    await screen.findByText('Draft conflict');
    expect(request.mock.calls.filter(([input]) => input.action === 'open')).toHaveLength(1);
    expect(ui.container.querySelectorAll('iframe')).toHaveLength(0);
    expect(studio.context!.sourceId).toBe('project.yaml:meta');
  });

  it('distinguishes unavailable discovery from a genuinely empty native history returned by read', async () => {
    delete studio.operations;
    await mount();
    expect(screen.getByText(t('imageStudio.operation.historyUnavailable'))).toBeVisible();
    expect(screen.queryByText(t('imageStudio.operation.historyEmpty'))).not.toBeInTheDocument();
    studio.operations = { entries: [], hasMore: false };
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.refresh') }));
    await screen.findByText(t('imageStudio.operation.historyEmpty'));
    expect(
      screen.queryByText(t('imageStudio.operation.historyUnavailable')),
    ).not.toBeInTheDocument();
    expect(request.mock.calls.filter(([input]) => input.action === 'operation')).toHaveLength(0);
  });
});
