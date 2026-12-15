/** Actual Editor/save/operation controls (native zero-iframe React 19 workbench). Only Main wire results are fixtures. */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ImageStudioRequest,
  ImageStudioView,
  StudioWireResult,
} from '@closure/shared-contracts/contracts/image-studio';
import type {
  ImageOperationPreparation,
  ImageOperationRefine,
  ImageOperationView,
  ImageOperationStart,
} from '@closure/shared-contracts/contracts/image-operation';
import type { CommandSession } from '@closure/novelai-core/commands';
import { createWorkbenchTab } from '@closure/novelai-core/workbenchSession';
import { syncProjectPromptMetadata } from '@closure/novelai-core/promptStructure';
import { ImageStudioEditor } from '../src/features/editor/visualAssets/studio/ImageStudioEditor';
import { useAppStore } from '../src/shared/store/appStore';
import { translate } from '../src/shared/i18n/useI18n';
import { discardCloseSaveParticipants } from '../src/shared/hooks/closeSaveParticipants';

const projectId = '60000000-0000-4000-8000-000000000001';
const t = (key: string) => translate('en-US', key);
let studio: ImageStudioView;
let view: ImageOperationView | null;
let preparation: ImageOperationPreparation;
let ambiguous: boolean;
let refuseCommand: string | null;
let refuseBinding: boolean;
let unknownRequest: 'start' | 'plan' | null;
let pendingOriginal: ImageOperationStart | null;
let pendingView: ImageOperationView | null;
let known: Map<string, ImageOperationView>;
let acceptedRefineId: string | null;

let request: ReturnType<typeof vi.fn<(input: ImageStudioRequest) => Promise<StudioWireResult>>>;
let saved: {
  id: string;
  branchId: string;
  branchName: string;
  number: number;
  project: CommandSession['tabs'][number]['project'];
}[];
const session = () => studio.workbench as CommandSession;
const tab = () => session().tabs[0];
const media = (assetId: string, width = 1024, height = 1024): ImageStudioView['media'][number] => ({
  assetId,
  version: 2,
  novelId: projectId,
  registryId: '00001',
  relativePath: `assets/studio/${assetId}.png`,
  sha256: (assetId === 'mask' ? 'b' : 'a').repeat(64),
  mimeType: 'image/png',
  width,
  height,
  provenance: {
    kind: 'import',
    sourceName: `${assetId}.png`,
    receivedAt: '2026-11-03T00:00:00.000Z',
    upstreamVersionId: null,
  },
  stage: 'indexed',
  error: null,
});

beforeEach(() => {
  ambiguous = false;
  view = null;
  refuseCommand = null;
  refuseBinding = false;
  unknownRequest = null;
  pendingOriginal = null;
  pendingView = null;
  known = new Map();
  acceptedRefineId = null;
  const project = syncProjectPromptMetadata({
    id: 'author-project',
    name: 'Author work',
    image_path: '',
    thumbnail_path: '',
    tags: [],
    metadata: { width: 1024, height: 1024 },
    blank: true,
    created_at: '2026-11-03',
    updated_at: '2026-11-03',
  });
  const authorTab: CommandSession['tabs'][number] = createWorkbenchTab(project, {
    source: { type: 'file', id: 'author-work' },
  });
  authorTab.id = 'author-tab';
  authorTab.revision = 0;
  authorTab.project!.params = {
    model: 'nai-diffusion-4-5-full',
    effort: null,
    steps: 23,
    scale: 5,
    rescale: 0,
    sampler: 'k_euler_ancestral',
    noise: 'karras',
    quality: 'Standard',
    uc: 'Heavy',
    aiPositions: true,
    positions: {},
  };
  studio = {
    binding: { closureProjectId: projectId, hostSessionId: 'main-owner', documentId: 'pending' },
    revision: 1,
    projectRevision: 17,
    workbench: { version: 2, activeTabId: authorTab.id, tabs: [authorTab] },
    media: [media('reference')],
    uses: [],
    operations: { entries: [], hasMore: false },
  };
  saved = [
    {
      id: 'saved-author-version',
      branchId: 'author-branch',
      branchName: 'Author',
      number: 1,
      project: structuredClone(tab().project),
    },
  ];
  preparation = {
    source: {
      ref: {
        work: { namespace: 'project', workId: projectId, registryId: '00001' },
        domain: 'project-document',
        sourceId: 'project.yaml',
        contentHash: 'main-source-bookend',
      },
      horizon: null,
      storyTime: null,
      viewpoint: null,
    },
    target: {
      carrier: 'http',
      connectionId: 'selected-connection',
      modelId: 'nai-diffusion-4-5-full',
      configurationRevision: 'main-config',
      executionIdentity: 'main-execution',
    },
    capabilities: {
      generation: 'configured',
      referenceEdit: 'configured',
      batch: 'configured',
      admittedSamples: 3,
      remoteVerification: 'unverified',
      managedReferences: { base: true, vibe: true, precise: true, inpaint: true },
    },
  };
  useAppStore.setState({
    currentProject: { projectId, path: 'C:/Private-Fixture/Novel', name: 'Novel', type: 'novel' },
    resolvedLocale: 'en-US',
    modelConfig: {
      keys: [
        {
          id: 'selected-connection',
          name: 'Chosen',
          protocol: 'openai-compatible',
          baseUrl: 'https://fixture.invalid',
          apiKey: '',
          models: [
            {
              id: 'nai-diffusion-4-5-full',
              alias: 'Image',
              capability: 'image',
              enabled: true,
              imageApi: 'novelai',
            },
          ],
        },
      ],
    },
    openSettingsSection: vi.fn(),
  });
  request = vi.fn(async (input: ImageStudioRequest): Promise<StudioWireResult> => {
    let data: unknown = null;
    if (input.action === 'open')
      studio = {
        ...studio,
        binding: {
          ...studio.binding,
          documentId: input.documentId,
          hostSessionId: input.documentId,
        },
      };
    if (input.action === 'command') {
      if (input.name === refuseCommand)
        return {
          ok: false,
          error: { code: 'conflict', message: `Refused ${input.name}` },
          recovery: structuredClone(studio),
        };

      const command = input.input as {
        base?: CommandSession;
        next?: CommandSession;
        tabId?: string;
        expectedRevision?: number;
        imageId?: string;
        id?: string;
      };
      if (input.name === 'workbench.commit') {
        if (JSON.stringify(command.base) !== JSON.stringify(studio.workbench))
          return {
            ok: false,
            error: { code: 'conflict', message: 'Upstream edit base changed' },
            recovery: structuredClone(studio),
          };
        studio = {
          ...studio,
          workbench: structuredClone(command.next),
          revision: studio.revision + 1,
        };
        tab().revision = (tab().revision ?? 0) + 1;
      }
      if (input.name.startsWith('reference.') || input.name === 'work.save') {
        if (command.tabId !== tab().id || command.expectedRevision !== tab().revision)
          return {
            ok: false,
            error: { code: 'conflict', message: 'Upstream tab changed' },
            recovery: structuredClone(studio),
          };
        if (
          (input.name === 'reference.add-vibe' || input.name === 'reference.add-precise') &&
          !['nai-diffusion-4-5-full', 'nai-diffusion-4-5-curated'].includes(
            tab().project!.params!.model,
          )
        )
          return {
            ok: false,
            error: { code: 'unavailable', message: 'Select a reference-capable draft model first' },
            recovery: structuredClone(studio),
          };
        const refs = (tab().project!.references ??= { vibes: [], precise: [] });
        if (input.name === 'reference.add-vibe')
          refs.vibes.push({
            id: 'main-vibe-id',
            name: 'reference.png',
            thumbnail: studio.media[0].relativePath,
            file: null,
            strength: 1,
            information: null,
            encode: 'new',
          });
        if (input.name === 'reference.add-precise')
          refs.precise.push({
            id: 'main-precise-id',
            name: 'reference.png',
            thumbnail: studio.media[0].relativePath,
            strength: 1,
            fidelity: 1,
            type: 'character&style',
          });
        if (input.name === 'reference.remove') {
          refs.precise = refs.precise.filter((ref) => ref.id !== command.id);
          refs.vibes = refs.vibes.filter((ref) => ref.id !== command.id);
        }
        if (input.name === 'work.save')
          saved.push({
            id: `saved-${saved.length + 1}`,
            branchId: 'author-branch',
            branchName: 'Author',
            number: saved.length + 1,
            project: structuredClone(tab().project),
          });
        else tab().revision = (tab().revision ?? 0) + 1;
        studio = { ...studio, revision: studio.revision + 1 };
      }
      if (input.name === 'version.list') data = { versions: saved, origin: null, derived: [] };
    }
    if (input.action === 'import') {
      studio = {
        ...studio,
        revision: studio.revision + 1,
        media: [...studio.media, media(input.sourceName.replace('.png', ''), 512, 512)],
      };
    }
    if (input.action === 'bind') {
      if (
        refuseBinding ||
        input.expectedRevision !== studio.revision ||
        input.expectedProjectRevision !== studio.projectRevision ||
        !studio.usageTargets?.some(
          (entry) =>
            entry.target.kind === input.target.kind &&
            entry.target.subjectId === input.target.subjectId &&
            entry.target.slot === input.target.slot,
        )
      ) {
        return {
          ok: false,
          error: { code: 'conflict', message: 'Manual use conflict' },
          recovery: structuredClone(studio),
        };
      }
      studio = {
        ...studio,
        revision: studio.revision + 1,
        uses: [
          ...studio.uses.filter(
            (use) =>
              use.target.kind !== input.target.kind ||
              use.target.subjectId !== input.target.subjectId ||
              use.target.slot !== input.target.slot,
          ),
          { assetId: input.assetId, target: input.target, revision: 1 },
        ],
      };
    }
    if (input.action === 'operation-prepare') data = preparation;
    if (input.action === 'operation-plan') {
      pendingOriginal = {
        operationId: input.plan.planningId,
        workVersionId: input.plan.baseWorkVersionId,
        directionId: 'native-plan-direction',
        source: preparation.source,
        target: preparation.target,
        samples: input.plan.variantsPerDirection,
        maxImages: input.plan.maxImages,
        purpose: input.plan.purpose,
      };
      pendingView = {
        ...structuredClone(view!),
        handle: { operationId: input.plan.planningId, conversationId: '302' },
        revision: 1,
        selectedCandidateId: null,
        candidates: [],
        phase: 'planning',
        planningStatus: { state: 'planning' },
        acceptedActionIds: [input.plan.planningId],
      };
      if (unknownRequest === 'plan')
        return {
          ok: false,
          error: { code: 'response_failed', message: 'Plan response unconfirmed' },
          recovery: structuredClone(studio),
        };
    }
    if (input.action === 'operation') {
      const action = input.operation;
      if (action.method === 'start') {
        const original = action.input;
        if (known.has(original.operationId)) {
          view = structuredClone(known.get(original.operationId)!);
          return { ok: true, data: structuredClone(view), view: structuredClone(studio) };
        }
        if (unknownRequest === 'start') {
          pendingOriginal = structuredClone(original);
          pendingView = {
            ...structuredClone(view!),
            handle: { operationId: original.operationId, conversationId: '302' },
            revision: 1,
            selectedCandidateId: null,
            candidates: [],
            phase: 'awaiting-selection',
            acceptedActionIds: [original.operationId],
          };
          return {
            ok: false,
            error: { code: 'response_failed', message: 'Start response unconfirmed' },
            recovery: structuredClone(studio),
          };
        }
        view = {
          handle: { operationId: original.operationId, conversationId: '301' },
          runId: 'native-run',
          revision: 1,
          source: {
            projectId,
            sourceId: 'project.yaml',
            sourceRevision: 'main-source',
            qualificationId: 'main-qualification',
            horizon: null,
            storyTime: null,
            viewpoint: null,
          },
          target: original.target,
          purpose: original.purpose,
          phase: 'awaiting-selection',
          acceptedActionIds: [original.operationId],
          selectedCandidateId: null,
          candidates: [
            {
              candidateId: 'native-parent',
              directionId: original.directionId,
              sampleId: 'sample1',
              operationId: original.operationId,
              projectId,
              sourceRevision: 'main-source',
              assetId: 'parent',
              assetVersion: 2,
              contentHash: 'a'.repeat(64),
              studioVersionId: 'native-saved',
              status: 'imported',
              parentCandidateId: null,
              references: [],
              seed: null,
            },
          ],
          manualDraftRevision: original.workVersionId,
          maxImages: original.maxImages,
          remainingImages: original.maxImages - 1,
          requestedCount: 1,
          receivedCount: 1,
          importedCount: 1,
          attempts: [{ taskId: 'native-task', attemptId: 'native-attempt', state: 'received' }],
          usage: 'unknown',
        };
        studio.media.push(media('parent'));
        known.set(original.operationId, structuredClone(view));
        studio.operations = {
          entries: [
            ...(studio.operations?.entries ?? []),
            { handle: view.handle, start: original, contextSourceId: null },
          ],
          hasMore: false,
        };
      }
      if (action.method === 'select' && view)
        view = {
          ...view,
          revision: view.revision + 1,
          acceptedActionIds: [...(view.acceptedActionIds ?? []), action.input.actionId],
          phase: 'selected',
          selectedCandidateId: action.input.candidateId,
        };
      if (action.method === 'refine' && view) {
        expect(action.input.expectedRevision).toBe(view.revision);
        expect(action.input.candidateId).toBe(view.selectedCandidateId);
        acceptedRefineId = action.input.actionId;
        if (ambiguous)
          return {
            ok: false,
            error: { code: 'response_failed', message: 'Native encode outcome unknown' },
            recovery: structuredClone(studio),
          };
        const child = {
          ...view.candidates[0],
          candidateId: 'native-child',
          sampleId: 'sample2',
          assetId: 'child',
          studioVersionId: 'native-child-version',
          parentCandidateId: action.input.candidateId,
          ...(action.input.inpaint
            ? {
                rawProviderImage: {
                  assetId: 'raw-crop',
                  assetVersion: 1,
                  contentHash: 'c'.repeat(64),
                },
              }
            : {}),
        };
        studio.media.push(media('child'));
        view = {
          ...view,
          revision: view.revision + 1,
          acceptedActionIds: [...(view.acceptedActionIds ?? []), action.input.actionId],
          phase: 'awaiting-selection',
          selectedCandidateId: null,
          candidates: [...view.candidates, child],
          remainingImages: view.remainingImages - 1,
          requestedCount: 2,
          receivedCount: 2,
          importedCount: 2,
        };
      }
      if (action.method === 'reconcile' && view && ambiguous)
        view = {
          ...view,
          revision: view.revision + 1,
          attempts: [
            {
              taskId: 'native-encode-task',
              attemptId: 'native-encode-attempt',
              state: 'unknown',
              error: 'Native encode outcome unknown',
            },
          ],
        };
      if (view) known.set(view.handle.operationId, structuredClone(view));
      data = view;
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

async function preparedEditor() {
  const ui = render(<ImageStudioEditor />);
  await openManagedOpsDrawer(ui);
  expect(ui.container.querySelectorAll('iframe')).toHaveLength(0);
  await prepare();
  return ui;
}
async function prepare() {
  fireEvent.change(screen.getByLabelText(t('imageStudio.operation.target')), {
    target: {
      value: JSON.stringify({ keyId: 'selected-connection', modelId: preparation.target.modelId }),
    },
  });
  fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.prepare') }));
  await screen.findByText(t('imageStudio.operation.configuredUnverified'));
}
async function loadLatest() {
  fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.loadWorks') }));
  await screen.findByRole('option', { name: `Author · ${saved.length}` });
  fireEvent.change(screen.getByLabelText(t('imageStudio.operation.workVersion')), {
    target: { value: saved.at(-1)!.id },
  });
}
async function generated() {
  const ui = await preparedEditor();
  await loadLatest();
  fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.generate') }));
  await screen.findByRole('button', { name: t('imageStudio.operation.select') });
  fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.select') }));
  await screen.findByRole('button', { name: t('imageStudio.operation.selected') });
  return ui;
}
const refinements = () =>
  request.mock.calls
    .map(([input]) => input)
    .filter((input) => input.action === 'operation' && input.operation.method === 'refine') as {
    action: 'operation';
    operation: { method: 'refine'; input: ImageOperationRefine };
  }[];
const setNumber = (key: string, value: string) =>
  fireEvent.change(screen.getByRole('spinbutton', { name: t(key) }), { target: { value } });

const unconfirmed = () =>
  screen.queryByText((value) => value.startsWith(t('imageStudio.operation.unconfirmed')));
const operationPanel = (_ui: ReturnType<typeof render>) =>
  within(document.querySelector('[data-studio-operation="true"]') as HTMLElement);
async function restoreOriginal(operationId: string) {
  const option = screen.getByRole('option', { name: new RegExp(operationId) }) as HTMLOptionElement;
  fireEvent.change(screen.getByLabelText(t('imageStudio.operation.history')), {
    target: { value: option.value },
  });
  await waitFor(() =>
    expect(screen.getByRole('button', { name: t('imageStudio.operation.restore') })).toBeEnabled(),
  );
  const before = request.mock.calls.length;
  fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.restore') }));
  await waitFor(() =>
    expect(
      request.mock.calls
        .slice(before)
        .some(
          ([input]) =>
            input.action === 'operation' &&
            input.operation.method === 'start' &&
            input.operation.input.operationId === operationId,
        ),
    ).toBe(true),
  );
}
function executionV4() {
  preparation.target.modelId = 'nai-diffusion-4-full';
  preparation.capabilities = {
    ...preparation.capabilities,
    referenceEdit: 'configured',
    managedReferences: { base: false, vibe: true, precise: false, inpaint: true },
  };
  const modelConfig = structuredClone(useAppStore.getState().modelConfig);
  modelConfig.keys[0].models[0].id = preparation.target.modelId;
  useAppStore.setState({ modelConfig });
}

describe('managed normal fixes', () => {
  it('normal fix: manual import binds exact returned avatar and scene targets and preserves a real native refusal', async () => {
    studio.usageTargets = [
      {
        label: 'Mira',
        sourceId: 'asset-card:canonical-mira',
        sourceRevision: '17',
        target: { kind: 'character-avatar', subjectId: 'canonical-mira', slot: 'avatar' },
      },
      {
        label: 'Station',
        sourceId: 'scene-graph:canonical-station',
        sourceRevision: '17',
        target: {
          kind: 'scene-illustration',
          subjectId: 'canonical-station',
          slot: 'illustration',
        },
      },
    ];
    const avatar = structuredClone(studio.usageTargets[0].target);
    const scene = structuredClone(studio.usageTargets[1].target);
    const ui = await preparedEditor();
    fireEvent.keyDown(window, { key: 'Escape' });
    const file = new File([new Uint8Array([137, 80, 78, 71])], 'avatar.png', { type: 'image/png' });
    Object.defineProperty(file, 'arrayBuffer', {
      value: async () => new Uint8Array([137, 80, 78, 71]).buffer,
    });
    fireEvent.change(ui.container.querySelector('input[type="file"]')!, {
      target: { files: [file] },
    });
    fireEvent.click(await screen.findByTestId('vs-managed-media-toggle'));
    await waitFor(() =>
      expect(ui.container.querySelector('figure[data-studio-media-id="avatar"]')).not.toBeNull(),
    );
    expect(ui.container.querySelectorAll('iframe')).toHaveLength(0);
    const figure = within(
      ui.container.querySelector('figure[data-studio-media-id="avatar"]') as HTMLElement,
    );
    fireEvent.change(figure.getByLabelText(t('imageStudio.operation.usageTarget')), {
      target: { value: JSON.stringify(avatar) },
    });
    fireEvent.click(figure.getByRole('button', { name: t('imageStudio.operation.useTarget') }));
    await figure.findByRole('button', { name: t('imageStudio.operation.targetUsed') });
    expect(
      figure.getByRole('button', { name: t('imageStudio.operation.targetUsed') }),
    ).toBeDisabled();
    fireEvent.change(figure.getByLabelText(t('imageStudio.operation.usageTarget')), {
      target: { value: JSON.stringify(scene) },
    });
    refuseBinding = true;
    fireEvent.click(figure.getByRole('button', { name: t('imageStudio.operation.useTarget') }));
    await screen.findByText('Manual use conflict');
    expect(studio.uses).toEqual([{ assetId: 'avatar', target: avatar, revision: 1 }]);
    refuseBinding = false;
    fireEvent.click(figure.getByRole('button', { name: t('imageStudio.operation.useTarget') }));
    await figure.findByRole('button', { name: t('imageStudio.operation.targetUsed') });
    const bindings = request.mock.calls.flatMap(([input]) =>
      input.action === 'bind' ? [input] : [],
    );
    expect(bindings.map((input) => input.target)).toEqual([avatar, scene, scene]);
    expect(
      bindings.every(
        (input) =>
          input.binding.documentId === studio.binding.documentId &&
          input.expectedProjectRevision === 17,
      ),
    ).toBe(true);
    expect(bindings[2].expectedRevision).toBe(studio.revision - 1);
    expect(studio.uses).toHaveLength(2);
    expect(
      request.mock.calls.some(
        ([input]) => input.action === 'operation' || input.action === 'operation-plan',
      ),
    ).toBe(false);
  });

  it('normal fix: hydrates saved base weights while retaining typing until the actual recipe changes', async () => {
    tab().project!.references = {
      vibes: [],
      precise: [],
      base: {
        id: 'reference',
        name: 'reference.png',
        path: studio.media[0].relativePath,
        thumbnail: studio.media[0].relativePath,
        width: 1024,
        height: 1024,
        strength: 0.41,
        noise: 0.17,
      },
    };
    const ui = await preparedEditor();
    fireEvent.click(screen.getByText(t('imageStudio.managed.references')));
    expect(
      screen.getByRole('spinbutton', { name: t('imageStudio.managed.baseStrength') }),
    ).toHaveValue(0.41);
    expect(
      screen.getByRole('spinbutton', { name: t('imageStudio.managed.baseNoise') }),
    ).toHaveValue(0.17);
    setNumber('imageStudio.managed.baseStrength', '0.62');
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.refresh') }));
    await waitFor(() =>
      expect(request.mock.calls.some(([input]) => input.action === 'read')).toBe(true),
    );
    expect(
      screen.getByRole('spinbutton', { name: t('imageStudio.managed.baseStrength') }),
    ).toHaveValue(0.62);
    tab().versionId = 'current-main-version';
    tab().project!.references!.base!.strength = 0.33;
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.refresh') }));
    await waitFor(() =>
      expect(
        screen.getByRole('spinbutton', { name: t('imageStudio.managed.baseStrength') }),
      ).toHaveValue(0.33),
    );
    fireEvent.change(screen.getByLabelText(t('imageStudio.managed.referenceImage')), {
      target: { value: 'reference' },
    });
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.managed.saveBase') }));
    await waitFor(() => expect(saved).toHaveLength(2));
    expect(ui.container.querySelectorAll('iframe')).toHaveLength(0);
    expect(saved.at(-1)!.project!.references!.base).toMatchObject({ strength: 0.33, noise: 0.17 });
  });

  it('normal fix: preserves a refused reference command without frame reload and resets on a fresh project lifetime', async () => {
    const ui = await preparedEditor();
    refuseCommand = 'reference.add-precise';
    fireEvent.click(screen.getByText(t('imageStudio.managed.references')));
    fireEvent.change(screen.getByLabelText(t('imageStudio.managed.referenceImage')), {
      target: { value: 'reference' },
    });
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.managed.savePrecise') }));
    await screen.findByText('Refused reference.add-precise');
    expect(ui.container.querySelectorAll('iframe')).toHaveLength(0);
    expect(
      request.mock.calls.filter(
        ([input]) => input.action === 'command' && input.name === 'work.save',
      ),
    ).toHaveLength(0);
    await act(async () =>
      useAppStore.setState({
        currentProject: {
          projectId: '60000000-0000-4000-8000-000000000009',
          path: 'C:/Private-Fixture/Other',
          name: 'Other',
          type: 'novel',
        },
      }),
    );
    await waitFor(() =>
      expect(screen.queryByText('Refused reference.add-precise')).not.toBeInTheDocument(),
    );
  });

  it('normal fix: preserves the real work save refusal and changed manual draft without retrying the reference mutation', async () => {
    const ui = await preparedEditor();
    refuseCommand = 'work.save';
    fireEvent.click(screen.getByText(t('imageStudio.managed.references')));
    fireEvent.change(screen.getByLabelText(t('imageStudio.managed.referenceImage')), {
      target: { value: 'reference' },
    });
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.managed.savePrecise') }));
    await screen.findByText('Refused work.save');
    expect(ui.container.querySelectorAll('iframe')).toHaveLength(0);
    expect(tab().project!.references!.precise).toHaveLength(1);
    expect(saved).toHaveLength(1);
    expect(
      request.mock.calls.filter(
        ([input]) => input.action === 'command' && input.name === 'reference.add-precise',
      ),
    ).toHaveLength(1);
    expect(
      request.mock.calls.filter(
        ([input]) => input.action === 'command' && input.name === 'work.save',
      ),
    ).toHaveLength(1);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getByRole('button', { name: t('imageStudio.save') })).toBeEnabled();
  });

  it('normal fix: gates Vibe saving by both the execution target and current draft without disabling supported saved Vibe generation', async () => {
    executionV4();
    tab().project!.params!.model = 'nai-diffusion-4-full';
    saved[0].project!.references = {
      vibes: [
        {
          id: 'saved-vibe',
          name: 'Saved Vibe',
          thumbnail: studio.media[0].relativePath,
          file: null,
          strength: 0.6,
          information: 1,
          encode: 'new',
        },
      ],
      precise: [],
    };
    await preparedEditor();
    fireEvent.click(screen.getByText(t('imageStudio.managed.references')));
    fireEvent.change(screen.getByLabelText(t('imageStudio.managed.referenceImage')), {
      target: { value: 'reference' },
    });
    expect(screen.getByRole('button', { name: t('imageStudio.managed.saveVibe') })).toBeDisabled();
    expect(screen.getByText(t('imageStudio.managed.draftReferenceRestriction'))).toBeVisible();
    await loadLatest();
    expect(screen.getByRole('button', { name: t('imageStudio.operation.generate') })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.generate') }));
    await screen.findByRole('button', { name: t('imageStudio.operation.select') });
    expect(
      request.mock.calls.some(
        ([input]) => input.action === 'command' && input.name === 'reference.add-vibe',
      ),
    ).toBe(false);
    expect(saved[0].project!.references!.vibes).toHaveLength(1);
  });

  it('normal fix: enables V4 inpaint independently and accepts custom dimensions only on the real 64 pixel grid', async () => {
    executionV4();
    studio.media.push(media('mask', 512, 512));
    await generated();
    expect(screen.getByLabelText(t('imageStudio.managed.editMode'))).toHaveValue('inpaint');
    expect(
      screen.getByRole('option', { name: t('imageStudio.managed.wholeImage') }),
    ).toBeDisabled();
    fireEvent.change(screen.getByLabelText(t('imageStudio.operation.change')), {
      target: { value: 'Repair sleeve only' },
    });
    setNumber('imageStudio.managed.rect.width', '512');
    setNumber('imageStudio.managed.rect.height', '512');
    fireEvent.change(screen.getByLabelText(t('imageStudio.managed.mask')), {
      target: { value: 'mask' },
    });
    fireEvent.click(screen.getByRole('checkbox', { name: t('imageStudio.managed.customSize') }));
    expect(
      screen.getByRole('spinbutton', { name: t('imageStudio.managed.size.width') }),
    ).toHaveAttribute('min', '64');
    expect(
      screen.getByRole('spinbutton', { name: t('imageStudio.managed.size.width') }),
    ).toHaveAttribute('step', '64');
    setNumber('imageStudio.managed.size.width', '1');
    expect(screen.getByRole('button', { name: t('imageStudio.operation.refine') })).toBeDisabled();
    setNumber('imageStudio.managed.size.width', '96');
    expect(screen.getByRole('button', { name: t('imageStudio.operation.refine') })).toBeDisabled();
    setNumber('imageStudio.managed.size.width', '832');
    setNumber('imageStudio.managed.size.height', '1216');
    expect(screen.getByRole('button', { name: t('imageStudio.operation.refine') })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.refine') }));
    await waitFor(() => expect(refinements()).toHaveLength(1));
    expect(refinements()[0].operation.input.inpaint!.size).toEqual({ width: 832, height: 1216 });
  });

  it('normal fix: an older refresh or restore cannot confirm a new unknown start and only its native original can', async () => {
    const ui = await generated();
    const older = view!.handle.operationId;
    unknownRequest = 'start';
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.generate') }));
    await operationPanel(ui).findByText('Start response unconfirmed');
    expect(unconfirmed()).toBeVisible();
    const sent = pendingOriginal!;
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.refresh') }));
    await waitFor(() =>
      expect(
        request.mock.calls.some(
          ([input]) => input.action === 'operation' && input.operation.method === 'reconcile',
        ),
      ).toBe(true),
    );
    expect(unconfirmed()).toBeVisible();
    await restoreOriginal(older);
    expect(unconfirmed()).toBeVisible();
    expect(
      screen.getByRole('button', { name: t('imageStudio.operation.generate') }),
    ).toBeDisabled();
    known.set(sent.operationId, structuredClone(pendingView!));
    studio.operations!.entries = [
      ...studio.operations!.entries,
      { handle: pendingView!.handle, start: sent, contextSourceId: null },
    ];
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.refresh') }));
    await screen.findByRole('option', { name: new RegExp(sent.operationId) });
    await restoreOriginal(sent.operationId);
    await waitFor(() => expect(unconfirmed()).not.toBeInTheDocument());
    const generatedIds = request.mock.calls.flatMap(([input]) =>
      input.action === 'operation' && input.operation.method === 'start'
        ? [input.operation.input.operationId]
        : [],
    );
    expect(new Set(generatedIds)).toEqual(new Set([older, sent.operationId]));
  });

  it('normal fix: an older native operation cannot confirm an unknown plan with a different caller planning locator', async () => {
    const ui = await generated();
    const older = view!.handle.operationId;
    unknownRequest = 'plan';
    fireEvent.change(screen.getByLabelText(t('imageStudio.operation.method')), {
      target: { value: 'intent' },
    });
    fireEvent.change(screen.getByLabelText(t('imageStudio.operation.intent')), {
      target: { value: 'Explore station lighting' },
    });
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.planGenerate') }));
    await operationPanel(ui).findByText('Plan response unconfirmed');
    const plan = request.mock.calls
      .map(([input]) => input)
      .find((input) => input.action === 'operation-plan');
    expect(plan?.action === 'operation-plan' && plan.plan.planningId).toBe(
      pendingOriginal!.operationId,
    );
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.refresh') }));
    await restoreOriginal(older);
    expect(unconfirmed()).toBeVisible();
    known.set(pendingOriginal!.operationId, structuredClone(pendingView!));
    studio.operations!.entries = [
      ...studio.operations!.entries,
      { handle: pendingView!.handle, start: pendingOriginal!, contextSourceId: null },
    ];
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.refresh') }));
    await screen.findByRole('option', { name: new RegExp(pendingOriginal!.operationId) });
    await restoreOriginal(pendingOriginal!.operationId);
    await waitFor(() => expect(unconfirmed()).not.toBeInTheDocument());
    expect(request.mock.calls.filter(([input]) => input.action === 'operation-plan')).toHaveLength(
      1,
    );
  });

  it('normal fix: unknown refine needs the exact native accepted action on the same operation and never resends', async () => {
    const ui = await generated();
    ambiguous = true;
    const existingActions = view!.acceptedActionIds!;
    fireEvent.change(screen.getByLabelText(t('imageStudio.operation.change')), {
      target: { value: 'Change station light' },
    });
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.refine') }));
    await operationPanel(ui).findByText('Native encode outcome unknown');
    const handle = structuredClone(view!.handle);
    delete view!.acceptedActionIds;
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.refresh') }));
    await screen.findByText(t('imageStudio.operation.unknown'));
    expect(unconfirmed()).toBeVisible();
    view!.acceptedActionIds = existingActions;
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.refresh') }));
    await waitFor(() =>
      expect(
        request.mock.calls.filter(
          ([input]) => input.action === 'operation' && input.operation.method === 'reconcile',
        ),
      ).toHaveLength(2),
    );
    expect(unconfirmed()).toBeVisible();
    view!.acceptedActionIds = [...existingActions, acceptedRefineId!];
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.refresh') }));
    await waitFor(() => expect(unconfirmed()).not.toBeInTheDocument());
    expect(view!.handle).toEqual(handle);
    expect(refinements()).toHaveLength(1);
    expect(screen.getByRole('button', { name: t('imageStudio.operation.refine') })).toBeDisabled();
    expect(
      screen.getByRole('button', { name: t('imageStudio.operation.generate') }),
    ).toBeDisabled();
  });
});

describe('actual managed operation UI boundary', () => {
  it('saves managed base and precise references through existing CAS and generates only from the returned saved version', async () => {
    const ui = await preparedEditor();
    fireEvent.click(screen.getByText(t('imageStudio.managed.references')));
    fireEvent.change(screen.getByLabelText(t('imageStudio.managed.referenceImage')), {
      target: { value: 'reference' },
    });
    setNumber('imageStudio.managed.baseStrength', '0.55');
    setNumber('imageStudio.managed.baseNoise', '0.1');
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.managed.saveBase') }));
    await waitFor(() => expect(saved).toHaveLength(2));
    expect(saved.at(-1)!.project!.references!.base).toMatchObject({
      id: 'reference',
      path: studio.media[0].relativePath,
      width: 1024,
      height: 1024,
      strength: 0.55,
      noise: 0.1,
    });
    fireEvent.change(screen.getByLabelText(t('imageStudio.managed.referenceImage')), {
      target: { value: 'reference' },
    });
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.managed.savePrecise') }));
    await waitFor(() => expect(saved).toHaveLength(3));
    expect(ui.container.querySelectorAll('iframe')).toHaveLength(0);
    await loadLatest();
    expect(saved.at(-1)!.project!.references!.precise).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.generate') }));
    await screen.findByRole('button', { name: t('imageStudio.operation.select') });
    const start = request.mock.calls
      .map(([input]) => input)
      .find((input) => input.action === 'operation' && input.operation.method === 'start');
    expect(start).toMatchObject({
      operation: {
        input: {
          workVersionId: saved.at(-1)!.id,
          source: preparation.source,
          target: preparation.target,
        },
      },
    });
    expect(JSON.stringify(start)).not.toContain('assets/studio/');
  });

  it('refines the explicit selected parent with saved recipe keep and change while respecting current capability and remaining images', async () => {
    await generated();
    fireEvent.change(screen.getByLabelText(t('imageStudio.operation.keep')), {
      target: { value: 'Blue coat\nSame identity' },
    });
    fireEvent.change(screen.getByLabelText(t('imageStudio.operation.change')), {
      target: { value: 'Soften the station light' },
    });
    expect(screen.getByText(t('imageStudio.managed.configuredRemoteUnknown'))).toBeVisible();
    expect(refinements()).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.refine') }));
    await waitFor(() => expect(refinements()).toHaveLength(1));
    expect(refinements()[0].operation.input).toMatchObject({
      handle: view!.handle,
      candidateId: 'native-parent',
      expectedRevision: 2,
      workVersionId: 'saved-author-version',
      instruction: 'Soften the station light',
      keep: ['Blue coat', 'Same identity'],
      samples: 1,
    });
    expect(refinements()[0].operation.input.inpaint).toBeUndefined();
    await waitFor(() =>
      expect(
        screen.getAllByRole('button', { name: t('imageStudio.operation.select') }),
      ).toHaveLength(2),
    );
    fireEvent.click(screen.getAllByRole('button', { name: t('imageStudio.operation.select') })[1]);
    await screen.findByRole('button', { name: t('imageStudio.operation.selected') });
    fireEvent.change(screen.getByLabelText(t('imageStudio.operation.change')), {
      target: { value: 'One more change' },
    });
    expect(screen.getByRole('button', { name: t('imageStudio.operation.refine') })).toBeDisabled();
    expect(refinements()).toHaveLength(1);
  });

  it('imports a crop-sized managed mask and sends only the closed selected-parent crop strength and size operands', async () => {
    const ui = await preparedEditor();
    fireEvent.keyDown(window, { key: 'Escape' });
    const file = new File([new Uint8Array([137, 80, 78, 71])], 'mask.png', { type: 'image/png' });
    Object.defineProperty(file, 'arrayBuffer', {
      value: async () => new Uint8Array([137, 80, 78, 71]).buffer,
    });
    fireEvent.change(ui.container.querySelector('input[type="file"]')!, {
      target: { files: [file] },
    });
    await waitFor(() =>
      expect(request.mock.calls.filter(([input]) => input.action === 'import')).toHaveLength(1),
    );
    expect(ui.container.querySelectorAll('iframe')).toHaveLength(0);
    await openManagedOpsDrawer(ui);
    await prepare();
    await loadLatest();
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.generate') }));
    await screen.findByRole('button', { name: t('imageStudio.operation.select') });
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.select') }));
    await screen.findByRole('button', { name: t('imageStudio.operation.selected') });
    fireEvent.change(screen.getByLabelText(t('imageStudio.managed.editMode')), {
      target: { value: 'inpaint' },
    });
    fireEvent.change(screen.getByLabelText(t('imageStudio.operation.change')), {
      target: { value: 'Repair the sleeve' },
    });
    expect(screen.getByRole('button', { name: t('imageStudio.operation.refine') })).toBeDisabled();
    setNumber('imageStudio.managed.rect.x', '64');
    setNumber('imageStudio.managed.rect.y', '128');
    setNumber('imageStudio.managed.rect.width', '512');
    setNumber('imageStudio.managed.rect.height', '512');
    expect(
      within(screen.getByLabelText(t('imageStudio.managed.mask'))).queryByRole('option', {
        name: 'reference.png · 1024 × 1024',
      }),
    ).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(t('imageStudio.managed.mask')), {
      target: { value: 'mask' },
    });
    setNumber('imageStudio.managed.inpaintStrength', '0.8');
    fireEvent.click(screen.getByRole('checkbox', { name: t('imageStudio.managed.customSize') }));
    setNumber('imageStudio.managed.size.width', '832');
    setNumber('imageStudio.managed.size.height', '1216');
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.refine') }));
    await waitFor(() => expect(refinements()).toHaveLength(1));
    expect(refinements()[0].operation.input.inpaint).toEqual({
      mask: { assetId: 'mask', assetVersion: 2, contentHash: 'b'.repeat(64) },
      rect: { x: 64, y: 128, width: 512, height: 512 },
      strength: 0.8,
      fullSize: false,
      size: { width: 832, height: 1216 },
    });
    await screen.findByText(t('imageStudio.managed.localDerivative'));
    expect(view!.receivedCount).toBe(2);
    // Strip standalone RFC-4122 UUID string literals so random hex UUIDs containing `b64`
    // (e.g. `b64e3ccf-...`) never false-positive while all field keys and non-UUID values stay guarded.
    const serializedWithoutUuids = JSON.stringify(refinements()[0]).replace(
      /"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"/gi,
      '"<uuid>"',
    );
    expect(serializedWithoutUuids).not.toMatch(
      /relativePath|b64|inpainting|nativeEntry|materials|parent:/,
    );
  });

  it('blocks another action after ambiguous native Vibe encode until reconcile and keeps unverified edit modes closed', async () => {
    const ui = await preparedEditor();
    fireEvent.click(screen.getByText(t('imageStudio.managed.references')));
    fireEvent.change(screen.getByLabelText(t('imageStudio.managed.referenceImage')), {
      target: { value: 'reference' },
    });
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.managed.saveVibe') }));
    await waitFor(() => expect(saved).toHaveLength(2));
    expect(ui.container.querySelectorAll('iframe')).toHaveLength(0);
    await loadLatest();
    expect(saved.at(-1)!.project!.references!.vibes[0]).toMatchObject({
      id: 'main-vibe-id',
      encode: 'new',
    });
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.generate') }));
    await screen.findByRole('button', { name: t('imageStudio.operation.select') });
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.select') }));
    await screen.findByRole('button', { name: t('imageStudio.operation.selected') });
    ambiguous = true;
    fireEvent.change(screen.getByLabelText(t('imageStudio.operation.change')), {
      target: { value: 'Change the light' },
    });
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.refine') }));
    await operationPanel(ui).findByText('Native encode outcome unknown');
    expect(refinements()).toHaveLength(1);
    expect(screen.getByRole('button', { name: t('imageStudio.operation.refine') })).toBeDisabled();
    expect(
      screen.getByRole('button', { name: t('imageStudio.operation.generate') }),
    ).toBeDisabled();
    const originalHandle = structuredClone(view!.handle);
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.refresh') }));
    await screen.findByText(t('imageStudio.operation.unknown'));
    expect(view!.handle).toEqual(originalHandle);
    expect(refinements()).toHaveLength(1);
    preparation.capabilities = {
      ...preparation.capabilities,
      referenceEdit: 'unverified',
      managedReferences: { base: false, vibe: false, precise: false, inpaint: false },
    };
    await prepare();
    expect(screen.getByRole('button', { name: t('imageStudio.operation.refine') })).toBeDisabled();
    expect(screen.getByRole('option', { name: t('imageStudio.managed.inpaint') })).toBeDisabled();
    expect(
      request.mock.calls.filter(
        ([input]) => input.action === 'operation' && input.operation.method === 'start',
      ),
    ).toHaveLength(1);
    expect(
      request.mock.calls.some(
        ([input]) => input.action === 'command' && /encode|generate\./.test(input.name),
      ),
    ).toBe(false);
  });
});
