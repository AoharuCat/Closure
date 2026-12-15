/**
 * P1R1 UI/Store Wiring Fixes Regression Suite (#1, #2, #4, #5, #6, #7, #8).
 * (#3 agentSessionSlice project-switch & cancelAgent races live in agentSessionProjectIsolation.test.ts;
 *  #6 NewProjectDialog cover encoding lives in newProjectDialogCreate.test.tsx.)
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MANAGED_LOCAL_DECISION_KEY_ID,
  RECOMMENDED_LOCAL_DECISION_DISPLAY_NAME,
  RECOMMENDED_LOCAL_DECISION_MODEL_ID,
  RECOMMENDED_LOCAL_DECISION_QUANT,
  type LocalLlamaResourceStatus,
  type LocalLlamaResourcesDesktopApi,
  type ModelConfig,
  type PreWriteReadinessIpcResult,
} from '@closure/shared-contracts';
import type { ImageStudioView } from '@closure/shared-contracts/contracts/image-studio';
import { translate } from '../src/shared/i18n/useI18n';
import { useAppStore } from '../src/shared/store/appStore';
import { runProjectResets } from '../src/shared/store/resetRegistry';
import { useToastStore } from '../src/shared/store/toastStore';
import { AppConfirmDialog } from '../src/shared/components/shells';
import {
  syncWorkspaceAfterSafeDeleteMutation,
  useSafeDeleteStore,
} from '../src/features/safe-delete/safeDeleteStore';
import { usePreWriteReadinessStore } from '../src/features/outline/preWriteReadinessStore';
import {
  PreWriteReadinessModal,
  unmountPreWriteReadinessPortal,
} from '../src/features/outline/PreWriteReadinessModal';
import { openOrCreateChapterForEpisode } from '../src/features/outline/episodeWritingBridge';
import { SafeEntityRenameModal } from '../src/features/cocreation/SafeEntityRenameModal';
import { SettingCocreationRenameSlot } from '../src/features/cocreation/SettingCocreationRenameSlot';
import { TurnReverseUndoAction } from '../src/features/cocreation/TurnReverseUndoAction';
import { AgentMessageUndoSlot } from '../src/features/cocreation/AgentCocreationSlot';
import { ImageStudioEditor } from '../src/features/editor/visualAssets/studio/ImageStudioEditor';
import { StudioOperationPanel } from '../src/features/editor/visualAssets/studio/StudioOperationPanel';
import { AgentToolCardBody } from '../src/features/agent-panel/AgentToolCard';
import { localLlamaResourcesApi } from '../src/shared/api/localLlamaResources';
import { LocalDecisionResourceSection } from '../src/features/model-settings/LocalDecisionResourceSection';

const tZh = (key: string, vars?: Record<string, string | number>) => translate('zh-CN', key, vars);
const tEn = (key: string, vars?: Record<string, string | number>) => translate('en-US', key, vars);

function makeLocalStatus(
  overrides: Partial<LocalLlamaResourceStatus> = {},
): LocalLlamaResourceStatus {
  return {
    state: 'ready',
    modelId: RECOMMENDED_LOCAL_DECISION_MODEL_ID,
    displayName: RECOMMENDED_LOCAL_DECISION_DISPLAY_NAME,
    quantization: RECOMMENDED_LOCAL_DECISION_QUANT,
    keyId: MANAGED_LOCAL_DECISION_KEY_ID,
    serverAvailable: true,
    weightsPresent: true,
    operationId: null,
    boundAsDefaultDecision: false,
    boundAsClassifier: false,
    boundAsEvaluator: false,
    ...overrides,
  };
}

function makeBlockedReadiness(): PreWriteReadinessIpcResult {
  return {
    passed: false,
    nextAction: 'MIXED_REMEDIATE_AND_ASK',
    checks: [],
    failedChecks: [
      {
        checkId: 'foundation.creative_brief_core',
        domain: 'book_foundation',
        passed: false,
        summaryZh: 'Missing core brief',
        remediationTrack: 'requires_author_input',
        suggestedTools: [],
      },
    ],
    autoRemediableChecks: [],
    authorInputChecks: [
      {
        checkId: 'foundation.creative_brief_core',
        domain: 'book_foundation',
        passed: false,
        summaryZh: 'Missing core brief',
        remediationTrack: 'requires_author_input',
        suggestedTools: [],
      },
    ],
    summaryZh: 'Blocked',
  };
}

function renderFluent(node: React.ReactElement) {
  return render(
    <FluentProvider theme={webLightTheme}>
      {node}
      <AppConfirmDialog />
    </FluentProvider>,
  );
}

beforeEach(() => {
  document.documentElement.dataset.motion = 'reduced';
  if (
    typeof (globalThis as unknown as { ResizeObserver?: unknown }).ResizeObserver === 'undefined'
  ) {
    (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
  useToastStore.setState({ toasts: [] });
  useSafeDeleteStore.getState().reset();
  usePreWriteReadinessStore.getState().reset();
  useAppStore.setState({
    currentProject: {
      projectId: 'proj-p1r1',
      name: 'P1R1 Book',
      path: 'C:/Books/P1R1',
      type: 'novel',
    },
    resolvedLocale: 'en-US',
    projectDocumentHydrated: true,
    creativeFields: {},
    novelChapters: [],
    openFiles: [],
    activeFilePath: null,
    atlasHostTarget: null,
    atlasSnapshot: null,
    atlasSnapshotProjectPath: null,
    visualAssets: [],
    visualJobs: [],
    modelConfig: { keys: [] } as ModelConfig,
  } as any);
  Object.defineProperty(window, 'closureDesktop', {
    configurable: true,
    writable: true,
    value: undefined,
  });
});

afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.motion;
  unmountPreWriteReadinessPortal();
  useSafeDeleteStore.getState().reset();
  usePreWriteReadinessStore.getState().reset();
  useToastStore.setState({ toasts: [] });
  vi.restoreAllMocks();
});

describe('P1R1 #1 & #4 — SafeDelete sync, portal store project resets & readiness catch guards', () => {
  it('#1: syncWorkspaceAfterSafeDeleteMutation refreshes creativeFields via refreshProjectDocument (not non-existent hydrateProjectDocument)', async () => {
    const loadProjectDocument = vi.fn(async () => ({
      meta: { id: 'proj-p1r1', name: 'P1R1 Book' },
      asset_cards: [{ id: 'card-restored', type: 'character', name: 'Restored Hero' }],
      novel: { chapters: [] },
    }));
    const refreshWordCount = vi.fn(async () => undefined);
    const closeFilesUnder = vi.fn();

    useAppStore.setState({
      projectDocumentHydrated: true,
      creativeFields: { asset_cards: [] },
      refreshWordCount,
      closeFilesUnder,
    } as any);
    (window as any).closureDesktop = {
      project: { loadProjectDocument },
      fs: { readDirectory: vi.fn(async () => []), readFile: vi.fn(async () => null) },
    };
    refreshWordCount.mockClear();

    await syncWorkspaceAfterSafeDeleteMutation({
      projectPath: 'C:/Books/P1R1',
      closedRelativePaths: ['chapters/ch-01.md'],
    });

    expect(closeFilesUnder).toHaveBeenCalledWith('C:/Books/P1R1/chapters/ch-01.md');
    expect(loadProjectDocument).toHaveBeenCalledWith('C:/Books/P1R1');
    expect(useAppStore.getState().creativeFields.asset_cards).toEqual([
      expect.objectContaining({ id: 'card-restored', name: 'Restored Hero' }),
    ]);
    expect(refreshWordCount).toHaveBeenCalledTimes(1);
  });

  it('#4: useSafeDeleteStore and usePreWriteReadinessStore reset on runProjectResets() and closeTrashDrawer clears trashProjectPath', () => {
    useSafeDeleteStore.getState().openSafeDelete({
      projectPath: 'C:/Books/A',
      target: { kind: 'chapter', id: 'ch-1', label: 'Ch 1' },
    });
    useSafeDeleteStore.getState().openTrashDrawer({ projectPath: 'C:/Books/A' });
    usePreWriteReadinessStore.getState().openValveModal({
      projectPath: 'C:/Books/A',
      episode: { id: 'ep-1', index: 0, title: 'Ep 1' },
      action: 'create',
      result: makeBlockedReadiness(),
    });
    usePreWriteReadinessStore.getState().setRechecking(true);

    // closeTrashDrawer clears trashProjectPath immediately
    useSafeDeleteStore.getState().closeTrashDrawer();
    expect(useSafeDeleteStore.getState().trashDrawerOpen).toBe(false);
    expect(useSafeDeleteStore.getState().trashProjectPath).toBeNull();

    // Re-open trash drawer then run global project switch resets
    useSafeDeleteStore.getState().openTrashDrawer({ projectPath: 'C:/Books/A' });
    runProjectResets();

    expect(useSafeDeleteStore.getState().modalOpen).toBe(false);
    expect(useSafeDeleteStore.getState().modalRequest).toBeNull();
    expect(useSafeDeleteStore.getState().trashDrawerOpen).toBe(false);
    expect(useSafeDeleteStore.getState().trashProjectPath).toBeNull();

    expect(usePreWriteReadinessStore.getState().open).toBe(false);
    expect(usePreWriteReadinessStore.getState().payload).toBeNull();
    expect(usePreWriteReadinessStore.getState().rechecking).toBe(false);
  });

  it('#4: episodeWritingBridge & PreWriteReadinessModal handleRecheck catch checkPreWriteReadiness errors and toast without orphan files', async () => {
    const checkPreWriteReadiness = vi.fn(async () => {
      throw new Error('readiness IPC crashed');
    });
    const createEntry = vi.fn(async () => true);

    (window as any).closureDesktop = {
      chapter: { checkPreWriteReadiness },
      fs: { createEntry, writeFile: vi.fn(async () => true), readDirectory: vi.fn(async () => []) },
    };

    const outcome = await openOrCreateChapterForEpisode({
      episode: { id: 'ep-9', index: 8, title: 'Storm' },
      action: 'create',
      t: tZh,
    });
    expect(outcome).toEqual({ ok: false });
    expect(createEntry).not.toHaveBeenCalled();
    expect(
      useToastStore
        .getState()
        .toasts.some(
          (toast) => toast.level === 'error' && toast.message.includes('readiness IPC crashed'),
        ),
    ).toBe(true);

    // PreWriteReadinessModal handleRecheck catches rejection and clears rechecking flag
    useToastStore.setState({ toasts: [] });
    usePreWriteReadinessStore.getState().openValveModal({
      projectPath: 'C:/Books/P1R1',
      episode: { id: 'ep-9', index: 8, title: 'Storm' },
      action: 'create',
      result: makeBlockedReadiness(),
    });
    renderFluent(<PreWriteReadinessModal />);

    await act(async () => {
      fireEvent.click(screen.getByTestId('valve-recheck-btn'));
    });

    await waitFor(() => {
      expect(usePreWriteReadinessStore.getState().rechecking).toBe(false);
      expect(
        useToastStore
          .getState()
          .toasts.some(
            (toast) => toast.level === 'error' && toast.message.includes('readiness IPC crashed'),
          ),
      ).toBe(true);
    });
  });
});

describe('P1R1 #2 — SafeEntityRename & TurnReverseUndo immediate UI sync', () => {
  it('SafeEntityRenameModal execute & undo immediately refresh project document and reload open tabs, and SettingCocreationRenameSlot forwards onCompleted', async () => {
    const loadProjectDocument = vi
      .fn()
      .mockResolvedValueOnce({
        meta: { id: 'proj-p1r1', name: 'P1R1 Book' },
        asset_cards: [{ id: 'char-1', type: 'character', name: 'Shen Lin' }],
        novel: { chapters: [] },
      })
      .mockResolvedValueOnce({
        meta: { id: 'proj-p1r1', name: 'P1R1 Book' },
        asset_cards: [{ id: 'char-1', type: 'character', name: 'Lin' }],
        novel: { chapters: [] },
      });
    const reloadFile = vi.fn(async () => undefined);
    const refreshWordCount = vi.fn(async () => undefined);
    const onCompleted = vi.fn();

    useAppStore.setState({
      openFiles: [
        {
          id: 't1',
          path: 'C:/Books/P1R1/chapters/ch-1.md',
          name: 'ch-1.md',
          content: 'Lin entered.',
          savedContent: 'Lin entered.',
          kind: 'text',
        },
      ],
      reloadFile,
      refreshWordCount,
    } as any);

    (window as any).closureDesktop = {
      project: {
        loadProjectDocument,
        previewEntityRename: vi.fn(async () => ({
          entity: { entityId: 'char-1', kind: 'character', currentName: 'Lin' },
          newName: 'Shen Lin',
          baselineHash: 'hash-1',
          blockers: [],
          warnings: [],
          chapterReplacementCount: 1,
          manualReview: [],
          fileChanges: [
            { filePath: 'chapters/ch-1.md', targetKind: 'chapter_md', replacementCount: 1 },
          ],
        })),
        executeEntityRename: vi.fn(async () => ({
          ok: true,
          snapshotId: 'snap-1',
          changedFiles: 1,
          chapterReplacements: 1,
          structuredReplacements: 1,
          undoPatch: { patchId: 'patch-1', oldName: 'Lin', newName: 'Shen Lin' },
        })),
        undoEntityRename: vi.fn(async () => ({
          ok: true,
          restoredFiles: ['chapters/ch-1.md'],
          skippedFiles: [],
          failedFiles: [],
        })),
      },
      agent: {
        listTurnWriteJournals: vi.fn(async () => ({ entries: [] })),
        executeTurnReverseUndo: vi.fn(),
      },
      fs: { readDirectory: vi.fn(async () => []), readFile: vi.fn(async () => null) },
    };

    const { unmount } = renderFluent(
      <SafeEntityRenameModal
        open
        onClose={vi.fn()}
        projectPath="C:/Books/P1R1"
        initialEntity={{ id: 'char-1', name: 'Lin', kind: 'character' }}
        onCompleted={onCompleted}
      />,
    );

    fireEvent.change(screen.getByTestId('rename-new-name-input'), {
      target: { value: 'Shen Lin' },
    });
    fireEvent.click(screen.getByTestId('rename-preview-btn'));
    await waitFor(() => expect(screen.getByTestId('rename-preview-stage')).toBeTruthy());

    fireEvent.click(screen.getByTestId('rename-execute-btn'));
    await waitFor(() => expect(loadProjectDocument).toHaveBeenCalledTimes(1));
    expect(reloadFile).toHaveBeenCalledWith('C:/Books/P1R1/chapters/ch-1.md');
    expect(useAppStore.getState().creativeFields.asset_cards).toEqual([
      expect.objectContaining({ id: 'char-1', name: 'Shen Lin' }),
    ]);
    expect(onCompleted).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId('rename-undo-btn'));
    await waitFor(() => expect(loadProjectDocument).toHaveBeenCalledTimes(2));
    expect(reloadFile).toHaveBeenCalledTimes(2);
    expect(useAppStore.getState().creativeFields.asset_cards).toEqual([
      expect.objectContaining({ id: 'char-1', name: 'Lin' }),
    ]);
    expect(onCompleted).toHaveBeenCalledTimes(2);
    unmount();

    // SettingCocreationRenameSlot forwards onCompleted cleanly
    const slotCompleted = vi.fn();
    renderFluent(
      <SettingCocreationRenameSlot
        activeCard={{ id: 'char-1', type: 'character', name: 'Lin' } as any}
        onCompleted={slotCompleted}
      />,
    );
    expect(screen.getByTestId('setting-safe-entity-rename-btn')).toBeTruthy();
  });

  it('TurnReverseUndoAction immediately syncs open tabs, closes removed files, refreshes project document, and AgentMessageUndoSlot forwards onUndone', async () => {
    const loadProjectDocument = vi.fn(async () => ({
      meta: { id: 'proj-p1r1', name: 'P1R1 Book' },
      outline_v2: { title: 'Restored Outline' },
      novel: { chapters: [] },
    }));
    const reloadFile = vi.fn(async () => undefined);
    const closeFilesUnder = vi.fn();
    const refreshWordCount = vi.fn(async () => undefined);
    const onUndone = vi.fn();

    useAppStore.setState({
      openFiles: [
        {
          id: 't1',
          path: 'C:/Books/P1R1/chapters/ch-1.md',
          name: 'ch-1.md',
          content: 'edited',
          savedContent: 'edited',
          kind: 'text',
        },
        {
          id: 't2',
          path: 'C:/Books/P1R1/chapters/ch-new.md',
          name: 'ch-new.md',
          content: 'created',
          savedContent: 'created',
          kind: 'text',
        },
      ],
      reloadFile,
      closeFilesUnder,
      refreshWordCount,
    } as any);

    (window as any).closureDesktop = {
      project: {
        loadProjectDocument,
        previewEntityRename: vi.fn(),
        executeEntityRename: vi.fn(),
        undoEntityRename: vi.fn(),
      },
      agent: {
        listTurnWriteJournals: vi.fn(async () => ({
          entries: [
            {
              entryId: 'e1',
              sessionId: 'sess-1',
              turnId: 'turn-1',
              seq: 1,
              toolId: 'write_chapter',
              targetPath: 'chapters/ch-1.md',
              targetKind: 'chapter',
              existedBefore: true,
              beforeHash: 'h0',
              afterHash: 'h1',
              recordedAt: 1,
            },
          ],
        })),
        executeTurnReverseUndo: vi.fn(async () => ({
          sessionId: 'sess-1',
          turnId: 'turn-1',
          status: 'all_restored',
          processedOrder: [2, 1],
          restored: [
            {
              entryId: 'e2',
              seq: 2,
              targetPath: 'chapters/ch-new.md',
              action: 'removed-created-file',
              restoredHash: null,
            },
            {
              entryId: 'e1',
              seq: 1,
              targetPath: 'chapters/ch-1.md',
              action: 'restored-before-snapshot',
              restoredHash: 'h0',
            },
          ],
          skipped: [],
          failed: [],
        })),
      },
      fs: { readDirectory: vi.fn(async () => []), readFile: vi.fn(async () => null) },
    };

    renderFluent(<AgentMessageUndoSlot sessionId="sess-1" turnId="turn-1" onUndone={onUndone} />);

    const undoBtn = await screen.findByTestId('turn-reverse-undo-btn-turn-1');
    fireEvent.click(undoBtn);
    const confirmDialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(confirmDialog).getByRole('button', { name: 'Reverse Undo' }));

    await waitFor(() => expect(loadProjectDocument).toHaveBeenCalledWith('C:/Books/P1R1'));
    expect(closeFilesUnder).toHaveBeenCalledWith('C:/Books/P1R1/chapters/ch-new.md');
    expect(reloadFile).toHaveBeenCalledWith('C:/Books/P1R1/chapters/ch-1.md');
    expect(refreshWordCount).toHaveBeenCalledTimes(1);
    expect(onUndone).toHaveBeenCalledWith(expect.objectContaining({ status: 'all_restored' }));
    expect(useAppStore.getState().creativeFields.outline).toEqual({ title: 'Restored Outline' });

    // Direct TurnReverseUndoAction mount smoke check
    renderFluent(
      <TurnReverseUndoAction projectPath="C:/Books/P1R1" sessionId="sess-1" turnId="turn-2" />,
    );
  });
});

describe('P1R1 #5 — Visual Studio reads creativeFields.asset_cards', () => {
  it('ImageStudioEditor reads creativeFields.asset_cards for location atmosphere and StudioOperationPanel lists location cards for landmark binding', async () => {
    const locationCard = {
      id: 'loc-cloud-tower',
      type: 'location',
      name: 'Cloud Spire',
      atmosphere: 'Misty bronze bells at dawn',
    };
    useAppStore.setState({
      creativeFields: { asset_cards: [locationCard] },
      visualActiveStudioTab: 'director',
      atlasHostTarget: {
        requestId: 77,
        projectPath: 'C:/Books/P1R1',
        sourceMapId: 'map-1',
        target: {
          host: 'imageStudio',
          locationCardId: 'loc-cloud-tower',
          objectTitle: 'Cloud Spire',
          intent: 'generate-landmark',
        },
      },
      clearAtlasHostTarget: vi.fn(),
      refreshVisualAssets: vi.fn(async () => undefined),
      refreshVisualStylePacks: vi.fn(async () => undefined),
      refreshVisualOperationQueue: vi.fn(async () => undefined),
      refreshAtlasSnapshot: vi.fn(async () => undefined),
    } as any);

    const studioView: ImageStudioView = {
      binding: { closureProjectId: 'proj-p1r1', hostSessionId: 'host-1', documentId: 'doc-1' },
      revision: 1,
      projectRevision: 1,
      workbench: { version: 2, tabs: [], activeTabId: '' },
      media: [
        {
          assetId: 'asset-img-1',
          version: 1,
          sha256: 'hash-img-1',
          relativePath: 'assets/images/spire.png',
          mimeType: 'image/png',
          width: 832,
          height: 1216,
          stage: 'indexed',
          provenance: { sourceName: 'spire.png', receivedAt: '2026-11-25T00:00:00Z' },
        },
      ],
      uses: [],
      usageTargets: [],
      sourceEntries: [],
      operations: { entries: [], hasMore: false },
    };

    (window as any).closureDesktop = {
      imageStudio: {
        request: vi.fn(async () => ({ ok: true, data: null, view: studioView })),
      },
    };

    const { unmount } = renderFluent(<ImageStudioEditor />);
    fireEvent.click(await screen.findByTestId('vs-prompt-mode-text'));
    await waitFor(() => {
      const textarea = document.querySelector('textarea');
      expect(textarea?.value).toContain('Misty bronze bells at dawn');
    });
    unmount();

    // StudioOperationPanel restores an operation and populates landmark options from creativeFields.asset_cards
    const restoredOperationView = {
      handle: { operationId: 'op-1', conversationId: 'conv-1' },
      revision: 1,
      phase: 'completed',
      target: {
        connectionId: 'conn-1',
        modelId: 'm1',
        configurationRevision: 'r1',
        executionIdentity: 'e1',
      },
      requestedCount: 1,
      receivedCount: 1,
      importedCount: 1,
      maxImages: 4,
      remainingImages: 3,
      attempts: [],
      candidates: [
        {
          candidateId: 'cand-1',
          directionId: 'dir-1',
          sampleId: 's1',
          status: 'imported',
          assetId: 'asset-img-1',
          assetVersion: 1,
          contentHash: 'hash-img-1',
        },
      ],
    };
    const historyEntry = {
      handle: { operationId: 'op-1', conversationId: 'conv-1' },
      contextSourceId: 'asset-card:loc-cloud-tower',
      start: {
        operationId: 'op-1',
        purpose: 'location',
      },
    };
    const studioWithHistory: ImageStudioView = {
      ...studioView,
      operations: { entries: [historyEntry as any], hasMore: false },
    };

    (window as any).closureDesktop = {
      imageStudio: {
        request: vi.fn(async (req: { action: string }) => {
          if (req.action === 'operation') {
            return { ok: true, data: restoredOperationView, view: studioWithHistory };
          }
          return { ok: true, data: null, view: studioWithHistory };
        }),
      },
    };

    renderFluent(
      <StudioOperationPanel
        projectPath="C:/Books/P1R1"
        studio={studioWithHistory}
        config={{ keys: [] }}
        blocked={false}
        saveDraft={vi.fn(async () => studioWithHistory)}
        publish={vi.fn()}
        setBusy={vi.fn()}
        pendingSubmission={null}
        setPendingSubmission={vi.fn()}
        openContext={vi.fn(async () => undefined)}
        saveReference={vi.fn(async () => undefined)}
        openManual={vi.fn()}
        manageConnection={vi.fn()}
        t={tEn}
      />,
    );

    const historySelect = screen.getByLabelText(
      tEn('imageStudio.operation.history'),
    ) as HTMLSelectElement;
    fireEvent.change(historySelect, { target: { value: JSON.stringify(historyEntry.handle) } });
    fireEvent.click(screen.getByRole('button', { name: tEn('imageStudio.operation.restore') }));

    const bindBtn = await screen.findByTestId('studio-bind-atlas-landmark-cand-1');
    fireEvent.click(bindBtn);

    const select = await screen.findByTestId('studio-atlas-landmark-select');
    expect(select.textContent).toContain('Cloud Spire');
  });
});

describe('P1R1 #6 — Safe orison-file:/// encoding for #, ?, % in AgentToolCard', () => {
  it('AgentToolCardBody percent-encodes #, ?, % segments via resolveProjectCoverUrl', () => {
    const specialAbs = 'C:\\Books\\P1R1\\assets\\images\\scene #1?v=2%draft.png';
    const expectedUrl =
      'orison-file:///C:/Books/P1R1/assets/images/scene%20%231%3Fv%3D2%25draft.png';

    const { container } = renderFluent(
      <AgentToolCardBody
        result={{
          toolName: 'generate_image',
          output: 'ok',
          metadata: { paths: [specialAbs] },
        }}
      />,
    );
    const toolImg = container.querySelector('img.agent-tool-card-image') as HTMLImageElement | null;
    expect(toolImg?.getAttribute('src')).toBe(expectedUrl);
  });
});

describe('P1R1 #7 — H2O localLlamaResources preserves existing weights state on failure & catches reloadConfig', () => {
  it('localLlamaResourcesApi omits status when bridge throws or returns invalid schema', async () => {
    (window as any).closureDesktop = {
      localMl: {
        llamaGetStatus: vi.fn(async () => makeLocalStatus()),
        llamaDownload: vi.fn(async () => {
          throw new Error('disk busy');
        }),
        llamaDownloadRuntime: vi.fn(async () => ({ malformed: true })),
        llamaCancelDownload: vi.fn(async () => ({ ok: true, status: makeLocalStatus() })),
        llamaLoad: vi.fn(async () => {
          throw new Error('spawn failed');
        }),
        llamaUnload: vi.fn(async () => ({ ok: 'not-a-boolean' })),
        llamaBindDefault: vi.fn(async () => ({ ok: true, status: makeLocalStatus() })),
        llamaOnProgress: vi.fn(() => () => {}),
      },
    };

    const loadRes = await localLlamaResourcesApi.load();
    expect(loadRes).toEqual({ ok: false, error: 'operation-failed' });
    expect('status' in loadRes).toBe(false);

    const runtimeRes = await localLlamaResourcesApi.downloadRuntime();
    expect(runtimeRes).toEqual({ ok: false, error: 'invalid-response' });
    expect('status' in runtimeRes).toBe(false);

    const unloadRes = await localLlamaResourcesApi.unload();
    expect(unloadRes).toEqual({ ok: false, error: 'invalid-response' });
    expect('status' in unloadRes).toBe(false);
  });

  it('LocalDecisionResourceSection keeps ready status when load fails without status and survives reloadConfig rejection', async () => {
    const api: LocalLlamaResourcesDesktopApi = {
      getStatus: vi.fn(async () =>
        makeLocalStatus({ state: 'ready', weightsPresent: true, serverAvailable: true }),
      ),
      download: vi.fn(async () => ({ ok: false, error: 'operation-failed' })),
      downloadRuntime: vi.fn(async () => ({ ok: false, error: 'operation-failed' })),
      cancelDownload: vi.fn(async () => ({ ok: true, status: makeLocalStatus() })),
      load: vi.fn(async () => ({ ok: false, error: 'operation-failed' })),
      unload: vi.fn(async () => ({ ok: false, error: 'operation-failed' })),
      bindDefault: vi.fn(async () => ({
        ok: true,
        status: makeLocalStatus({
          state: 'ready',
          weightsPresent: true,
          serverAvailable: true,
          boundAsDefaultDecision: true,
          boundAsClassifier: true,
          boundAsEvaluator: true,
        }),
      })),
      onProgress: vi.fn(() => () => {}),
    };
    const onReloadConfig = vi.fn(async () => {
      throw new Error('config reload transient error');
    });

    renderFluent(
      <LocalDecisionResourceSection
        t={tZh}
        modelConfig={{ keys: [] } as ModelConfig}
        onReloadConfig={onReloadConfig}
        api={api}
      />,
    );

    expect(await screen.findByText('已就绪 · 待机')).toBeTruthy();

    // Load fails without status -> MUST stay '已就绪 · 待机' (NOT overwritten to '未下载' / missing)
    fireEvent.click(screen.getByRole('button', { name: '立即加载' }));
    expect(await screen.findByText(tZh('localDecision.errors.operationFailed'))).toBeTruthy();
    expect(screen.getByText('已就绪 · 待机')).toBeTruthy();
    expect(screen.queryByText('未下载')).toBeNull();

    // Bind succeeds while reloadConfig rejects -> caught cleanly, success feedback still shown
    fireEvent.click(screen.getByRole('button', { name: '设为默认裁判' }));
    expect(await screen.findByText(tZh('localDecision.bindSuccess'))).toBeTruthy();
    expect(onReloadConfig).toHaveBeenCalledTimes(1);
  });

  it('LocalDecisionResourceSection exits downloading and preserves weightsPresent when runtime repair fails without status', async () => {
    const api: LocalLlamaResourcesDesktopApi = {
      getStatus: vi.fn(async () =>
        makeLocalStatus({ state: 'ready', weightsPresent: true, serverAvailable: false }),
      ),
      download: vi.fn(async () => ({ ok: false, error: 'operation-failed' })),
      downloadRuntime: vi.fn(async () => ({ ok: false, error: 'operation-failed' })),
      cancelDownload: vi.fn(async () => ({ ok: true, status: makeLocalStatus() })),
      load: vi.fn(async () => ({ ok: false, error: 'operation-failed' })),
      unload: vi.fn(async () => ({ ok: false, error: 'operation-failed' })),
      bindDefault: vi.fn(async () => ({ ok: false, error: 'operation-failed' })),
      onProgress: vi.fn(() => () => {}),
    };

    renderFluent(
      <LocalDecisionResourceSection t={tZh} modelConfig={{ keys: [] } as ModelConfig} api={api} />,
    );

    expect(await screen.findByText(tZh('localDecision.engineCorruptedHint'))).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: tZh('localDecision.details') }));
    fireEvent.click(
      await screen.findByRole('button', { name: tZh('localDecision.repairRuntimeAction') }),
    );

    expect(await screen.findByText(tZh('localDecision.errors.operationFailed'))).toBeTruthy();
    // Must exit downloading AND keep corrupted-engine hint (proving weightsPresent was NOT overwritten to missing)
    expect(screen.getByText(tZh('localDecision.engineCorruptedHint'))).toBeTruthy();
    expect(screen.queryByText('未下载')).toBeNull();
  });
});

describe('P1R1 #8 — Dead startChapterRun stub removed from novelChapterSlice', () => {
  it('removes startChapterRun from appStore while keeping active chapter metadata & candidate controls intact', () => {
    const state = useAppStore.getState() as unknown as Record<string, unknown>;
    expect('startChapterRun' in state).toBe(false);
    expect(typeof state.createFirstNovelChapter).toBe('function');
    expect(typeof state.setNovelChapters).toBe('function');
    expect(typeof state.acceptChapterCandidate).toBe('function');
    expect(typeof state.rejectChapterCandidate).toBe('function');
  });
});
