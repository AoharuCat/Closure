import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import {
  SELECTABLE_VISUAL_GENERATION_MODELS,
  type VisualOperationProposal,
  type VisualPipelineJob,
} from '@closure/shared-contracts';
import type { ImageStudioView } from '@closure/shared-contracts/contracts/image-studio';
import type { ImageOperationView } from '@closure/shared-contracts/contracts/image-operation';
import { StudioOperationPanel } from '../src/features/editor/visualAssets/studio/StudioOperationPanel';
import { ComposerStudioWorkspace } from '../src/features/editor/visualAssets/studio/ComposerStudioWorkspace';
import { BatchQueueWorkspace } from '../src/features/editor/visualAssets/studio/BatchQueueWorkspace';
import { CoverStudioPanel } from '../src/features/editor/visualAssets/studio/CoverStudioPanel';
import {
  BossBlurToggleButton,
  SafeVisualImage,
  resetManualBossBlurActive,
} from '../src/features/editor/visualAssets/studio/SafeVisualImage';
import { useVisualStudioDraftStore } from '../src/features/editor/visualAssets/studio/visualStudioDraftStore';
import { StudioDictionarySettingsPage } from '../src/shared/components/settings/StudioDictionarySettingsPage';
import { visualStudioApi } from '../src/shared/api/visualStudioApi';
import { useAppStore } from '../src/shared/store/appStore';
import { translate } from '../src/shared/i18n/useI18n';
import { SUPPORTED_LOCALES } from '../src/shared/i18n/locales';

const t = (key: string, vars?: Record<string, string | number>) => translate('zh-CN', key, vars);
const PROJECT_ID = 'proj-polish-b2';
const PROJECT_PATH = 'C:/Synthetic-Polish-B2/Novel';
const HANZI_RE = /[\u4e00-\u9fff]/;

function renderFluent(ui: React.ReactElement) {
  return render(<FluentProvider theme={webLightTheme}>{ui}</FluentProvider>);
}

function makeStudioView(): ImageStudioView {
  return {
    binding: { closureProjectId: PROJECT_ID, hostSessionId: 'hs-b2', documentId: 'doc-b2' },
    revision: 1,
    projectRevision: 1,
    context: {
      novelId: PROJECT_ID,
      sourceId: 'project.yaml:meta',
      sourceRevision: '1',
      sourceHash: 'hash-1',
      snapshot: '{}',
      horizon: null,
      storyTime: null,
      viewpoint: null,
      referenceRoles: [],
      returnTarget: { kind: 'image_gen' },
      prepared: true,
      inputsSent: false,
      sourceQualification: 'not-qualified-for-execution',
    },
    sourceEntries: [],
    usageTargets: [],
    operations: {
      entries: [
        {
          handle: { operationId: '60000000-0000-4000-8000-000000000099', conversationId: '101' },
          contextSourceId: 'project.yaml:meta',
          start: {
            operationId: '60000000-0000-4000-8000-000000000099',
            workVersionId: 'ver-1',
            directionId: 'dir-1',
            purpose: 'cover',
            samples: 1,
            maxImages: 4,
            source: {
              ref: {
                work: { namespace: 'project', workId: PROJECT_ID, registryId: '00001' },
                domain: 'project-document',
                sourceId: 'project.yaml',
                contentHash: 'hash-1',
              },
              horizon: null,
              storyTime: null,
              viewpoint: null,
            },
            target: {
              carrier: 'http',
              connectionId: 'conn-1',
              modelId: 'nai-v5',
              configurationRevision: 'rev-1',
              executionIdentity: 'exec-1',
            },
          },
        },
      ],
      hasMore: false,
    },
    workbench: { version: 2, activeTabId: 'tab-1', tabs: [] },
    media: [],
    uses: [],
  };
}

describe('0.5.0 Polish Wave B2 · Visual Studio Visible UI', () => {
  beforeEach(() => {
    delete (window as { closureDesktop?: unknown }).closureDesktop;
    resetManualBossBlurActive();
    useVisualStudioDraftStore.getState().reset();
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: {
        projectId: PROJECT_ID,
        name: '山海遗卷',
        path: PROJECT_PATH,
        type: 'novel',
        coverImage: 'assets/images/old-cover.png',
      },
      recentProjects: [
        {
          projectId: PROJECT_ID,
          name: '山海遗卷',
          path: PROJECT_PATH,
          type: 'novel',
          coverImage: 'assets/images/old-cover.png',
        },
      ],
      visualAssets: [],
      visualProposals: [],
      visualJobs: [],
      visualStylePacks: [],
      visualCompiledResult: null,
      visualSafeBlurShieldEnabled: false,
      visualDictionaryScopePrefs: {
        includeLocalAdultRail: false,
        linkSafeVisualBlurShield: false,
        enabledCommunityPackIds: [],
        enabledCodexSourceIds: [],
      },
      creativeFields: {},
      novelChapters: [],
    } as never);
  });

  afterEach(() => {
    cleanup();
    resetManualBossBlurActive();
    useVisualStudioDraftStore.getState().reset();
    vi.restoreAllMocks();
    delete (window as { closureDesktop?: unknown }).closureDesktop;
  });

  it('1. StudioOperationPanel removes all pacing/cooldown controls and countdowns while preserving stopAnlas, single-dispatch, unknownOutcome, and HTTP 429 errors', async () => {
    const studio = makeStudioView();
    const opHandle = studio.operations!.entries[0]!.handle;
    const restoredView: ImageOperationView = {
      handle: opHandle,
      runId: 'run-429',
      revision: 3,
      source: {
        projectId: PROJECT_ID,
        sourceId: 'project.yaml',
        sourceRevision: '1',
        qualificationId: 'q-1',
        horizon: null,
        storyTime: null,
        viewpoint: null,
      },
      target: studio.operations!.entries[0]!.start.target,
      purpose: 'cover',
      phase: 'interval',
      maxImages: 4,
      remainingImages: 3,
      requestedCount: 1,
      receivedCount: 0,
      importedCount: 0,
      pacing: { phase: 'interval', remainingMs: 45000, until: 45000, reason: 'legacy cooldown' },
      candidates: [],
      selectedCandidateId: null,
      manualDraftRevision: 'ver-1',
      attempts: [
        {
          taskId: 't-429',
          attemptId: 'a-429',
          state: 'failed',
          error: 'HTTP 429 Too Many Requests — please retry later',
        },
        { taskId: 't-unk', attemptId: 'a-unk', state: 'unknown', error: 'upstream socket timeout' },
      ],
      usage: 'unknown',
    };

    const request = vi.fn(async () => ({ ok: true, view: studio, data: restoredView }));
    const clearUnknown = vi.fn(async () => ({ ok: true }));
    (window as { closureDesktop?: unknown }).closureDesktop = {
      imageStudio: { request, clearUnknown },
    };

    const ui = renderFluent(
      <StudioOperationPanel
        projectPath={PROJECT_PATH}
        studio={studio}
        config={{ keys: [] }}
        blocked={false}
        saveDraft={vi.fn(async () => studio)}
        publish={vi.fn()}
        setBusy={vi.fn()}
        pendingSubmission={{ method: 'start', operationId: 'op-pending-1' }}
        setPendingSubmission={vi.fn()}
        openContext={vi.fn(async () => undefined)}
        saveReference={vi.fn(async () => undefined)}
        openManual={vi.fn()}
        manageConnection={vi.fn()}
        stopAnlas={320}
        composerHandoff={{
          requestId: 1,
          compiledPrompt: '1girl, ink wash',
          negativePrompt: 'lowres',
          width: 832,
          height: 1216,
          steps: 28,
          engine: 'novelai_v5_full',
          stopAnlas: 320,
          estimatedAnlas: 0,
          opusFreeEligible: true,
          intentText: 'ink portrait',
        }}
        t={t}
      />,
    );

    // Zero pacing/cooldown controls anywhere
    expect(ui.container.querySelector('[data-studio-pacing="true"]')).toBeNull();
    // stopAnlas protection pill & single-dispatch unconfirmed status preserved
    expect(screen.getByTestId('vs-ops-stop-anlas-pill').textContent).toContain('320 Anlas');
    expect(screen.getByText(t('imageStudio.operation.unconfirmed'))).toBeVisible();

    // Restore operation with legacy pacing & HTTP 429 + unknown attempt
    fireEvent.change(screen.getByLabelText(t('imageStudio.operation.history')), {
      target: { value: JSON.stringify(opHandle) },
    });
    fireEvent.click(screen.getByRole('button', { name: t('imageStudio.operation.restore') }));

    await screen.findByTestId('studio-unknown-recovery-bar');
    // Countdown & legacy cooldown reason are NEVER rendered
    expect(ui.container.textContent).not.toContain('legacy cooldown');
    expect(ui.container.textContent).not.toContain('45');
    expect(ui.container.textContent).not.toContain('imageStudio.operation.phase.interval');
    // HTTP 429 real error & unknown reconciliation bar ARE preserved
    expect(ui.container.textContent).toContain('HTTP 429 Too Many Requests');
    expect(screen.getByTestId('studio-clear-unknown-btn')).toBeEnabled();
  });

  it('2. [11A-d] R18 blur shield defaults to false across store, API fallback, and Settings while preserving Boss Key, Settings switch, and force_blur', async () => {
    // API bridge-unavailable fallback defaults linkSafeVisualBlurShield to false
    const fallbackPrefs = await visualStudioApi.getScopePrefs();
    expect(fallbackPrefs.ok).toBe(true);
    if (fallbackPrefs.ok) {
      expect(fallbackPrefs.data.linkSafeVisualBlurShield).toBe(false);
    }

    // With default visualSafeBlurShieldEnabled = false, adult_only image renders directly
    const safeUi = renderFluent(
      <>
        <BossBlurToggleButton t={t} />
        <SafeVisualImage
          src="closure-media://local/r18-art.png"
          alt="adult art"
          rail="adult_only"
          scopeKey="r18-default"
          t={t}
          testId="b2-r18-img"
        />
        <SafeVisualImage
          src="closure-media://local/forced-blur.png"
          alt="forced blur"
          rail="general"
          blurOverride="force_blur"
          scopeKey="forced-1"
          t={t}
          testId="b2-force-blur-img"
        />
      </>,
    );

    expect(screen.getByTestId('b2-r18-img')).toHaveAttribute('data-safe-visual-shield', 'revealed');
    expect(safeUi.container.querySelector('[data-testid="b2-r18-img"] img')).not.toBeNull();
    // force_blur still masks unconditionally with 0 <img> leak
    expect(screen.getByTestId('b2-force-blur-img')).toHaveAttribute(
      'data-safe-visual-shield',
      'blurred',
    );
    expect(safeUi.container.querySelector('[data-testid="b2-force-blur-img"] img')).toBeNull();

    // Boss Key immediately masks adult_only image with 0 <img> leak
    fireEvent.click(screen.getByTestId('vs-boss-blur-toggle'));
    expect(screen.getByTestId('b2-r18-img')).toHaveAttribute('data-safe-visual-shield', 'blurred');
    expect(safeUi.container.querySelector('[data-testid="b2-r18-img"] img')).toBeNull();
    fireEvent.click(screen.getByTestId('vs-boss-blur-toggle'));
    safeUi.unmount();

    // Settings page: default blur shield is OFF; enabling adult rail does NOT force blur shield ON; manual toggle persists
    const setScopePrefs = vi.fn(async (patch: Record<string, unknown>) => ({
      includeLocalAdultRail: false,
      linkSafeVisualBlurShield: false,
      enabledCommunityPackIds: [],
      enabledCodexSourceIds: [],
      ...patch,
    }));
    (window as { closureDesktop?: unknown }).closureDesktop = {
      visualStudio: {
        dictionaryStats: vi.fn(async () => ({
          builtinDbPath: null,
          builtinConnected: true,
          tagsGeneral: 100,
          recipesGeneral: 10,
          guidesGeneral: 2,
          creditsTotal: 20,
          localProfileConnected: true,
          includeLocalAdultRail: false,
          personalCodexGeneral: 0,
          personalCodexAdultOnly: 0,
          communityDictGeneral: 0,
          communityDictAdultOnly: 0,
        })),
        getScopePrefs: vi.fn(async () => ({
          includeLocalAdultRail: false,
          linkSafeVisualBlurShield: false,
          enabledCommunityPackIds: [],
          enabledCodexSourceIds: [],
        })),
        setScopePrefs,
        listCommunityPacks: vi.fn(async () => []),
        codexListSources: vi.fn(async () => []),
        publishToolsStatus: vi.fn(async () => ({
          tools: [],
          autoMosaicsHook: { bundled: false, enabled: false, executablePath: null, extraArgs: [] },
        })),
        creditsList: vi.fn(async () => []),
      },
    };

    renderFluent(<StudioDictionarySettingsPage t={t} />);
    const adultSw = await screen.findByTestId('visual-settings-adult-rail-switch');
    const blurSw = screen.getByTestId('visual-settings-blur-shield-switch');
    expect(adultSw).not.toBeChecked();
    expect(blurSw).not.toBeChecked();

    fireEvent.click(adultSw);
    await waitFor(() =>
      expect(setScopePrefs).toHaveBeenCalledWith({ includeLocalAdultRail: true }),
    );
    expect(useAppStore.getState().visualSafeBlurShieldEnabled).toBe(false);

    fireEvent.click(blurSw);
    await waitFor(() =>
      expect(setScopePrefs).toHaveBeenCalledWith({ linkSafeVisualBlurShield: true }),
    );
    expect(useAppStore.getState().visualSafeBlurShieldEnabled).toBe(true);
  });

  it('3 & 4. [11A-a & 11A-c] Hides google_gemini_imagen_4 from Composer & Batch selects, preserves gentle pause, and renders legacy imagen4 records read-only without crashing', async () => {
    // Seed legacy draft with google_gemini_imagen_4 -> must sanitize to selectable model
    useVisualStudioDraftStore
      .getState()
      .patchComposerDraft(PROJECT_PATH, { engine: 'google_gemini_imagen_4' });
    useVisualStudioDraftStore
      .getState()
      .patchBatchDraft(PROJECT_PATH, { batchEngine: 'google_gemini_imagen_4' });

    const composeUi = renderFluent(
      <ComposerStudioWorkspace
        projectId={PROJECT_ID}
        projectPath={PROJECT_PATH}
        previewBeforeSrc={null}
        previewAfterSrc={null}
        onNavigateToEvolution={vi.fn()}
        t={t}
      />,
    );

    fireEvent.click(screen.getByTestId('vs-cabin-tab-params'));
    const composeSelect = screen.getByTestId('vs-compose-engine-select') as HTMLSelectElement;
    const composeOptionValues = Array.from(composeSelect.options).map((o) => o.value);
    expect(composeOptionValues).toEqual([...SELECTABLE_VISUAL_GENERATION_MODELS]);
    expect(composeOptionValues).not.toContain('google_gemini_imagen_4');
    expect(composeSelect.value).toBe('novelai_v5_full');
    composeUi.unmount();

    const controlVisualJob = vi.fn(async () => null);
    const legacyProposal: VisualOperationProposal = {
      proposalId: 'prop-legacy-imagen4',
      projectId: PROJECT_ID,
      operationKind: 'generate',
      engine: 'google_gemini_imagen_4',
      opStatus: 'awaiting_author_approval',
      authorActionId: null,
      sourceOrigin: 'author_ui',
      title: '历史 Imagen 4 草案',
      targetSubjectKind: 'project',
      targetSubjectId: PROJECT_ID,
      targetSlot: 'cover',
      sampleCount: 1,
      maxImages: 1,
      estimatedAnlas: 0,
      stopAnlas: 100,
      opusFreeEligible: false,
      width: 832,
      height: 1216,
      createdAt: '2026-11-20T00:00:00.000Z',
      updatedAt: '2026-11-20T00:00:00.000Z',
    };
    const runningJob: VisualPipelineJob = {
      jobId: 'job-running-gentle',
      proposalId: 'prop-1',
      projectId: PROJECT_ID,
      authorActionId: 'act-1',
      operationKind: 'batch_matrix',
      engine: 'novelai_v5_full',
      opStatus: 'running',
      totalItems: 3,
      completedItems: 1,
      failedItems: 0,
      unknownItems: 0,
      maxImages: 3,
      estimatedAnlas: 0,
      spentAnlas: 0,
      stopAnlas: 100,
      lastObservedAnlas: 500,
      createdAssetIds: [],
      checkpointCursor: 1,
      createdAt: '2026-11-20T00:00:00.000Z',
      updatedAt: '2026-11-20T00:01:00.000Z',
    };
    const legacyCompletedJob: VisualPipelineJob = {
      ...runningJob,
      jobId: 'job-legacy-imagen4',
      engine: 'google_gemini_imagen_4',
      opStatus: 'completed',
      completedItems: 3,
    };

    useAppStore.setState({
      visualProposals: [legacyProposal],
      visualJobs: [runningJob, legacyCompletedJob],
      controlVisualJob,
    } as never);

    renderFluent(<BatchQueueWorkspace projectId={PROJECT_ID} projectPath={PROJECT_PATH} t={t} />);
    const batchSelect = screen.getByTestId('vs-batch-engine-select') as HTMLSelectElement;
    const batchOptionValues = Array.from(batchSelect.options).map((o) => o.value);
    expect(batchOptionValues).toEqual([...SELECTABLE_VISUAL_GENERATION_MODELS]);
    expect(batchOptionValues).not.toContain('google_gemini_imagen_4');
    expect(batchSelect.value).toBe('novelai_v5_full');

    // Switch to Queue tab -> legacy imagen4 proposal renders read-only badge (no crash), gentle pause button is preserved
    fireEvent.click(
      screen.getByRole('tab', { name: new RegExp(t('imageStudio.workbench.batch.tabQueue')) }),
    );
    expect(screen.getByTestId('vs-legacy-engine-badge-prop-legacy-imagen4')).toBeVisible();
    expect(screen.queryByTestId('vs-approve-proposal-prop-legacy-imagen4')).toBeNull();
    expect(screen.getByText(/job-legacy-imagen4/)).toBeVisible();

    const pauseBtn = screen.getByTestId('vs-pause-job-job-running-gentle');
    expect(pauseBtn).toBeVisible();
    fireEvent.click(pauseBtn);
    await waitFor(() =>
      expect(controlVisualJob).toHaveBeenCalledWith({
        action: 'pause',
        jobId: 'job-running-gentle',
      }),
    );
  });

  it('5. [11A-b] CoverStudioPanel defaults setAsProjectCover=true, disables on 00000 sandbox, syncs currentProject.coverImage, and renders nai_v5_native_text dualOutputs with previews', async () => {
    const coverRenderComposite = vi.fn(async (input: Record<string, unknown>) => ({
      ok: true,
      titleText: '山海遗卷',
      authorText: '作者',
      subtitleText: '卷一',
      backgroundAssetId: null,
      outputPath: `${PROJECT_PATH}/assets/images/covers/cover-titled.png`,
      relativePath: 'assets/images/covers/cover-titled.png',
      assetId: 'asset-titled-1',
      coverImageRelPath: input.setAsProjectCover
        ? 'assets/images/covers/cover-titled.png'
        : undefined,
      projectCoverUpdated: input.setAsProjectCover === true,
      width: 832,
      height: 1216,
      renderedAt: '2026-11-26T00:00:00.000Z',
      ...(input.titleRenderMode === 'nai_v5_native_text'
        ? {
            dualOutputs: {
              cleanBase: {
                outputPath: `${PROJECT_PATH}/assets/images/covers/cover-clean-base.png`,
                relativePath: 'assets/images/covers/cover-clean-base.png',
                assetId: 'asset-clean-1',
                byteLength: 4096,
              },
              titled: {
                outputPath: `${PROJECT_PATH}/assets/images/covers/cover-titled.png`,
                relativePath: 'assets/images/covers/cover-titled.png',
                assetId: 'asset-titled-1',
                byteLength: 4200,
              },
            },
          }
        : {}),
    }));
    const assetsList = vi.fn(async () => ({ assets: [] }));
    (window as { closureDesktop?: unknown }).closureDesktop = {
      visualStudio: { coverRenderComposite, assetsList },
    };

    const ui = renderFluent(<CoverStudioPanel projectId={PROJECT_ID} t={t} />);
    const coverCheckbox = screen.getByTestId('vs-cover-set-project-cover-checkbox');
    expect(coverCheckbox).toBeEnabled();
    expect(coverCheckbox).toBeChecked();

    // Switch to nai_v5_native_text and export with default checked checkbox
    fireEvent.change(screen.getByLabelText(t('imageStudio.workbench.cover.renderModeLabel')), {
      target: { value: 'nai_v5_native_text' },
    });
    fireEvent.click(screen.getByTestId('vs-cover-export-composite-btn'));

    await waitFor(() => expect(coverRenderComposite).toHaveBeenCalledTimes(1));
    expect(coverRenderComposite.mock.calls[0]?.[0]).toMatchObject({
      setAsProjectCover: true,
      titleRenderMode: 'nai_v5_native_text',
    });

    // currentProject.coverImage immediately synced!
    await waitFor(() => {
      expect(useAppStore.getState().currentProject?.coverImage).toBe(
        'assets/images/covers/cover-titled.png',
      );
    });

    // Dual outputs card displays cleanBase + titled paths and preview controls
    expect(await screen.findByTestId('vs-cover-dual-outputs')).toBeVisible();
    expect(screen.getByTestId('vs-cover-dual-clean-base').textContent).toContain(
      'cover-clean-base.png',
    );
    expect(screen.getByTestId('vs-cover-dual-titled').textContent).toContain('cover-titled.png');

    fireEvent.click(screen.getByTestId('vs-cover-dual-preview-clean-base'));
    const previewImg = await screen.findByTestId('vs-cover-dual-preview-image');
    expect(previewImg.querySelector('img')?.getAttribute('src')).toContain('cover-clean-base.png');

    // Unchecking setAsProjectCover forwards false
    fireEvent.click(coverCheckbox);
    expect(coverCheckbox).not.toBeChecked();
    fireEvent.click(screen.getByTestId('vs-cover-export-composite-btn'));
    await waitFor(() => expect(coverRenderComposite).toHaveBeenCalledTimes(2));
    expect(coverRenderComposite.mock.calls[1]?.[0]).toMatchObject({ setAsProjectCover: false });

    // Showcase sandbox (00000) auto-disables & unchecks setAsProjectCover checkbox
    ui.unmount();
    act(() => {
      useAppStore.setState({
        currentProject: {
          projectId: '00000',
          name: '示范书',
          path: 'C:/Showcase/00000',
          type: 'novel',
          isSandboxShowcase: true,
        } as never,
      });
    });
    renderFluent(<CoverStudioPanel projectId="00000" t={t} />);
    const sandboxCheckbox = screen.getByTestId('vs-cover-set-project-cover-checkbox');
    expect(sandboxCheckbox).toBeDisabled();
    expect(sandboxCheckbox).not.toBeChecked();
  });

  it('6. All 10 locales resolve new Wave B2 visualStudio keys cleanly with zero raw keys or Hanzi leaks in non-CJK locales', () => {
    const newKeys = [
      'imageStudio.workbench.compose.engineCustomCompatible',
      'imageStudio.workbench.batch.legacyEngineReadonlyBadge',
      'imageStudio.workbench.batch.confirmDialogWarning',
      'imageStudio.workbench.cover.setAsProjectCover',
      'imageStudio.workbench.cover.setAsProjectCoverSandboxDisabled',
      'imageStudio.workbench.cover.exportCompositeCoverUpdated',
      'imageStudio.workbench.cover.dualOutputsSavedBadge',
      'imageStudio.workbench.cover.dualOutputsSavedTitle',
      'imageStudio.workbench.cover.dualCleanBaseLabel',
      'imageStudio.workbench.cover.dualTitledLabel',
      'imageStudio.workbench.cover.dualPreviewBtn',
      'imageStudio.workbench.cover.dualPreviewHideBtn',
    ];
    const nonHanziLocales = new Set([
      'en-US',
      'ko-KR',
      'es-ES',
      'fr-FR',
      'de-DE',
      'pt-BR',
      'ru-RU',
    ]);
    for (const locale of SUPPORTED_LOCALES) {
      for (const key of newKeys) {
        const value = translate(locale, key, { width: 832, height: 1216, path: 'cover.png' });
        expect(value).not.toBe(key);
        expect(value.trim().length).toBeGreaterThan(0);
        expect(value).not.toMatch(/\{[a-zA-Z0-9_]+\}/);
        if (nonHanziLocales.has(locale)) {
          expect(value, `unexpected Hanzi in ${locale}:${key}`).not.toMatch(HANZI_RE);
        }
      }
    }
  });
});
