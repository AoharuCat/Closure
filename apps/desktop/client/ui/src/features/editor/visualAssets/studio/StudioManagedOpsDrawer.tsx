import { memo, type Dispatch, type SetStateAction } from 'react';
import type { ModelConfig } from '@closure/shared-contracts';
import type {
  ImageStudioView,
  StudioContextInput,
  StudioWireResult,
} from '@closure/shared-contracts/contracts/image-studio';
import { Button, FluentIcon } from '../../../../shared/components/fluent';
import { AppDrawer } from '../../../../shared/components/shells/AppDrawer';
import type { useVisualStudioStore } from '../../../../shared/store/visualStudioStore';
import type { SettingsSection } from '../../../../shared/store/panelsSlice';
import type { ComposerOperationHandoff } from './ComposerStudioWorkspace';
import type { ManagedReferenceEdit } from './StudioManagedInputs';
import {
  StudioOperationPanel,
  type AtlasImageStudioLaunchBrief,
  type VisualDeriveVariantRequest,
} from './StudioOperationPanel';
import type { StudioPendingSubmission } from './useStudioOperations';
import type { LoadIntoComposerTabPayload } from './visualStudioDraftStore';
import { InlineNotice } from '../../../../shared/components/feedback';

export interface StudioManagedOpsDrawerProps {
  open: boolean;
  onClose: () => void;
  projectPath: string;
  view: ImageStudioView | null;
  modelConfig: ModelConfig | null | undefined;
  busy: boolean;
  isSandboxShowcase: boolean;
  error: string;
  composeStopAnlas: number;
  composerHandoff: ComposerOperationHandoff | null;
  exportedMaskBase64: string | null;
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
  onNavigateToBatchQueue: () => void;
  onLoadIntoComposerTab?: (payload: LoadIntoComposerTabPayload) => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

/**
 * On-demand slide-over drawer hosting `StudioOperationPanel` (multi-direction AI planning,
 * saved operation history, pixel inspection & unknown-outcome reconciliation).
 * Registered in centralized `modalStackStore` via `<AppDrawer>`.
 */
export const StudioManagedOpsDrawer = memo(function StudioManagedOpsDrawer({
  open,
  onClose,
  projectPath,
  view,
  modelConfig,
  busy,
  isSandboxShowcase,
  error,
  composeStopAnlas,
  composerHandoff,
  exportedMaskBase64,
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
  onNavigateToBatchQueue,
  onLoadIntoComposerTab,
  t,
}: StudioManagedOpsDrawerProps) {
  return (
    <AppDrawer
      modalId="studio-managed-ops-drawer"
      open={open}
      onClose={onClose}
      side="right"
      size="xl"
      iconName="sparkle"
      title={t('imageStudio.workbench.compose.managedOpsDrawerTitle')}
      subtitle={t('imageStudio.workbench.compose.managedOpsDrawerSubtitle')}
      data-testid="vs-managed-ops-drawer"
    >
      {view && modelConfig ? (
        <div className="image-studio-ops-panel" data-testid="vs-managed-ops-drawer-body">
          <StudioOperationPanel
            key={`${view.binding.hostSessionId}/${view.binding.documentId}`}
            projectPath={projectPath}
            studio={view}
            config={modelConfig}
            blocked={busy || isSandboxShowcase}
            saveDraft={saveOperationDraft}
            publish={publish}
            setBusy={setBusy}
            pendingSubmission={pendingSubmission}
            setPendingSubmission={setPendingSubmission}
            openContext={openSourceContext}
            saveReference={saveManagedReference}
            openManual={onClose}
            manageConnection={() => openSettingsSection?.('studio-service')}
            atlasBrief={atlasLaunchBrief}
            compiledResult={visualCompiledResult}
            composerHandoff={composerHandoff}
            stopAnlas={composeStopAnlas}
            exportedMaskBase64={exportedMaskBase64}
            onClearExportedMask={onClearExportedMask}
            deriveRequest={deriveRequest}
            onClearDeriveRequest={onClearDeriveRequest}
            onNavigateToBatchQueue={() => {
              onClose();
              onNavigateToBatchQueue();
            }}
            onLoadIntoComposerTab={onLoadIntoComposerTab}
            t={t}
          />
        </div>
      ) : (
        <div className="vs-surface-subtle vs-stack" data-testid="vs-managed-ops-fallback">
          {deriveRequest && (
            <div className="vs-row-between" data-testid="vs-ops-derive-banner">
              <span className="vs-muted" data-testid="vs-ops-derive-source">
                {`${t(
                  deriveRequest.kind === 'inpaint'
                    ? 'imageStudio.workbench.detail.deriveInpaint'
                    : deriveRequest.kind === 'lighting_variant'
                      ? 'imageStudio.workbench.detail.deriveLighting'
                      : 'imageStudio.workbench.detail.deriveOutpaint',
                )} · ${t('imageStudio.operation.deriveSourceAsset', { assetId: deriveRequest.assetId })}`}
              </span>
              <Button size="small" appearance="subtle" onClick={onClearDeriveRequest}>
                {t('imageStudio.atlas.dismissBanner')}
              </Button>
            </div>
          )}
          {exportedMaskBase64 && (
            <div className="vs-row-between" data-testid="vs-ops-mask-banner">
              <span className="vs-pill vs-pill--mask">
                {t('imageStudio.operation.exportedMaskAttached')}
              </span>
              <Button size="small" appearance="subtle" onClick={onClearExportedMask}>
                {t('imageStudio.atlas.dismissBanner')}
              </Button>
            </div>
          )}
          {(composerHandoff?.compiledPrompt || visualCompiledResult?.novelAi.baseCaption) && (
            <div className="vs-stack-sm" data-testid="vs-ops-compiled-prompt-card">
              <div className="vs-row-between">
                <strong className="vs-capsule-label">
                  {t('imageStudio.workbench.compose.compiledPreview')}
                </strong>
                <span className="vs-pill" data-testid="vs-ops-stop-anlas-pill">
                  {t('imageStudio.workbench.compose.stopAnlasPill', { count: composeStopAnlas })}
                </span>
              </div>
              <pre className="vs-code-block">
                {composerHandoff?.compiledPrompt || visualCompiledResult?.novelAi.baseCaption}
              </pre>
            </div>
          )}
          <div className="vs-row-between">
            <InlineNotice
              intent="neutral"
              compact
              animated={false}
              role="status"
              className="vs-muted"
            >
              {error || t('imageStudio.operation.noTarget')}
            </InlineNotice>
            <Button
              size="small"
              appearance="primary"
              icon={<FluentIcon name="settings" />}
              data-testid="studio-manage-connection-btn"
              onClick={() => openSettingsSection?.('studio-service')}
            >
              {t('imageStudio.operation.connections')}
            </Button>
          </div>
        </div>
      )}
    </AppDrawer>
  );
});
