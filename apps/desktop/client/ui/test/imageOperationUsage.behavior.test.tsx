/** Actual Editor/Fluent/native zero-iframe save bridge; only Main wire responses are fixtures. */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ImageStudioRequest,
  ImageStudioView,
  StudioWireResult,
  MediaUseTarget,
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
const t = (key: string) => translate('en-US', key);
let studio: ImageStudioView;
let view: ImageOperationView | null;
let request: ReturnType<typeof vi.fn<(input: ImageStudioRequest) => Promise<StudioWireResult>>>;
let refuseBinding: boolean;
const prepared: ImageOperationPreparation = {
  source: {
    ref: {
      work: { namespace: 'project', workId: projectId, registryId: '00001' },
      domain: 'project-document',
      sourceId: 'project.yaml',
      contentHash: 'main-qualified-bookend',
    },
    horizon: null,
    storyTime: null,
    viewpoint: null,
  },
  target: {
    carrier: 'http',
    connectionId: 'selected-connection',
    modelId: 'selected-image',
    configurationRevision: 'main-config',
    executionIdentity: 'main-execution',
  },
  capabilities: {
    generation: 'configured',
    referenceEdit: 'unverified',
    batch: 'unverified',
    admittedSamples: 1,
    remoteVerification: 'unverified',
  },
};
const sameTarget = (a: MediaUseTarget, b: MediaUseTarget) =>
  a.kind === b.kind && a.subjectId === b.subjectId && a.slot === b.slot;

beforeEach(() => {
  view = null;
  refuseBinding = false;
  const scope = {
    novelId: projectId,
    expectedSourceRevision: '17',
    horizon: null,
    storyTime: null,
    viewpoint: null,
    referenceRoles: [],
  };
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
        context: { ...scope, sourceId: 'project.yaml:meta', returnTarget: { kind: 'image_gen' } },
      },
      {
        kind: 'asset-card',
        label: 'Mira',
        cardType: 'character',
        context: {
          ...scope,
          sourceId: 'asset-card:canonical-character-27',
          returnTarget: { kind: 'asset-card', cardId: 'canonical-character-27' },
        },
      },
      {
        kind: 'scene',
        label: 'Rain station',
        context: {
          ...scope,
          sourceId: 'scene-graph:canonical-scene-42',
          returnTarget: { kind: 'scene', sceneId: 'canonical-scene-42' },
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
      {
        label: 'Mira',
        sourceId: 'asset-card:canonical-character-27',
        sourceRevision: '17',
        target: { kind: 'character-avatar', subjectId: 'canonical-character-27', slot: 'avatar' },
      },
      {
        label: 'Rain station',
        sourceId: 'scene-graph:canonical-scene-42',
        sourceRevision: '17',
        target: {
          kind: 'scene-illustration',
          subjectId: 'canonical-scene-42',
          slot: 'illustration',
        },
      },
    ],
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
    let data: unknown = null;
    if (input.action === 'open') {
      if (input.context && input.context.expectedSourceRevision !== String(studio.projectRevision))
        return { ok: false, error: { code: 'conflict', message: 'source revision changed' } };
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
          sourceHash: 'main-subject-snapshot',
          snapshot: '{"id":"canonical-subject"}',
          prepared: true,
          inputsSent: false,
          sourceQualification: 'not-qualified-for-execution',
        };
      }
    }
    if (input.action === 'command' && input.name === 'workbench.commit')
      studio = { ...studio, revision: studio.revision + 1 };
    if (input.action === 'command' && input.name === 'version.list')
      data = {
        versions: [
          {
            id: 'actual-author-version',
            branchId: 'actual-author-branch',
            branchName: 'Author base',
            number: 2,
          },
        ],
        origin: null,
        derived: [],
      };
    if (input.action === 'operation-prepare') data = prepared;
    if (input.action === 'operation') {
      if (input.operation.method === 'start') {
        const original = input.operation.input;
        const candidate = {
          candidateId: 'native-candidate',
          directionId: original.directionId,
          sampleId: 'native-sample',
          operationId: original.operationId,
          projectId,
          sourceRevision: 'main-qualified-source',
          assetId: 'native-media',
          assetVersion: 1,
          contentHash: 'actual-pixel-hash',
          studioVersionId: 'native-version',
          status: 'imported' as const,
          parentCandidateId: null,
          references: [],
          seed: null,
        };
        view = {
          handle: { operationId: original.operationId, conversationId: '301' },
          runId: 'native-run',
          revision: 1,
          source: {
            projectId,
            sourceId: 'project.yaml',
            sourceRevision: 'main-qualified-source',
            qualificationId: 'main-qualification',
            horizon: null,
            storyTime: null,
            viewpoint: null,
          },
          target: original.target,
          purpose: original.purpose,
          phase: 'awaiting-selection',
          candidates: [candidate],
          selectedCandidateId: null,
          manualDraftRevision: original.workVersionId,
          maxImages: original.maxImages,
          remainingImages: original.maxImages - 1,
          requestedCount: 1,
          receivedCount: 1,
          importedCount: 1,
          attempts: [{ taskId: 'native-task', attemptId: 'native-attempt', state: 'received' }],
          usage: 'unknown',
        };
        studio.media = [
          {
            assetId: candidate.assetId,
            version: 1,
            novelId: projectId,
            registryId: '00001',
            relativePath: 'assets/native.png',
            sha256: candidate.contentHash,
            mimeType: 'image/png',
            width: 1,
            height: 1,
            provenance: {
              kind: 'import',
              sourceName: 'native.png',
              receivedAt: '2026-11-03T00:00:00.000Z',
              upstreamVersionId: candidate.studioVersionId,
            },
            stage: 'indexed',
            error: null,
          },
        ];
      }
      if (input.operation.method === 'select' && view)
        view = {
          ...view,
          revision: view.revision + 1,
          phase: 'selected',
          selectedCandidateId: input.operation.input.candidateId,
        };
      data = view;
    }
    if (input.action === 'bind') {
      if (
        refuseBinding ||
        input.expectedRevision !== studio.revision ||
        input.expectedProjectRevision !== studio.projectRevision ||
        !studio.usageTargets?.some((entry) => sameTarget(entry.target, input.target))
      ) {
        return {
          ok: false,
          error: { code: 'conflict', message: 'Current image use changed' },
          recovery: structuredClone(studio),
        };
      }
      studio = {
        ...studio,
        revision: studio.revision + 1,
        uses: [
          ...studio.uses.filter((use) => !sameTarget(use.target, input.target)),
          { assetId: input.assetId, target: input.target, revision: 1 },
        ],
      };
      if (input.target.kind === 'project-cover')
        studio = {
          ...studio,
          projectRevision: studio.projectRevision! + 1,
          projectCover: 'assets/native.png',
        };
    }
    return { ok: true, data: structuredClone(data), view: structuredClone(studio) };
  });
  window.closureDesktop = { imageStudio: { request } } as unknown as typeof window.closureDesktop;
});

afterEach(async () => {
  cleanup();
  await new Promise((resolve) => setTimeout(resolve, 0));
  discardCloseSaveParticipants();
});

async function generate(sourceId?: string) {
  const ui = render(<ImageStudioEditor />);
  fireEvent.click(await screen.findByTestId('vs-cabin-tab-params'));
  fireEvent.click(await screen.findByTestId('vs-open-managed-ops-drawer'));
  await screen.findByRole('button', { name: t('imageStudio.operation.prepare') });
  expect(ui.container.querySelectorAll('iframe')).toHaveLength(0);
  if (sourceId) {
    fireEvent.change(screen.getByLabelText(t('imageStudio.operation.sourceContext')), {
      target: { value: sourceId },
    });
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.openSource') }));
    await waitFor(() =>
      expect(request.mock.calls.filter(([input]) => input.action === 'open')).toHaveLength(2),
    );
    await screen.findByRole('button', { name: t('imageStudio.operation.prepare') });
  }
  fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.loadWorks') }));
  await screen.findByRole('option', { name: 'Author base · 2' });
  fireEvent.change(screen.getByLabelText(t('imageStudio.operation.workVersion')), {
    target: { value: 'actual-author-version' },
  });
  fireEvent.change(screen.getByLabelText(t('imageStudio.operation.target')), {
    target: { value: JSON.stringify({ keyId: 'selected-connection', modelId: 'selected-image' }) },
  });
  fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.prepare') }));
  await screen.findByText(t('imageStudio.operation.configuredUnverified'));
  fireEvent.change(screen.getByRole('spinbutton', { name: t('imageStudio.operation.maxImages') }), {
    target: { value: '1' },
  });
  fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.generate') }));
  await screen.findByRole('button', { name: t('imageStudio.operation.select') });
  fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.select') }));
  await screen.findByRole('button', { name: t('imageStudio.operation.selected') });
  return ui;
}

function choose(target: MediaUseTarget) {
  fireEvent.change(screen.getByLabelText(t('imageStudio.operation.usageTarget')), {
    target: { value: JSON.stringify(target) },
  });
}
const binds = () =>
  request.mock.calls.map(([input]) => input).filter((input) => input.action === 'bind') as Extract<
    ImageStudioRequest,
    { action: 'bind' }
  >[];

describe('actual current-source image uses boundary', () => {
  it('opens the canonical character source and explicitly binds the returned avatar target after generation and selection', async () => {
    const target = structuredClone(studio.usageTargets![1].target);
    await generate('asset-card:canonical-character-27');
    expect(binds()).toHaveLength(0);
    expect(screen.getByRole('option', { name: 'Mira · Character avatar' })).toBeInTheDocument();
    choose(target);
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.useTarget') }));
    await screen.findByRole('button', { name: t('imageStudio.operation.targetUsed') });
    expect(binds()).toHaveLength(1);
    expect(binds()[0]).toMatchObject({
      assetId: 'native-media',
      target,
      expectedProjectRevision: 17,
    });
    expect(binds()[0].expectedRevision).toBe(studio.revision - 1);
    expect(
      screen.getByRole('button', { name: t('imageStudio.operation.targetUsed') }),
    ).toBeDisabled();
    expect(screen.getByRole('button', { name: t('imageStudio.operation.refine') })).toBeDisabled();
  });

  it('opens the exact script scene context and binds its returned illustration slot without fabricating H T or POV', async () => {
    useAppStore.setState({
      currentProject: {
        projectId,
        path: 'C:/Private-Fixture/Novel',
        name: 'Script',
        type: 'script',
      },
    });
    studio.sourceEntries![2].context.sourceId = 'script-scene:canonical-scene-42';
    studio.usageTargets![2].sourceId = 'script-scene:canonical-scene-42';
    const context = structuredClone(studio.sourceEntries![2].context);
    const target = structuredClone(studio.usageTargets![2].target);
    await generate(context.sourceId);
    expect(
      request.mock.calls
        .map(([input]) => input)
        .find((input) => input.action === 'open' && input.context),
    ).toMatchObject({ context });
    expect(context).toMatchObject({
      horizon: null,
      storyTime: null,
      viewpoint: null,
      returnTarget: { kind: 'scene', sceneId: 'canonical-scene-42' },
    });
    expect(screen.getByRole('option', { name: 'Rain station · Scene' })).toBeInTheDocument();
    choose(target);
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.useTarget') }));
    await screen.findByRole('button', { name: t('imageStudio.operation.targetUsed') });
    expect(binds()[0].target).toEqual(target);
    expect(studio.uses).toEqual([{ assetId: 'native-media', target, revision: 1 }]);
  });

  it('surfaces a refused stale use then requires an explicit choice from refreshed current targets', async () => {
    const stale = structuredClone(studio.usageTargets![1].target);
    const current = structuredClone(studio.usageTargets![2].target);
    const ui = await generate('scene-graph:canonical-scene-42');
    choose(stale);
    refuseBinding = true;
    studio = {
      ...studio,
      projectRevision: 18,
      usageTargets: studio
        .usageTargets!.filter((entry) => entry.target.kind !== 'character-avatar')
        .map((entry) => ({ ...entry, sourceRevision: '18' })),
    };
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.useTarget') }));
    await within(
      document.querySelector('[data-studio-operation="true"]') as HTMLElement,
    ).findByText('Current image use changed');
    expect(
      screen.queryByRole('button', { name: t('imageStudio.operation.targetUsed') }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: t('imageStudio.operation.useTarget') }),
    ).toBeDisabled();
    expect(studio.uses).toHaveLength(0);
    refuseBinding = false;
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.refresh') }));
    await waitFor(() =>
      expect(
        request.mock.calls.filter(
          ([input]) => input.action === 'operation' && input.operation.method === 'reconcile',
        ),
      ).toHaveLength(1),
    );
    choose(current);
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: t('imageStudio.operation.useTarget') }),
      ).toBeEnabled(),
    );
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.useTarget') }));
    await screen.findByRole('button', { name: t('imageStudio.operation.targetUsed') });
    expect(binds()).toHaveLength(2);
    expect(binds()[1]).toMatchObject({ target: current, expectedProjectRevision: 18 });
    expect(
      request.mock.calls.filter(
        ([input]) => input.action === 'operation' && input.operation.method === 'start',
      ),
    ).toHaveLength(1);
  });

  it('keeps use controls unavailable without Main targets and preserves explicit cover use after a current read', async () => {
    const cover = structuredClone(studio.usageTargets![0]);
    delete studio.usageTargets;
    await generate();
    expect(screen.getByText(t('imageStudio.operation.usesUnavailable'))).toBeVisible();
    expect(screen.getByRole('button', { name: t('imageStudio.useCover') })).toBeDisabled();
    expect(screen.getByLabelText(t('imageStudio.operation.usageTarget'))).toBeDisabled();
    expect(
      screen.queryByRole('option', { name: 'Mira · Character avatar' }),
    ).not.toBeInTheDocument();
    studio.usageTargets = [cover];
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.refresh') }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: t('imageStudio.useCover') })).toBeEnabled(),
    );
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.useCover') }));
    await screen.findByRole('button', { name: t('imageStudio.used') });
    expect(binds()[0].target).toEqual(cover.target);
  });
});
