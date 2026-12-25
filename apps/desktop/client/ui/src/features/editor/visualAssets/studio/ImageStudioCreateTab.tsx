import { memo, type Dispatch, type ReactNode, type SetStateAction } from 'react';
import type { ModelConfig } from '@closure/shared-contracts';
import type {
  ImageStudioView,
  MediaUseTarget,
  StudioContextInput,
  StudioWireResult,
} from '@closure/shared-contracts/contracts/image-studio';
import type { NormalizedNovelAiMetadata } from '@closure/shared-contracts/utils/novelAiStealthPng';
import { Tab, TabList } from '../../../../shared/components/fluent';
import { ContentTransition } from '../../../../shared/components/motion';
import type { useVisualStudioStore } from '../../../../shared/store/visualStudioStore';
import type { SettingsSection } from '../../../../shared/store/panelsSlice';
import { ComposerStudioWorkspace, type ComposerOperationHandoff } from './ComposerStudioWorkspace';
import { CoverStudioPanel } from './CoverStudioPanel';
import { StyleEvolutionLab } from './StyleEvolutionLab';
import type {
  AtlasImageStudioLaunchBrief,
  VisualDeriveVariantRequest,
} from './StudioOperationPanel';
import type { ManagedReferenceEdit } from './StudioManagedInputs';
import { StudioManagedOpsDrawer } from './StudioManagedOpsDrawer';
import type { StudioPendingSubmission } from './useStudioOperations';
import { VisualDirectorBoard } from './VisualDirectorBoard';
import type { LoadIntoComposerTabPayload } from './visualStudioDraftStore';
import type { VisualStudioCreateSubview, VisualStudioSubmode } from './imageStudioHelpers';

const CREATE_SUBVIEWS: readonly VisualStudioCreateSubview[] = ['compose', 'director', 'evolution'];

export interface ImageStudioCreateTabProps {
  projectId: string;
  projectPath: string;
  activeStudioRail?: 'general' | 'adult_only';
  targetChapterId?: string;
  activeSubview: VisualStudioCreateSubview;
  onSelectSubview: (submode: VisualStudioSubmode) => void;
  managedOpsOpen: boolean;
  onOpenManagedOps: (handoff?: ComposerOperationHandoff) => void;
  onCloseManagedOps: () => void;
  view: ImageStudioView | null;
  modelConfig: ModelConfig | null | undefined;
  busy: boolean;
  isSandboxShowcase: boolean;
  error: string;
  previewBeforeSrc: string | null;
  previewAfterSrc: string | null;
  previewBeforeRail: 'general' | 'adult_only';
  previewBeforeBlurOverride: 'auto' | 'force_blur' | 'force_clear';
  previewAfterRail: 'general' | 'adult_only';
  previewAfterBlurOverride: 'auto' | 'force_blur' | 'force_clear';
  restoredMetadata: NormalizedNovelAiMetadata | null;
  composeStopAnlas: number;
  onStopAnlasChange: (val: number) => void;
  onOpenDetailPane: (assetId?: string) => void;
  onBindMedia?: (assetId: string, target?: MediaUseTarget) => Promise<void>;
  composerHandoff: ComposerOperationHandoff | null;
  exportedMaskBase64: string | null;
  onExportMask: (maskBase64: string) => void;
  onClearExportedMask: () => void;
  deriveRequest: VisualDeriveVariantRequest | null;
  onClearDeriveRequest: () => void;
  atlasLaunchBrief: AtlasImageStudioLaunchBrief | null;
  visualCompiledResult: ReturnType<typeof useVisualStudioStore.getState>['visualCompiledResult'];
  pendingSubmission: StudioPendingSubmission | null;
  setPendingSubmission: Dispatch<SetStateAction<StudioPendingSubmission | null>>;
  saveOperationDraft: () => Promise<ImageStudioView>;
  publish: (result: StudioWireResult) => void;
  setBusy: (busy: boolean) => void;
  openSourceContext: (next: StudioContextInput) => Promise<void>;
  saveManagedReference: (edit: ManagedReferenceEdit) => Promise<void>;
  openSettingsSection?: (section: SettingsSection) => void;
  onRefreshQueue: () => void;
  onLoadIntoComposerTab?: (payload: LoadIntoComposerTabPayload) => void;
  managedMediaSection: ReactNode;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

/**
 * Converged Tab 1 (`create` — 创作与导演):
 * Single unified Compose & Generate studio (no dual-surface split), Visual Director + Cover Studio,
 * and Style Evolution Lab, with on-demand Managed Multi-Direction Planning Drawer.
 */
export const ImageStudioCreateTab = memo(function ImageStudioCreateTab({
  projectId,
  projectPath,
  activeStudioRail,
  targetChapterId,
  activeSubview,
  onSelectSubview,
  managedOpsOpen,
  onOpenManagedOps,
  onCloseManagedOps,
  view,
  modelConfig,
  busy,
  isSandboxShowcase,
  error,
  previewBeforeSrc,
  previewAfterSrc,
  previewBeforeRail,
  previewBeforeBlurOverride,
  previewAfterRail,
  previewAfterBlurOverride,
  restoredMetadata,
  composeStopAnlas,
  onStopAnlasChange,
  onOpenDetailPane,
  onBindMedia,
  composerHandoff,
  exportedMaskBase64,
  onExportMask,
  onClearExportedMask,
  deriveRequest,
  onClearDeriveRequest,
  atlasLaunchBrief,
  visualCompiledResult,
  pendingSubmission,
  setPendingSubmission,
  saveOperationDraft,
  publish,
  setBusy,
  openSourceContext,
  saveManagedReference,
  openSettingsSection,
  onRefreshQueue,
  onLoadIntoComposerTab,
  managedMediaSection,
  t,
}: ImageStudioCreateTabProps) {
  return (
    <div className="vs-stack vs-create-workspace" data-testid="vs-create-workspace">
      <div className="vs-row-between vs-create-subview-bar">
        <TabList
          size="small"
          data-testid="vs-create-subview-tabs"
          selectedValue={activeSubview}
          aria-label={t('imageStudio.workbench.tabsLabel')}
          onTabSelect={(_, data) => {
            const next = data.value as VisualStudioCreateSubview;
            if (CREATE_SUBVIEWS.includes(next)) {
              onSelectSubview(next);
            }
          }}
        >
          {CREATE_SUBVIEWS.map((key) => (
            <Tab key={key} value={key} data-submode-tab={key}>
              {t(`imageStudio.workbench.submode.${key}`)}
            </Tab>
          ))}
        </TabList>
      </div>

      <ContentTransition transitionKey={activeSubview} className="vs-stack">
        {activeSubview === 'compose' && (
          <div className="vs-stack vs-compose-root">
            <ComposerStudioWorkspace
              projectId={projectId}
              projectPath={projectPath}
              activeStudioRail={activeStudioRail}
              targetChapterId={targetChapterId}
              view={view}
              modelConfig={modelConfig}
              previewBeforeSrc={previewBeforeSrc}
              previewAfterSrc={previewAfterSrc}
              previewBeforeRail={previewBeforeRail}
              previewBeforeBlurOverride={previewBeforeBlurOverride}
              previewAfterRail={previewAfterRail}
              previewAfterBlurOverride={previewAfterBlurOverride}
              restoredMetadata={restoredMetadata}
              stopAnlas={composeStopAnlas}
              onStopAnlasChange={onStopAnlasChange}
              onOpenDetailPane={onOpenDetailPane}
              onBindMedia={onBindMedia}
              onNavigateToEvolution={() => onSelectSubview('evolution')}
              onNavigateToBatchQueue={() => onSelectSubview('batch')}
              onOpenManagedOpsDrawer={onOpenManagedOps}
              onOpenSettingsSection={openSettingsSection}
              exportedMaskBase64={exportedMaskBase64}
              onExportMask={onExportMask}
              onClearExportedMask={onClearExportedMask}
              deriveRequest={deriveRequest}
              onClearDeriveRequest={onClearDeriveRequest}
              managedMediaSection={managedMediaSection}
              t={t}
            />
          </div>
        )}

        {activeSubview === 'director' && (
          <div className="vs-stack" data-testid="vs-director-cover-submode">
            <VisualDirectorBoard
              projectId={projectId}
              onEnqueuedProposal={onRefreshQueue}
              onLoadIntoComposerTab={onLoadIntoComposerTab}
              t={t}
            />
            <CoverStudioPanel
              projectId={projectId}
              onEnqueuedCoverDraft={onRefreshQueue}
              onLoadIntoComposerTab={onLoadIntoComposerTab}
              t={t}
            />
          </div>
        )}

        {activeSubview === 'evolution' && (
          <StyleEvolutionLab
            projectId={projectId}
            projectPath={projectPath}
            onLoadIntoComposerTab={onLoadIntoComposerTab}
            t={t}
          />
        )}
      </ContentTransition>

      <StudioManagedOpsDrawer
        open={managedOpsOpen}
        onClose={onCloseManagedOps}
        projectPath={projectPath}
        view={view}
        modelConfig={modelConfig}
        busy={busy}
        isSandboxShowcase={isSandboxShowcase}
        error={error}
        composeStopAnlas={composeStopAnlas}
        composerHandoff={composerHandoff}
        exportedMaskBase64={exportedMaskBase64}
        onClearExportedMask={onClearExportedMask}
        deriveRequest={deriveRequest}
        onClearDeriveRequest={onClearDeriveRequest}
        atlasLaunchBrief={atlasLaunchBrief}
        visualCompiledResult={visualCompiledResult}
        pendingSubmission={pendingSubmission}
        setPendingSubmission={setPendingSubmission}
        saveOperationDraft={saveOperationDraft}
        publish={publish}
        setBusy={setBusy}
        openSourceContext={openSourceContext}
        saveManagedReference={saveManagedReference}
        openSettingsSection={openSettingsSection}
        onNavigateToBatchQueue={() => onSelectSubview('batch')}
        onLoadIntoComposerTab={onLoadIntoComposerTab}
        t={t}
      />
    </div>
  );
});
