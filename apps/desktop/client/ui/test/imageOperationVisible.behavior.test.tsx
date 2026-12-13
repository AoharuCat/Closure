/** Actual mounted Studio/editor controls (native zero-iframe React 19 workbench);
 * only the external Main request boundary is a fixture. */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ImageStudioRequest,
  ImageStudioView,
  StudioWireResult,
} from '@closure/shared-contracts/contracts/image-studio';
import type {
  ImageOperationPreparation,
  ImageOperationView,
} from '@closure/shared-contracts/contracts/image-operation';
import { ImageStudioEditor } from '../src/features/editor/visualAssets/studio/ImageStudioEditor';
import { useAppStore } from '../src/shared/store/appStore';
import { translate } from '../src/shared/i18n/useI18n';
import { discardCloseSaveParticipants } from '../src/shared/hooks/closeSaveParticipants';

const projectId = '60000000-0000-4000-8000-000000000001';
const versionId = 'saved-author-version';
const t = (key: string) => translate('en-US', key);
let studio: ImageStudioView;
let operation: ImageOperationView | null;
let request: ReturnType<typeof vi.fn<(input: ImageStudioRequest) => Promise<StudioWireResult>>>;
let events: string[];
const prepared: ImageOperationPreparation = {
  source: {
    ref: {
      work: { namespace: 'project', workId: projectId, registryId: '00001' },
      domain: 'project-document',
      sourceId: 'project.yaml',
      contentHash: 'main-observed-source-content',
    },
    horizon: null,
    storyTime: null,
    viewpoint: null,
  },
  target: {
    carrier: 'http',
    connectionId: 'selected-connection',
    modelId: 'selected-image',
    configurationRevision: 'actual-config-snapshot',
    executionIdentity: 'actual-execution-snapshot',
  },
  capabilities: {
    generation: 'configured',
    referenceEdit: 'unverified',
    batch: 'configured',
    admittedSamples: 3,
    remoteVerification: 'unverified',
  },
};

function candidate(number: number) {
  return {
    candidateId: `candidate-${number}`,
    directionId: 'saved-author-branch',
    sampleId: `sample-${number}`,
    operationId: operation!.handle.operationId,
    projectId,
    sourceRevision: 'main-qualified-source',
    assetId: `media-${number}`,
    assetVersion: 1,
    contentHash: `actual-pixel-hash-${number}`,
    studioVersionId: `generated-version-${number}`,
    status: 'imported' as const,
    parentCandidateId: null,
    references: [],
    seed: null,
  };
}

function generated(operationId: string, samples: number): ImageOperationView {
  const result: ImageOperationView = {
    handle: { operationId, conversationId: '301' },
    runId: 'native-run',
    revision: 1,
    source: {
      projectId,
      sourceId: 'project.yaml',
      sourceRevision: 'main-qualified-source',
      qualificationId: 'main-qualified-observation',
      horizon: null,
      storyTime: null,
      viewpoint: null,
    },
    target: prepared.target,
    purpose: 'cover',
    phase: 'awaiting-selection',
    candidates: [],
    selectedCandidateId: null,
    manualDraftRevision: versionId,
    maxImages: samples * 2,
    remainingImages: samples,
    requestedCount: samples,
    receivedCount: samples,
    importedCount: samples,
    attempts: [{ taskId: 'native-task', attemptId: 'native-attempt', state: 'received' }],
    usage: 'unknown',
  };
  operation = result;
  result.candidates = Array.from({ length: samples }, (_, index) => candidate(index + 1));
  studio.media = result.candidates.map((item) => ({
    assetId: item.assetId,
    version: item.assetVersion,
    novelId: projectId,
    registryId: '00001',
    relativePath: `assets/${item.assetId}.png`,
    sha256: item.contentHash,
    mimeType: 'image/png',
    width: 1,
    height: 1,
    provenance: {
      kind: 'import',
      sourceName: item.sampleId + '.png',
      receivedAt: '2026-11-03T00:00:00.000Z',
      upstreamVersionId: item.studioVersionId,
    },
    stage: 'indexed',
    error: null,
  }));
  return result;
}

beforeEach(() => {
  operation = null;
  events = [];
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
    usageTargets: [
      {
        label: 'Novel',
        sourceId: 'project.yaml:meta',
        sourceRevision: '17',
        target: { kind: 'project-cover', subjectId: projectId, slot: 'cover' },
      },
    ],
    context: {
      novelId: projectId,
      sourceId: 'project.yaml:meta',
      sourceRevision: '17',
      sourceHash: 'main-context-hash',
      snapshot: '{"name":"Novel"}',
      prepared: true,
      inputsSent: false,
      sourceQualification: 'not-qualified-for-execution',
      horizon: null,
      storyTime: null,
      viewpoint: null,
      referenceRoles: [],
      returnTarget: { kind: 'image_gen' },
    },
  };
  useAppStore.setState({
    currentProject: { projectId, path: 'C:/Private-Fixture/Novel', name: 'Novel', type: 'novel' },
    resolvedLocale: 'en-US',
    modelConfig: {
      keys: [
        {
          id: 'selected-connection',
          name: 'Chosen connection',
          protocol: 'openai-compatible',
          baseUrl: 'https://fixture.invalid/v1',
          apiKey: '',
          models: [
            { id: 'selected-image', alias: 'Chosen image', capability: 'image', enabled: true },
          ],
        },
      ],
    },
    openSettingsSection: vi.fn(),
  });
  request = vi.fn(async (input: ImageStudioRequest): Promise<StudioWireResult> => {
    if (input.action === 'command' && input.name === 'workbench.commit') {
      events.push('saved-draft-handoff');
      return { ok: true, data: null, view: structuredClone(studio) };
    }
    events.push(input.action === 'operation' ? input.operation.method : input.action);
    let data: unknown = null;
    if (input.action === 'open') studio.binding.documentId = input.documentId;
    if (input.action === 'command' && input.name === 'version.list')
      data = {
        versions: [
          {
            id: versionId,
            branchId: 'saved-author-branch',
            branchName: 'Author branch',
            number: 2,
          },
        ],
        origin: null,
        derived: [],
      };
    if (input.action === 'operation-prepare') data = prepared;
    if (input.action === 'operation') {
      if (input.operation.method === 'start')
        data = generated(input.operation.input.operationId, input.operation.input.samples);
      else if (input.operation.method === 'select' && operation)
        operation = {
          ...operation,
          revision: operation.revision + 1,
          selectedCandidateId: input.operation.input.candidateId,
          phase: 'selected',
        };
      else if (input.operation.method === 'stop' && operation)
        operation = { ...operation, revision: operation.revision + 1, phase: 'stopped' };
      data ??= operation;
    }
    if (input.action === 'operation-review') {
      const item = operation!.candidates.find(
        (value) => value.candidateId === input.review.candidateId,
      )!;
      data = {
        assetId: item.assetId,
        assetVersion: item.assetVersion,
        contentHash: item.contentHash,
        observed: 'The actual image has one person; the left sleeve is cropped.',
      };
    }
    if (input.action === 'bind') {
      studio = {
        ...studio,
        revision: studio.revision + 1,
        projectRevision: studio.projectRevision! + 1,
        uses: [{ assetId: input.assetId, target: input.target, revision: 1 }],
      };
    }
    return { ok: true, data, view: structuredClone(studio) };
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
  const composeTab = ui.container.querySelector(
    '[data-testid="vs-create-subview-tabs"] [data-submode-tab="compose"]',
  ) as HTMLElement | null;
  if (composeTab && composeTab.getAttribute('aria-selected') !== 'true') {
    fireEvent.click(composeTab);
  }
  fireEvent.click(await screen.findByTestId('vs-cabin-tab-params'));
  fireEvent.click(screen.getByTestId('vs-open-managed-ops-drawer'));
  await screen.findByRole('button', { name: t('imageStudio.operation.prepare') });
  expect(ui.container.querySelectorAll('iframe')).toHaveLength(0);
  return ui;
}

async function ready() {
  const ui = await mount();
  fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.loadWorks') }));
  await screen.findByRole('option', { name: 'Author branch · 2' });
  fireEvent.change(screen.getByLabelText(t('imageStudio.operation.workVersion')), {
    target: { value: versionId },
  });
  fireEvent.change(screen.getByLabelText(t('imageStudio.operation.target')), {
    target: { value: JSON.stringify({ keyId: 'selected-connection', modelId: 'selected-image' }) },
  });
  fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.prepare') }));
  await screen.findByText(t('imageStudio.operation.configuredUnverified'));
  return ui;
}

const opsPanel = () =>
  within(document.querySelector('[data-studio-operation="true"]') as HTMLElement);

describe('actual image operation visible boundary', () => {
  it('keeps the manual document mounted and sends the saved work with exact Main source and target', async () => {
    const ui = await ready();
    fireEvent.change(opsPanel().getByLabelText(t('imageStudio.operation.samples')), {
      target: { value: '2' },
    });
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.generate') }));
    await screen.findByText(t('imageStudio.operation.phase.awaiting-selection'), { exact: false });
    const start = request.mock.calls
      .map(([input]) => input)
      .find((input) => input.action === 'operation' && input.operation.method === 'start')!;
    expect(start).toMatchObject({
      action: 'operation',
      operation: {
        method: 'start',
        input: {
          workVersionId: versionId,
          directionId: 'saved-author-branch',
          source: prepared.source,
          target: prepared.target,
          samples: 2,
        },
      },
    });
    expect(events.indexOf('saved-draft-handoff')).toBeLessThan(events.indexOf('start'));
    expect(request.mock.calls.filter(([input]) => input.action === 'bind')).toHaveLength(0);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(ui.container.querySelectorAll('iframe')).toHaveLength(0);
    expect(screen.getByTestId('vs-compose-workspace')).toBeVisible();
    expect(screen.getByRole('button', { name: t('imageStudio.import') })).toBeVisible();
  });

  it('keeps user selection distinct from adoption and displays only the returned pixel observation', async () => {
    const ui = await ready();
    fireEvent.change(opsPanel().getByLabelText(t('imageStudio.operation.samples')), {
      target: { value: '2' },
    });
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.generate') }));
    await waitFor(() =>
      expect(document.querySelector('[data-candidate-id="candidate-2"]')).not.toBeNull(),
    );
    const card = within(document.querySelector('[data-candidate-id="candidate-2"]') as HTMLElement);
    fireEvent.click(card.getByRole('button', { name: t('imageStudio.operation.select') }));
    await waitFor(() =>
      expect(
        card.getByRole('button', { name: t('imageStudio.operation.selected') }),
      ).toHaveAttribute('aria-pressed', 'true'),
    );
    expect(request.mock.calls.filter(([input]) => input.action === 'bind')).toHaveLength(0);
    fireEvent.change(screen.getByLabelText(t('imageStudio.operation.keep')), {
      target: { value: 'Keep the coat\nKeep the composition' },
    });
    fireEvent.change(screen.getByLabelText(t('imageStudio.operation.change')), {
      target: { value: 'Soften the expression' },
    });
    expect(screen.getByRole('button', { name: t('imageStudio.operation.refine') })).toBeDisabled();
    expect(screen.getByText(t('imageStudio.operation.referenceUnverified'))).toBeVisible();
    fireEvent.click(card.getByRole('button', { name: t('imageStudio.operation.review') }));
    await card.findByText('The actual image has one person; the left sleeve is cropped.');
    const review = request.mock.calls
      .map(([input]) => input)
      .find((input) => input.action === 'operation-review')!;
    expect(review).toMatchObject({
      action: 'operation-review',
      review: { handle: operation!.handle, candidateId: 'candidate-2' },
    });
    expect(
      Object.keys(
        (review as Extract<ImageStudioRequest, { action: 'operation-review' }>).review,
      ).sort(),
    ).toEqual(['candidateId', 'handle', 'instruction', 'reviewId']);
    fireEvent.click(card.getByRole('button', { name: t('imageStudio.useCover') }));
    await waitFor(() =>
      expect(card.getByRole('button', { name: t('imageStudio.used') })).toBeDisabled(),
    );
    expect(
      request.mock.calls.map(([input]) => input).find((input) => input.action === 'bind'),
    ).toMatchObject({
      assetId: 'media-2',
      target: { kind: 'project-cover', subjectId: projectId, slot: 'cover' },
      expectedRevision: 4,
      expectedProjectRevision: 17,
    });
  });

  it('shows partial and unknown native results and reconciles without generating again', async () => {
    const implementation = request.getMockImplementation()!;
    request.mockImplementation(async (input) => {
      const result = await implementation(input);
      if (input.action === 'operation' && input.operation.method === 'start' && operation) {
        operation = {
          ...operation,
          requestedCount: 3,
          receivedCount: 1,
          importedCount: 1,
          candidates: operation.candidates.slice(0, 1),
          attempts: [{ taskId: 'native-task', attemptId: 'native-attempt', state: 'unknown' }],
        };
        studio.media = studio.media.slice(0, 1);
        return { ok: true, data: operation, view: structuredClone(studio) };
      }
      return result;
    });
    await ready();
    fireEvent.change(opsPanel().getByLabelText(t('imageStudio.operation.samples')), {
      target: { value: '3' },
    });
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.generate') }));
    await screen.findByText(t('imageStudio.operation.unknown'));
    expect(screen.getByText(t('imageStudio.operation.partial'))).toBeVisible();
    expect(
      screen.getByRole('button', { name: t('imageStudio.operation.generate') }),
    ).toBeDisabled();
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

  it('does not submit after the source document is detached during preparation', async () => {
    let complete!: (result: StudioWireResult) => void;
    const pending = new Promise<StudioWireResult>((resolve) => {
      complete = resolve;
    });
    const implementation = request.getMockImplementation()!;
    request.mockImplementation((input) =>
      input.action === 'operation-prepare' ? pending : implementation(input),
    );
    const ui = await mount();
    fireEvent.change(screen.getByLabelText(t('imageStudio.operation.target')), {
      target: {
        value: JSON.stringify({ keyId: 'selected-connection', modelId: 'selected-image' }),
      },
    });
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.prepare') }));
    await waitFor(() =>
      expect(request.mock.calls.some(([input]) => input.action === 'operation-prepare')).toBe(true),
    );
    ui.unmount();
    await act(async () => {
      complete({ ok: true, data: prepared, view: structuredClone(studio) });
      await pending;
    });
    expect(request.mock.calls.filter(([input]) => input.action === 'operation')).toHaveLength(0);
  });
});
