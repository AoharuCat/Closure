/** Actual mounted Studio controls and native zero-iframe save bridge. Main responses are fixtures; no native or provider call. */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ImageStudioRequest,
  ImageStudioView,
  StudioWireResult,
} from '@closure/shared-contracts/contracts/image-studio';
import type {
  ImageOperationPreparation,
  ImageOperationSavedPlan,
  ImageOperationView,
} from '@closure/shared-contracts/contracts/image-operation';
import { ImageStudioEditor } from '../src/features/editor/visualAssets/studio/ImageStudioEditor';
import { useAppStore } from '../src/shared/store/appStore';
import { translate } from '../src/shared/i18n/useI18n';
import { discardCloseSaveParticipants } from '../src/shared/hooks/closeSaveParticipants';

const projectId = '60000000-0000-4000-8000-000000000001';
const versionId = 'saved-author-version';
const t = (key: string, vars?: Record<string, string | number>) => translate('en-US', key, vars);
const prepared: ImageOperationPreparation = {
  source: {
    ref: {
      work: { namespace: 'project', workId: projectId, registryId: '00001' },
      domain: 'project-document',
      sourceId: 'project.yaml',
      contentHash: 'main-source',
    },
    horizon: null,
    storyTime: null,
    viewpoint: null,
  },
  target: {
    carrier: 'http',
    connectionId: 'chosen-connection',
    modelId: 'chosen-image',
    configurationRevision: 'main-config',
    executionIdentity: 'main-execution',
  },
  capabilities: {
    generation: 'configured',
    referenceEdit: 'unverified',
    batch: 'configured',
    admittedSamples: 3,
    remoteVerification: 'unverified',
  },
};
const savedPlan: ImageOperationSavedPlan = {
  planningId: '60000000-0000-4000-8000-000000000002',
  brief: {
    summary: 'Mira waits at the station after rain.',
    claims: [
      { kind: 'fact', text: 'Mira wears the blue coat.', sourceIds: ['asset-card:mira'] },
      { kind: 'proposal', text: 'Use reflected station light.', sourceIds: ['author-intent'] },
    ],
    identity: 'Mira',
    outfit: 'Blue coat',
    style: 'Quiet illustration',
    era: 'Present day',
    sceneState: 'After rain',
    keep: ['Keep the coat'],
    avoid: ['No crowd'],
    checks: ['Check the hands'],
  },
  directions: [
    {
      id: 'native-direction-1',
      title: 'Station doorway',
      description: 'Frame Mira in the doorway.',
      workVersionId: 'actual-saved-agent-1',
      keep: ['Blue coat'],
      change: ['Doorway framing'],
      requestedCount: 1,
    },
    {
      id: 'native-direction-2',
      title: 'Platform reflection',
      description: 'Frame the reflection on the platform.',
      workVersionId: 'actual-saved-agent-2',
      keep: ['Blue coat'],
      change: ['Low viewpoint'],
      requestedCount: 1,
    },
  ],
  native: {
    operation: {
      projectPath: 'C:/Private-Fixture/Novel',
      sessionId: 'native-planning-session',
      originalRequestId: 'native-planning-original',
    },
    nativeEntryId: 'native-planning-answer',
    modelRef: { keyId: 'actual-text-connection', modelId: 'actual-text-model' },
    replayed: false,
  },
};
let studio: ImageStudioView;
let view: ImageOperationView;
let request: ReturnType<typeof vi.fn<(input: ImageStudioRequest) => Promise<StudioWireResult>>>;
let events: string[];
let agentVersionsAvailable: boolean;

beforeEach(() => {
  events = [];
  agentVersionsAvailable = false;
  studio = {
    binding: {
      closureProjectId: projectId,
      hostSessionId: 'main-owner',
      documentId: 'pending-open',
    },
    revision: 4,
    projectRevision: 17,
    workbench: { version: 2, activeTabId: 'author-tab', tabs: [] },
    media: [],
    uses: [],
    operations: { entries: [], hasMore: false },
    sourceEntries: [
      {
        kind: 'project',
        label: 'Novel',
        context: {
          novelId: projectId,
          sourceId: 'project.yaml:meta',
          expectedSourceRevision: '17',
          horizon: null,
          storyTime: null,
          viewpoint: null,
          referenceRoles: [],
          returnTarget: { kind: 'image_gen' },
        },
      },
      {
        kind: 'asset-card',
        label: 'Mira',
        cardType: 'character',
        context: {
          novelId: projectId,
          sourceId: 'asset-card:mira',
          expectedSourceRevision: '17',
          horizon: null,
          storyTime: null,
          viewpoint: null,
          referenceRoles: [],
          returnTarget: { kind: 'asset-card', cardId: 'mira' },
        },
      },
    ],
    usageTargets: [
      {
        label: 'Novel',
        sourceId: 'project.yaml:meta',
        sourceRevision: '17',
        target: { kind: 'project-cover', subjectId: projectId, slot: 'cover' },
      },
    ],
  };
  view = {
    handle: { operationId: savedPlan.planningId, conversationId: '301' },
    runId: 'actual-native-run',
    revision: 1,
    source: {
      projectId,
      sourceId: 'project.yaml',
      sourceRevision: 'main-source-revision',
      qualificationId: 'main-source-qualification',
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
    maxImages: 2,
    remainingImages: 1,
    requestedCount: 1,
    receivedCount: 1,
    importedCount: 1,
    attempts: [{ taskId: 'native-task', attemptId: 'native-attempt', state: 'received' }],
    usage: 'unknown',
  };
  useAppStore.setState({
    currentProject: { projectId, path: 'C:/Private-Fixture/Novel', name: 'Novel', type: 'novel' },
    resolvedLocale: 'en-US',
    modelConfig: {
      keys: [
        {
          id: 'chosen-connection',
          name: 'Chosen connection',
          protocol: 'openai-compatible',
          baseUrl: 'https://fixture.invalid/v1',
          apiKey: '',
          models: [
            { id: 'chosen-image', alias: 'Chosen image', capability: 'image', enabled: true },
          ],
        },
      ],
    },
    openSettingsSection: vi.fn(),
  });
  request = vi.fn(async (input: ImageStudioRequest): Promise<StudioWireResult> => {
    events.push(
      input.action === 'operation'
        ? input.operation.method
        : input.action === 'command'
          ? input.name
          : input.action,
    );
    let data: unknown = null;
    if (input.action === 'open') studio.binding.documentId = input.documentId;
    if (input.action === 'command' && input.name === 'workbench.commit')
      studio = { ...studio, revision: studio.revision + 1 };
    if (input.action === 'command' && input.name === 'version.list')
      data = {
        versions: [
          {
            id: versionId,
            branchId: 'actual-author-branch',
            branchName: 'Author branch',
            number: 2,
          },
          ...(agentVersionsAvailable ? savedPlan.directions : []).map((direction, index) => ({
            id: direction.workVersionId,
            branchId: direction.id,
            branchName: direction.title,
            number: index + 3,
            source: 'agent',
            project: {
              metadata: {
                prompt_raw: `Saved prompt ${index + 1}`,
                negative_prompt: `Saved negative ${index + 1}`,
              },
            },
          })),
        ],
        origin: null,
        derived: [],
      };
    if (input.action === 'operation-prepare') data = prepared;
    if (input.action === 'operation' && input.operation.method === 'start') {
      view = {
        ...view,
        handle: { ...view.handle, operationId: input.operation.input.operationId },
        maxImages: input.operation.input.maxImages,
        remainingImages: input.operation.input.maxImages - input.operation.input.samples,
      };
      data = view;
    }
    if (input.action === 'operation-plan') {
      agentVersionsAvailable = true;
      data = view;
    }
    if (input.action === 'operation') data ??= view;
    return { ok: true, data: structuredClone(data), view: structuredClone(studio) };
  });
  window.closureDesktop = { imageStudio: { request } } as unknown as typeof window.closureDesktop;
});

afterEach(async () => {
  cleanup();
  await new Promise((resolve) => setTimeout(resolve, 0));
  discardCloseSaveParticipants();
});

async function configure() {
  fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.loadWorks') }));
  await screen.findByRole('option', { name: 'Author branch · 2' });
  fireEvent.change(screen.getByLabelText(t('imageStudio.operation.workVersion')), {
    target: { value: versionId },
  });
  fireEvent.change(screen.getByLabelText(t('imageStudio.operation.target')), {
    target: { value: JSON.stringify({ keyId: 'chosen-connection', modelId: 'chosen-image' }) },
  });
  fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.prepare') }));
  await screen.findByText(t('imageStudio.operation.configuredUnverified'));
}

async function openManagedOpsDrawer(ui: ReturnType<typeof render>) {
  const composeTab = ui.container.querySelector(
    '[data-testid="vs-create-subview-tabs"] [data-submode-tab="compose"]',
  ) as HTMLElement | null;
  if (composeTab && composeTab.getAttribute('aria-selected') !== 'true') {
    fireEvent.click(composeTab);
  }
  fireEvent.click(await screen.findByTestId('vs-cabin-tab-params'));
  fireEvent.click(screen.getByTestId('vs-open-managed-ops-drawer'));
  await screen.findByRole('button', { name: t('imageStudio.operation.prepare') });
}

async function ready() {
  const ui = render(<ImageStudioEditor />);
  await openManagedOpsDrawer(ui);
  expect(ui.container.querySelectorAll('iframe')).toHaveLength(0);
  await configure();
  return ui;
}

function chooseIntent() {
  fireEvent.change(screen.getByLabelText(t('imageStudio.operation.method')), {
    target: { value: 'intent' },
  });
  fireEvent.change(screen.getByLabelText(t('imageStudio.operation.intent')), {
    target: { value: 'Show Mira waiting at the station after rain.' },
  });
}

describe('actual image intent and finite control boundary', () => {
  it('allows the author to set a manual one-image total limit and sends it through the saved-work start without pacing controls', async () => {
    const ui = await ready();
    expect(ui.container.querySelector('[data-studio-pacing="true"]')).toBeNull();
    const limit = screen.getByRole('spinbutton', { name: t('imageStudio.operation.maxImages') });
    expect(limit).toHaveValue(2);
    fireEvent.change(limit, { target: { value: '1' } });
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.generate') }));
    await screen.findByText(t('imageStudio.operation.acceptedLimit', { maximum: 1, remaining: 0 }));
    const input = request.mock.calls
      .map(([value]) => value)
      .find(
        (value) => value.action === 'operation' && value.operation.method === 'start',
      ) as Extract<ImageStudioRequest, { action: 'operation' }>;
    expect(input).toMatchObject({
      action: 'operation',
      operation: {
        method: 'start',
        input: {
          maxImages: 1,
          samples: 1,
          workVersionId: versionId,
          source: prepared.source,
          target: prepared.target,
        },
      },
    });
    expect((input.operation as { input: Record<string, unknown> }).input).not.toHaveProperty(
      'pacing',
    );
    expect(request.mock.calls.filter(([value]) => value.action === 'operation-plan')).toHaveLength(
      0,
    );
  });

  it('keeps the finite limit editable and sends only declared planning fields with the post-save revision', async () => {
    const ui = await ready();
    chooseIntent();
    expect(ui.container.querySelector('[data-studio-pacing="true"]')).toBeNull();
    fireEvent.change(screen.getByLabelText(t('imageStudio.operation.directionCount')), {
      target: { value: '2' },
    });
    fireEvent.change(screen.getByLabelText(t('imageStudio.operation.variantsPerDirection')), {
      target: { value: '2' },
    });
    const limit = screen.getByRole('spinbutton', { name: t('imageStudio.operation.maxImages') });
    expect(limit).toHaveValue(6);
    fireEvent.change(limit, { target: { value: '3' } });
    expect(
      screen.getByRole('button', { name: t('imageStudio.operation.planGenerate') }),
    ).toBeDisabled();
    expect(request.mock.calls.filter(([value]) => value.action === 'operation-plan')).toHaveLength(
      0,
    );
    fireEvent.change(limit, { target: { value: '4' } });
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.planGenerate') }));
    await waitFor(() =>
      expect(
        request.mock.calls.filter(([value]) => value.action === 'operation-plan'),
      ).toHaveLength(1),
    );
    const input = request.mock.calls
      .map(([value]) => value)
      .find((value) => value.action === 'operation-plan') as Extract<
      ImageStudioRequest,
      { action: 'operation-plan' }
    >;
    expect(input.plan).toEqual({
      planningId: expect.any(String),
      baseWorkVersionId: versionId,
      model: { keyId: 'chosen-connection', modelId: 'chosen-image' },
      intent: 'Show Mira waiting at the station after rain.',
      purpose: 'cover',
      directionCount: 2,
      variantsPerDirection: 2,
      maxImages: 4,
      expectedRevision: 7,
    });
    expect(events.lastIndexOf('workbench.commit')).toBeLessThan(events.indexOf('operation-plan'));
    expect(
      request.mock.calls.filter(
        ([value]) => value.action === 'operation' && value.operation.method === 'start',
      ),
    ).toHaveLength(0);
  });

  it('renders the native brief directions and saved agent recipes while hiding legacy interval countdowns', async () => {
    view = {
      ...view,
      phase: 'interval',
      plan: savedPlan,
      planningStatus: { state: 'ready' },
      maxImages: 6,
      remainingImages: 2,
      requestedCount: 4,
      receivedCount: 0,
      importedCount: 0,
      attempts: [{ taskId: 'native-task', attemptId: null, state: 'pending' }],
      pacing: {
        phase: 'interval',
        remainingMs: 30000,
        until: 30000,
        reason: 'same connection interval',
      },
    };
    const ui = await ready();
    chooseIntent();
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.planGenerate') }));
    const plan = await screen.findByRole('region', { name: t('imageStudio.operation.planTitle') });
    expect(within(plan).getByText('Mira wears the blue coat.')).toBeVisible();
    expect(within(plan).getByText('Fact')).toBeVisible();
    expect(within(plan).getByText(/asset-card:mira/)).toBeVisible();
    expect(within(plan).getByRole('article', { name: 'Platform reflection' })).toBeVisible();
    expect(ui.container.textContent).not.toContain('same connection interval');
    expect(ui.container.textContent).not.toContain('imageStudio.operation.phase.interval');
    expect(
      screen.getByText(
        `${t('imageStudio.operation.phase.queued')} · ${t('imageStudio.operation.counts', { requested: 4, received: 0, imported: 0 })}`,
      ),
    ).toBeVisible();
    expect(
      screen.getByText(t('imageStudio.operation.acceptedLimit', { maximum: 6, remaining: 2 })),
    ).toBeVisible();
    expect(
      screen.queryByText(t('imageStudio.operation.phase.exploring'), { exact: false }),
    ).not.toBeInTheDocument();
    fireEvent.click(
      within(plan).getByRole('button', { name: t('imageStudio.operation.readRecipes') }),
    );
    const recipeToggle = await within(plan).findByRole('button', {
      name: 'Saved recipe · Station doorway · 3',
    });
    fireEvent.click(recipeToggle);
    expect(within(plan).getByText(t('imageStudio.operation.recipeSource.agent'))).toBeVisible();
    expect(within(plan).getByText('Saved prompt 1')).toBeVisible();
    expect(within(plan).getByText('Saved negative 1')).toBeVisible();
    expect(request.mock.calls.filter(([value]) => value.action === 'operation-plan')).toHaveLength(
      1,
    );
  });

  it('keeps an unconfirmed planning submission blocked and refreshes without silently resubmitting', async () => {
    const implementation = request.getMockImplementation()!;
    request.mockImplementation((input) =>
      input.action === 'operation-plan'
        ? Promise.resolve({
            ok: false,
            error: { code: 'response_failed', message: 'Planning response was lost' },
          })
        : implementation(input),
    );
    await ready();
    chooseIntent();
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.planGenerate') }));
    await screen.findByText(t('imageStudio.operation.unconfirmed'));
    expect(
      screen.getByRole('button', { name: t('imageStudio.operation.planGenerate') }),
    ).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.refresh') }));
    await waitFor(() =>
      expect(request.mock.calls.filter(([value]) => value.action === 'read')).toHaveLength(1),
    );
    expect(request.mock.calls.filter(([value]) => value.action === 'operation-plan')).toHaveLength(
      1,
    );
    expect(
      request.mock.calls.filter(
        ([value]) => value.action === 'operation' && value.operation.method === 'start',
      ),
    ).toHaveLength(0);
    expect(
      screen.getByRole('button', { name: t('imageStudio.operation.planGenerate') }),
    ).toBeDisabled();
  });

  it('reopens the same selected source at its latest Main revision after cover adoption and manual import', async () => {
    const implementation = request.getMockImplementation()!;
    request.mockImplementation(async (input) => {
      if (input.action === 'open' && input.context) {
        if (input.context.expectedSourceRevision !== String(studio.projectRevision)) {
          return { ok: false, error: { code: 'conflict', message: 'source revision changed' } };
        }
        const { expectedSourceRevision, ...context } = input.context;
        studio.context = {
          ...context,
          sourceRevision: expectedSourceRevision,
          sourceHash: 'main-card-snapshot',
          snapshot: '{"id":"mira"}',
          prepared: true,
          inputsSent: false,
          sourceQualification: 'not-qualified-for-execution',
        };
      }
      if (input.action === 'operation' && input.operation.method === 'start') {
        const candidate = {
          candidateId: 'generated-candidate',
          directionId: 'actual-author-branch',
          sampleId: 'sample-1',
          operationId: input.operation.input.operationId,
          projectId,
          sourceRevision: 'main-qualified-source',
          assetId: 'generated-media',
          assetVersion: 1,
          contentHash: 'generated-pixel-hash',
          studioVersionId: 'generated-version',
          status: 'imported' as const,
          parentCandidateId: null,
          references: [],
          seed: null,
        };
        view = { ...view, candidates: [candidate] };
        studio.media = [
          {
            assetId: candidate.assetId,
            version: 1,
            novelId: projectId,
            registryId: '00001',
            relativePath: 'assets/generated.png',
            sha256: candidate.contentHash,
            mimeType: 'image/png',
            width: 1,
            height: 1,
            provenance: {
              kind: 'import',
              sourceName: 'generated.png',
              receivedAt: '2026-11-03T00:00:00.000Z',
              upstreamVersionId: candidate.studioVersionId,
            },
            stage: 'indexed',
            error: null,
          },
        ];
      }
      if (input.action === 'operation' && input.operation.method === 'select')
        view = {
          ...view,
          revision: view.revision + 1,
          phase: 'selected',
          selectedCandidateId: input.operation.input.candidateId,
        };
      if (input.action === 'bind') {
        studio = {
          ...studio,
          projectRevision: studio.projectRevision! + 1,
          uses: [{ assetId: input.assetId, target: input.target, revision: 1 }],
        };
        studio.sourceEntries = studio.sourceEntries!.map((entry) => ({
          ...entry,
          context: { ...entry.context, expectedSourceRevision: String(studio.projectRevision) },
        }));
      }
      return implementation(input);
    });
    const ui = await ready();
    fireEvent.change(screen.getByLabelText(t('imageStudio.operation.sourceContext')), {
      target: { value: 'asset-card:mira' },
    });
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.openSource') }));
    await waitFor(() =>
      expect(request.mock.calls.filter(([input]) => input.action === 'open')).toHaveLength(2),
    );
    await screen.findByRole('button', { name: t('imageStudio.operation.prepare') });
    await configure();
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.generate') }));
    await screen.findByRole('button', { name: t('imageStudio.operation.select') });
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.select') }));
    await screen.findByRole('button', { name: t('imageStudio.operation.selected') });
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.useCover') }));
    await screen.findByRole('button', { name: t('imageStudio.used') });
    expect(studio.projectRevision).toBe(18);
    fireEvent.keyDown(window, { key: 'Escape' });
    const bytes = Uint8Array.from(
      atob(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l1sAAAAASUVORK5CYII=',
      ),
      (char) => char.charCodeAt(0),
    );
    const file = new File([bytes], 'manual.png', { type: 'image/png' });
    Object.defineProperty(file, 'arrayBuffer', { value: async () => bytes.buffer });
    fireEvent.change(ui.container.querySelector('input[type="file"]')!, {
      target: { files: [file] },
    });
    await waitFor(() =>
      expect(request.mock.calls.filter(([input]) => input.action === 'import')).toHaveLength(1),
    );
    expect(ui.container.querySelectorAll('iframe')).toHaveLength(0);
    // Reopening the same selected source now uses the refreshed expectedSourceRevision '18'
    await openManagedOpsDrawer(ui);
    fireEvent.change(screen.getByLabelText(t('imageStudio.operation.sourceContext')), {
      target: { value: 'asset-card:mira' },
    });
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.openSource') }));
    await waitFor(() =>
      expect(request.mock.calls.filter(([input]) => input.action === 'open')).toHaveLength(3),
    );
    const reopened = request.mock.calls
      .map(([input]) => input)
      .filter((input) => input.action === 'open')[2] as Extract<
      ImageStudioRequest,
      { action: 'open' }
    >;
    expect(reopened.context).toEqual(studio.sourceEntries![1].context);
    expect(reopened.context).toMatchObject({
      sourceId: 'asset-card:mira',
      expectedSourceRevision: '18',
      returnTarget: { kind: 'asset-card', cardId: 'mira' },
    });
    expect(screen.queryByText('source revision changed')).not.toBeInTheDocument();
    expect(request.mock.calls.filter(([input]) => input.action === 'import')).toHaveLength(1);
  });
});
